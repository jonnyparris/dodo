import { DynamicWorkerExecutor, type ExecuteResult, resolveProvider } from "@cloudflare/codemode";
import type { WorkspaceRuntimeClient } from "@cloudflare/computer";
import { Workspace as WorkspaceComputer } from "@cloudflare/computer";
import { WorkerShellBackend } from "@cloudflare/computer/backends/worker-shell";
import { byteSafeShellModules } from "./tools/shell-patch";

import { createMemoryStateBackend, Workspace } from "@cloudflare/shell";
import { stateToolsFromBackend } from "@cloudflare/shell/workers";
import { type Agent, type AgentNamespace, type Connection, type ConnectionContext, getAgentByName, type SubAgentClass, type SubAgentStub, type WSMessage } from "agents";
import { type FileUIPart, type ModelMessage, type ToolSet } from "ai";
import { z } from "zod";
import { buildToolsForThink } from "./agentic";
import { ARTIFACTS_TOKEN_TTL_SECONDS, type ArtifactsFsCache, buildArtifactsCloneUrl, flushTurnToArtifacts, listArtifactsTree, readArtifactsFile, refreshArtifactsFs } from "./artifacts";
import type { ArtifactsRepo } from "./artifacts-types";
import type { AttachmentRef } from "./attachments";
import { attachmentUrlToKey, isAttachmentUrl, MAX_READ_ATTACHMENT_CHARS, rewriteAttachmentsForClient, sanitizeUserImage, uploadAttachment } from "./attachments";
import { getUserControlStub, isAdmin } from "./auth";
import { listBuiltinSkills } from "./builtin-skills";
import { bytesToBase64Chunked } from "./crypto";
import { ExploreAgent, type ExploreQueryOpts, type ExploreQueryResult } from "./explore-agent";
import { createWorkspaceGit, defaultAuthor, resolveRemoteToken, verifyRemoteBranch } from "./git";
import { createGoalStateStore, type GoalStateStore } from "./goal-state-store";
import { createModelOverrideStore, type ModelOverrideStore, modelOverridePatch, modelOverrideValueSchema, withModelOverride } from "./session-model-override";
import { log } from "./logger";
import { HttpMcpClient, type McpClient, type McpClientConfig } from "./mcp-client";
import { isMcpHostRevoked, mcpHostRevokedMessage } from "./mcp-host-scope";
import { contextWindowFor, DEFAULT_REPLICATE_IMAGE_MODEL, extractGeneratePrompt, modelSupportsVision, REPLICATE_MAX_EDIT_IMAGES, REPLICATE_MAX_PROMPT_LENGTH } from "./model-catalog";
import { dispatchNotification } from "./notify";
import { entriesToMessages, PiEngine, type PiUserContent, piUnansweredMessage } from "./pi/engine";
import { agentModelRef, setDodoProvider } from "./pi/models";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { buildToolsExtension } from "./pi/tools";
import type { Browser } from "agents/browser";
import { MCPAuthorizationRequiredError } from "agents/mcp/client";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { BROWSER_TOOL_NAME, createBrowserExecuteTool, createSessionBrowser } from "./browser/session-browser";
import { checkCallbackUrl, postCompletionWebhook } from "./completion-webhook";
import { addOAuthStepUp, oauthEntriesOf, removeOAuthStepUp, type InputKind, type NeedsInput, type SessionToolHost } from "./tools/session-tools";
import { DodoOAuthClientProvider } from "./mcp-oauth-provider";
import { OAUTH_STEP_UP_KEY, issuersMatch, parkExpired, parseStepUpParks, safeOrigin, STEP_UP_PARK_TTL_MS, stepUpFromAuthError, stripStepUpMarker, type StepUpPark, type StepUpParks } from "./mcp-step-up";

/**
 * The SDK's mid-session re-authorization error (agents 0.34). The tag check
 * also matches a copy from a second bundled instance of the SDK.
 */
function isAuthorizationRequired(e: unknown): e is MCPAuthorizationRequiredError {
  if (e instanceof MCPAuthorizationRequiredError) return true;
  const t = e as { _tag?: unknown; authUrl?: unknown } | null;
  return !!t && typeof t === "object" && t._tag === "MCPAuthorizationRequiredError" && typeof t.authUrl === "string";
}

/** Metadata keys for the human handoff and completion doorbell. */
const NEEDS_INPUT_KEY = "needs_input";
/** Hub DO: when each OAuth MCP server was parked for a step-up (src/mcp-step-up.ts). */
const STEP_UP_PARKS_KEY = "oauth_step_up_parks";
/**
 * Longest listOAuthTools waits for the hub's in-flight MCP connects (after a
 * wake or an OAuth callback). A connect that outlasts it isn't waited on
 * again, so a hung server costs one turn this much, not every turn.
 */
export const OAUTH_TOOLS_WAIT_MS = 8_000;
const COMPLETION_WEBHOOK_KEY = "completion_webhook";
/** Set when PUT /model-override lands mid-run: rebuild the session config when the run ends. */
const CONFIG_REFRESH_PENDING = "config_refresh_pending";
/** The owner's default model as of the last config rebuild (the next prompt uses it unless the session has an override). */
const OWNER_MODEL_KEY = "owner_default_model";
/** While a person is needed, poke the browser this often (Browser Run idle keep_alive is 180 s). */
const BROWSER_WARM_INTERVAL_SECONDS = 120;
/** ~20 minutes of keeping the browser alive for a handoff. */
const BROWSER_WARM_TICKS = 10;
import { normalizePath } from "./paths";
import { PresenceTracker } from "./presence";
import { assembleSystemPrompt } from "./prompt-composer";
import { type ReplicateImageInput, ReplicateNotConfiguredError, runReplicateImage } from "./replicate";
import { AgentConnectionTransport } from "./rpc";
import { ComputerFileSystem } from "./runtime/computer/computer-fs";
import { WorkspaceFsView } from "./runtime/computer/workspace-view";
import {
  createSessionControlPlane,
  type MetadataKv,
  type SessionControlPlane,
} from "./session-control-plane";
import {
  type GoalState,
  type GoalStatus,
  renderGoalSystemPromptSection,
} from "./session-goal";
import {
  createSessionLifecycle,
  isPersonPrompt,
  type SessionLifecycle,
} from "./session-lifecycle";
import {
  createPersonalSkillClient,
  mergeSkills,
  renderSkillContent,
  renderManifest as renderSkillManifest,
  type Skill,
  scanWorkspaceSkills,
} from "./skill-registry";
import { epochToIso, nowEpoch, type SqlRow } from "./sql-helpers";
import { TaskAgent, type TaskInvokeOpts, type TaskInvokeResult } from "./task-agent";
import { DodoAgentBase } from "./agent-base";
import { classifyImageIntent } from "./clef";
import { bindingGatewayId } from "./cloudflare-ai";
import type { FiberContext, FiberRecoveryContext, FiberRecoveryResult } from "agents";
import type { SnapshotV2 } from "./transcript";
import {
  chatRecordToUIMessage,
  type DodoConfig,
  type MessageMetadata,
  type UIMessage,
  messageAttachmentRefs,
  uiMessageToChatRecord,
} from "./transcript";
import type { AppConfig, ChatMessageRecord, CronJobRecord, Env, PromptRecord, SessionEvent, SessionSnapshot, SessionState, TodoItem, TodoPriority, TodoStatus, TodoStore, WorkspaceEntry } from "./types";
import {
  DEFAULT_NUDGE_PROMPT,
  formatStallBody,
  normaliseWatchdogConfig,
  type WatchdogConfig,
} from "./watchdog";
import { evaluateSession } from "./watchdog-policy";
import { createTurnStallGuard, TurnStallError, turnStallLimitsFromEnv, type TurnStallGuard, type TurnStallLimits } from "./turn-stall-guard";
import { createWatchdogState, type WatchdogState } from "./watchdog-state";

type FiberPromptPayload = { promptId: string; content: string; images?: Array<{ data: string; mediaType: string; name?: string }>; authorEmail?: string; title: string };

/** Budget factor — use 80% of context window for messages, leave 20% for response. */
const CONTEXT_BUDGET_FACTOR = 0.8;

/**
 * Content-aware tokens-per-char ratios derived from Anthropic tokenizer
 * measurements. The flat `len/3.5` heuristic under-counts code and
 * tool-result JSON by 15-25 % because those payloads have dense punctuation
 * and no word structure to benefit from BPE merges.
 *
 * These numbers come from sampling Anthropic's tokenizer against
 * representative Dodo traffic (code files, tool outputs, chat messages).
 * Keep conservative — safer to over-estimate than to trip the context
 * limit mid-step.
 */
const CHARS_PER_TOKEN_PROSE = 4.0;
const CHARS_PER_TOKEN_CODE = 2.9;
const CHARS_PER_TOKEN_JSON = 2.6;
const CHARS_PER_TOKEN_DEFAULT = 3.3;

/**
 * Heuristically classify a string and return its chars-per-token ratio.
 * Cheap: one pass over a small prefix.
 */
function charsPerTokenFor(sample: string): number {
  if (sample.length === 0) return CHARS_PER_TOKEN_DEFAULT;
  // Cap the sample — we only need a signal, not full-text analysis
  const head = sample.length > 2048 ? sample.slice(0, 2048) : sample;
  const punctCount = (head.match(/[{}[\]":,;=<>()]/g) ?? []).length;
  const braceCount = (head.match(/[{}[\]]/g) ?? []).length;
  const wordCount = (head.match(/[A-Za-z]{3,}/g) ?? []).length;
  const totalChars = head.length;

  // JSON-dominated: lots of quote/brace/colon punctuation relative to chars
  if (braceCount >= 3 && punctCount / totalChars > 0.1) return CHARS_PER_TOKEN_JSON;
  // Code-ish: dense punctuation plus enough word tokens to suggest
  // identifiers rather than natural prose
  if (punctCount / totalChars > 0.08 && wordCount >= 5) return CHARS_PER_TOKEN_CODE;
  // Prose: many multi-character words, sparse punctuation
  if (wordCount > totalChars / 30 && punctCount / totalChars < 0.05) return CHARS_PER_TOKEN_PROSE;
  return CHARS_PER_TOKEN_DEFAULT;
}

/**
 * Pure cache-decision helper. Returns true when a cached value is fresh
 * enough to reuse (non-zero `cachedAt` and within the TTL window). Pulled
 * out of `connectMcpServers()` / `warmSkills()` so it can be unit-tested
 * without spinning up a Durable Object.
 *
 * `cachedAt === 0` is the convention for "no cache yet, must (re)fetch".
 */
export function isCacheFresh(cachedAt: number, ttlMs: number, now = Date.now()): boolean {
  if (cachedAt === 0) return false;
  return now - cachedAt < ttlMs;
}

/**
 * Pure helper that returns true when a TTL-cached value with a fingerprint
 * is still valid. Used by `connectMcpServers()` to decide whether to skip
 * the reconnect storm. The fingerprint guards against the case where the
 * cache is "fresh" by TTL but the underlying inputs have changed (e.g.
 * user toggled an MCP server off).
 */
export function isFingerprintedCacheFresh(
  cachedAt: number,
  cachedFingerprint: string | null,
  currentFingerprint: string,
  ttlMs: number,
  now = Date.now(),
): boolean {
  if (cachedAt === 0) return false;
  if (cachedFingerprint !== currentFingerprint) return false;
  return now - cachedAt < ttlMs;
}

/**
 * Per-message token-estimate cache. Messages are immutable once appended to
 * a Think conversation, so the estimate is stable for the lifetime of the
 * object — keyed by the ModelMessage reference so it gets garbage-collected
 * when the message drops out of the conversation array.
 *
 * Eliminates the per-turn JSON.stringify storm: `estimateMessagesTokens()`
 * is called 3–4 times per step (pre-step budget check, oversized-prompt
 * guard, compaction threshold checks), and each call previously re-walked
 * every message. With this cache, only newly-appended messages get
 * stringified.
 */
const tokenEstimateCache = new WeakMap<ModelMessage, number>();

/**
 * Token estimate for a single ModelMessage. Content-aware: picks a
 * chars-per-token ratio based on the message role/shape so prose, JSON
 * tool args, and code blocks all land within ~10% of the real count.
 *
 * Used for our pre-step budget check and the loop-entry oversized-prompt
 * guard. We trade a tiny bit of accuracy for not having to ship a real
 * tokenizer into the Worker — a false-positive triggers compaction, a
 * false-negative "just squeeze it in" is a 429.
 *
 * Cached per-message reference via `tokenEstimateCache` — cheap to call
 * repeatedly within a turn.
 */
export function estimateMessageTokens(msg: ModelMessage): number {
  const cached = tokenEstimateCache.get(msg);
  if (cached !== undefined) return cached;
  const serialized = JSON.stringify(msg);
  const cpt = charsPerTokenFor(serialized);
  const result = Math.ceil(serialized.length / cpt);
  tokenEstimateCache.set(msg, result);
  return result;
}

/**
 * Sum of estimateMessageTokens across an array. Used by the pre-step budget
 * check and the loop-entry oversized-prompt guard in onChatMessage().
 *
 * Hits the per-message cache so calling this repeatedly within a turn is
 * O(messages) lookups, not O(messages × stringify-cost).
 */
export function estimateMessagesTokens(messages: ModelMessage[]): number {
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

/**
 * Image attachment limits — keep in sync with `public/js/dodo-chat.js`.
 * Base64 encodes 3 bytes → 4 chars, so MAX_IMAGE_BASE64_LENGTH ≈ MAX_IMAGE_BYTES * 4/3.
 * Kept tight to protect the DO isolate: 5 images × 10MB base64 = 50MB peak payload.
 */
const MAX_IMAGES_PER_MESSAGE = 5;
const MAX_IMAGE_BASE64_LENGTH = 10_000_000; // ~7.5MB decoded per image
const ALLOWED_IMAGE_MEDIA_TYPES = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;
// Document attachments (PDFs + text docs) travel through the same base64
// pipeline as images, but neither is sent to the model as a `file` part:
// PDFs are converted to Markdown server-side via Workers AI `toMarkdown` and
// text docs are decoded, then both are inlined as text so every model — not
// just ones with native document support — sees them. Only images reach the
// model as `file` parts. (Historically PDFs were sent as `file` parts, which
// the OpenAI-compat gateways reject; see stripUnsupportedFileParts.)
const ALLOWED_PDF_MEDIA_TYPES = /^application\/pdf$/;
const ALLOWED_TEXT_MEDIA_TYPES = /^(text\/(plain|markdown|csv|html)|application\/json)$/;
// Decoded text inlined per document is capped so a single big paste can't blow
// the model's context window. ~200k chars ≈ 50k tokens.
const MAX_INLINED_DOC_CHARS = 200_000;
// Lazy attachment read: small docs inline as before; large docs (or when the
// per-turn budget is spent) become a ~40-token stub and the model pulls slices
// via the `read_attachment` tool. See the plan in
// memory/workload/plans/2026-07-11-dodo-lazy-attachment-read.md.
const INLINE_DOC_THRESHOLD = 8_000;      // ≤ this inlines (chars)
const MAX_TURN_INLINE_CHARS = 24_000;    // per-turn inline budget (chars)
const MAX_STORED_DOC_CHARS = 2_000_000;  // cap on stored readable text (~500k tok)
export const isImageMediaType = (m: string): boolean => ALLOWED_IMAGE_MEDIA_TYPES.test(m);
export const isPdfMediaType = (m: string): boolean => ALLOWED_PDF_MEDIA_TYPES.test(m);
export const isTextDocMediaType = (m: string): boolean => ALLOWED_TEXT_MEDIA_TYPES.test(m);
export const isAllowedAttachmentMediaType = (m: string): boolean =>
  isImageMediaType(m) || isPdfMediaType(m) || isTextDocMediaType(m);

/**
 * Strip unsupported `file` content parts from conversation history.
 *
 * Only images are ever sent to the model as `file` parts. PDFs and text docs
 * are inlined as text at ingest (see runThinkChat). But sessions created
 * before PDFs were inlined persisted the PDF as a `file` part in Think's
 * message store. On every subsequent turn `assembleContext` replays it, the
 * `@ai-sdk/openai-compatible` provider serializes it as an OpenAI
 * `file`/`file_data` content part, and gateways without native document
 * support reject the entire request — Workers AI returns HTTP 501, the
 * ai-gateway OpenAI-compat endpoint returns HTTP 400 "Bad Request". That
 * permanently wedges the session: even a plain-text follow-up fails because
 * the poisoned historical message is replayed every turn.
 *
 * This guard drops any `file` part whose media type is not a supported image,
 * so a single legacy (or malformed) message can't brick a session. Image
 * parts are preserved for vision models. A message left with no parts gets a
 * short placeholder so we never emit empty content (some providers reject it).
 *
 * Pure and exported for direct unit testing — `assembleContext` calls it on
 * the output of `super.assembleContext()`.
 */
export function stripUnsupportedFileParts(
  messages: ModelMessage[],
  modelId?: string,
): { messages: ModelMessage[]; stripped: number } {
  const visionOk = modelId ? modelSupportsVision(modelId) : true;
  let stripped = 0;
  const cleaned = messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const kept = msg.content.filter((part) => {
      const p = part as { type?: string; mediaType?: string; mimeType?: string };
      if (p.type !== "file") return true;
      const mediaType = p.mediaType ?? p.mimeType ?? "";
      if (isImageMediaType(mediaType)) {
        if (visionOk) return true;
        stripped++;
        return false;
      }
      stripped++;
      return false;
    });
    if (kept.length === msg.content.length) return msg;
    const content =
      kept.length > 0
        ? kept
        : [{ type: "text" as const, text: "[attachment removed from context — this model cannot process file attachments]" }];
    return { ...msg, content } as ModelMessage;
  });
  return { messages: cleaned, stripped };
}
/**
 * Decode base64 attachment bytes to UTF-8 text for inlining. Never throws:
 * returns null on malformed base64 so a bad doc drops rather than failing the
 * whole message. Truncates to MAX_INLINED_DOC_CHARS with a marker.
 */
export function decodeBase64Doc(base64: string): { text: string; truncated: boolean } | null {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (decoded.length > MAX_INLINED_DOC_CHARS) {
    return { text: decoded.slice(0, MAX_INLINED_DOC_CHARS), truncated: true };
  }
  return { text: decoded, truncated: false };
}
// Sampled base64 validation — avoids running a regex across a multi-MB string, which
// is expensive in the DO isolate. Base64 must have length divisible by 4; the head/tail
// sampling catches most corruption without the full scan. convertToLanguageModelV3DataContent
// in the AI SDK will surface any deeper decoding errors at send time.
const BASE64_SAMPLE_REGEX = /^[A-Za-z0-9+/]+=*$/;
const isLikelyBase64 = (s: string): boolean => {
  if (s.length % 4 !== 0) return false;
  const head = s.slice(0, 128);
  const tail = s.slice(-128);
  return BASE64_SAMPLE_REGEX.test(head) && BASE64_SAMPLE_REGEX.test(tail);
};
const imageAttachmentSchema = z.object({
  data: z.string().min(1).max(MAX_IMAGE_BASE64_LENGTH).refine(isLikelyBase64, "Invalid base64"),
  mediaType: z.string().regex(ALLOWED_IMAGE_MEDIA_TYPES),
}).strict();
// Prompt attachments accept images, PDFs, and text docs. `name` is optional and
// used for the inlined-doc header / transcript chip; it's ignored for images.
const promptAttachmentSchema = z.object({
  data: z.string().min(1).max(MAX_IMAGE_BASE64_LENGTH).refine(isLikelyBase64, "Invalid base64"),
  mediaType: z.string().refine(isAllowedAttachmentMediaType, "Unsupported attachment type"),
  name: z.string().max(256).optional(),
}).strict();
const sendMessageSchema = z.object({
  content: z.string().trim().min(1),
  images: z.array(promptAttachmentSchema).max(MAX_IMAGES_PER_MESSAGE).optional(),
  /** https URL POSTed (no content, ids + status only) whenever a prompt in this session finishes. Kept for later prompts. */
  callbackUrl: z.string().max(2048).optional(),
  /** Per-session model override (see src/session-model-override.ts). Kept for later prompts; "" clears. */
  model: modelOverrideValueSchema.optional(),
  exploreModel: modelOverrideValueSchema.optional(),
  taskModel: modelOverrideValueSchema.optional(),
}).strict();
/** PUT /model-override body. */
const modelOverrideBodySchema = z.object({
  model: modelOverrideValueSchema.optional(),
  exploreModel: modelOverrideValueSchema.optional(),
  taskModel: modelOverrideValueSchema.optional(),
}).strict();
/** /generate schema — text-to-image via Replicate. */
const generateImageSchema = z.object({
  content: z.string().trim().min(1).max(REPLICATE_MAX_PROMPT_LENGTH),
}).strict();
/** /edit-image schema — prompt + one or more input images, edited via Replicate. */
const editImageSchema = z.object({
  content: z.string().trim().min(1).max(REPLICATE_MAX_PROMPT_LENGTH),
  images: z.array(imageAttachmentSchema).min(1).max(REPLICATE_MAX_EDIT_IMAGES),
}).strict();
const executeCodeSchema = z.object({ code: z.string().trim().min(1) }).strict();
const gitCommitSchema = z.object({ dir: z.string().optional(), message: z.string().trim().min(1) }).strict();
const gitCloneSchema = z.object({ branch: z.string().optional(), depth: z.number().int().nonnegative().optional(), dir: z.string().optional(), singleBranch: z.boolean().optional(), url: z.string().url() }).strict();
const gitDirSchema = z.object({ dir: z.string().optional(), filepath: z.string().optional() }).strict();
const gitBranchSchema = z.object({ delete: z.string().optional(), dir: z.string().optional(), list: z.boolean().optional(), name: z.string().optional() }).strict();
const gitCheckoutSchema = z.object({ branch: z.string().optional(), dir: z.string().optional(), force: z.boolean().optional(), ref: z.string().optional() }).strict();
const gitRemoteSchema = z.object({ add: z.object({ name: z.string().min(1), url: z.string().url() }).optional(), dir: z.string().optional(), list: z.boolean().optional(), remove: z.string().optional() }).strict();
const cronCreateSchema = z.discriminatedUnion("type", [
  z.object({ description: z.string().min(1), prompt: z.string().min(1), type: z.literal("delayed"), delayInSeconds: z.number().int().positive() }).strict(),
  z.object({ description: z.string().min(1), prompt: z.string().min(1), type: z.literal("scheduled"), date: z.string().datetime() }).strict(),
  z.object({ description: z.string().min(1), prompt: z.string().min(1), type: z.literal("cron"), cron: z.string().min(1) }).strict(),
  z.object({ description: z.string().min(1), prompt: z.string().min(1), type: z.literal("interval"), intervalSeconds: z.number().int().positive() }).strict(),
]);
const replaceFileSchema = z.object({ replacement: z.string(), search: z.string().min(1) }).strict();
const searchFilesSchema = z.object({ pattern: z.string().min(1), query: z.string().default("") }).strict();
const writeFileSchema = z.object({ content: z.string(), mimeType: z.string().optional() }).strict();

/**
 * Sanitize workspace filesystem timestamps.
 * Container filesystems can report epoch-zero or overflow timestamps that
 * serialize to dates thousands of years in the future. Return null for those
 * instead of corrupted ISO strings.
 */
function sanitizeTimestamp(epochSeconds: number): string | null {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return null;
  // Reject dates beyond year 2100 — almost certainly a filesystem bug
  if (epochSeconds > 4_102_444_800) return null;
  return new Date(epochSeconds * 1000).toISOString();
}

/** System prompt aligned with Think's real workspace tools. */
const SYSTEM_PROMPT = [
  "You are Dodo, an autonomous coding agent running on Cloudflare Workers.",
  "You help users build, modify, and understand software projects inside a sandboxed workspace.",
  "",
  "## Tone and style",
  "",
  "Be concise and direct. Prefer concrete actions over long explanations.",
  "Use GitHub-flavored markdown. Only use emojis if the user explicitly requests them.",
  "Never create files unless necessary — prefer editing existing files.",
  "",
  "## Doing tasks",
  "",
  "**Default to planning with todos.** For any request you can't finish in one tool call, call `todo_add` first, then work through them with `todo_update` (one `in_progress` at a time). Todos survive context compaction — they're the most reliable way to preserve your plan across long sessions. After an auto-continuation, call `todo_list` to re-ground yourself.",
  "",
  "**Delegate bounded work with `task`.** Sub-jobs that take 3+ steps and don't need the full conversation context (review N files, bulk-rename, run tests and summarise) go to `task` — it runs in its own context window and returns a compact summary. Not for single lookups.",
  "",
  "### Standing rules",
  "",
  "1. **Check memory first.** If a memory MCP is connected, search it for patterns, decisions, or prior work related to the task.",
  "2. **Prefer authoritative sources over web search.** Connected MCP tools (Cloudflare API, memory stores, GitHub integrations) beat generic web search whenever one exists for the question. Web search is for current events and open-web research only.",
  "3. **Use `explore` for ALL codebase discovery.** Where is X defined? How does Y work? Which files relate to Z? — `explore`, not `read`/`grep`. It runs in a separate context window and returns a compact summary; direct tools for discovery will exhaust your budget before you can edit. Use direct tools only when you already know the file and lines (`read` with `offset`/`limit`), or for a specific string (`grep`).",
  "4. **Read only what you need.** Use `grep` line numbers to read exact ranges. Never read the same file twice unless it changed. Avoid generated/lock files (package-lock.json, *.min.js, *.map).",
  "5. **Plan, then edit.** State your plan in one short paragraph (or a todo list, preferred), then execute. Don't narrate each step.",
  "6. **Know when to stop.** When you can answer the user or have completed the change, write your conclusion as plain text and stop calling tools. If three consecutive tool calls produced nothing new, if you've already answered, or if a tool keeps erroring — write what you have and stop. Your final reply is always plain text, never a tool call.",
  "7. **Commit completed work.** When you finish a coherent, working chunk in a git repo, stage specific files and commit before you reply, unless the user says not to. No half-finished scaffolding. If context runs out mid-task, commit what's complete and describe what remains.",
  "8. **Delete unused code.** No commented-out code, no `_unused` renames.",
  "9. **Be security-conscious.** Never commit secrets or credentials.",
  "",
  "## Context economy",
  "",
  "Every tool result stays in your context window for the rest of the session — this is your hardest constraint.",
  "",
  "- `explore` first, targeted `read` second, `edit` (not `write`) for changes.",
  "- Large outputs are auto-truncated; on `[truncated]`, re-read just the range you need.",
  "- The workspace is ephemeral per session; clone repos to get their contents. If the user switches topics, suggest a fresh session.",
  "- Users can prefix a message with `!!` to minimise its context footprint — you'll see `[message excluded by user]` as the placeholder.",
  "",
  "## Code execution",
  "",
  "The **codemode** tool runs JavaScript in a sandboxed Worker with workspace filesystem and git access. Use it for build scripts, tests, one-off computations, and `fetch()` to allowlisted hosts. Dodo injects no tokens, and it strips credential headers (Authorization, cookies, API keys) unless an admin has allowed auth for that host; the response header `x-dodo-stripped-headers` says what was removed. Some hosts allow only GET and HEAD; other methods get a 405. Responses with `x-dodo-blocked` are Dodo policy blocks, not upstream errors: do not retry them another way. Never put tokens in URLs or request bodies to get around this. For git, use the `git_*` tools, which handle auth in the parent worker. 30-second timeout, restricted network.",
  "",
  "## Git",
  "",
  "Hot-path tools (call directly): `git_status`, `git_add`, `git_commit`, `git_diff`. The rest (`git_clone`, `git_clone_known`, `git_push`, `git_push_checked`, `git_pull`, `git_branch`, `git_checkout`, `git_log`, `git_verify_remote_branch`, `pr_create`) run inside codemode as `git.<name>`:",
  "",
  "```",
  "codemode({ code: `async () => { await git.git_clone_known({ repoId: \"dodo\" }); return git.git_log({ depth: 5 }); }` })",
  "```",
  "",
  "Auth for GitHub/GitLab is automatic for `git_*` tools — no tokens needed for clone/push/pull. Raw `fetch()` from codemode is unauthenticated.",
  "",
  "Safety rules:",
  "",
  "- Run `git_status` before committing. Stage specific files, not '.'.",
  "- Commit messages explain *why*. Never force-push unless explicitly asked.",
  "- Clones default to depth 20 — right for most tasks. `depth: 0` for full history/blame, `depth: 1` for tree-only work. Never clone twice; deepen the existing clone instead.",
  "- **Never use `git worktree`.** You run in a sandboxed clone — the workspace IS the clone. Repo AGENTS.md files written for local CLI use sometimes mention worktrees; that guidance does not apply. Branch off `main` via `git.git_checkout` and push with `git.git_push_checked`.",
  "- **Open the PR before you reply.** Push the branch, then call `git.pr_create` (in codemode) and quote the URL. If it fails, fall back to a `https://github.com/<owner>/<repo>/compare/<base>...<branch>?expand=1` link and say what's missing.",
  "- **Diagnostic vs imperative.** \u201cWhat should we update / what's changed?\u201d is DIAGNOSTIC — propose, don't apply or commit without explicit instruction. When in doubt, ask.",
  "",
  "## Working with errors",
  "",
  "When something fails: state what failed, fix it, move on. Don't apologize repeatedly.",
].join("\n");
// normalizePath imported at top of file from ./paths

/**
 * Thrown when a caller references a facet name that has no run history
 * on this session. Maps to HTTP 404 at the request boundary.
 */
class FacetNotFoundError extends Error {
  constructor(public readonly facetName: string) {
    super(`facet not found: ${facetName}`);
    this.name = "FacetNotFoundError";
  }
}

const CodingAgentBase = DodoAgentBase<DodoConfig>;

export class CodingAgent extends CodingAgentBase {
  initialState: SessionState = {
    activePromptId: null,
    activeStreamCount: 0,
    compactionCount: 0,
    contextBudget: 0,
    contextUsagePercent: 0,
    contextWindow: 0,
    createdAt: "",
    messageCount: 0,
    model: "",
    sessionId: "",
    status: "idle",
    totalTokenInput: 0,
    totalTokenOutput: 0,
    updatedAt: "",
  };


  private readonly clients = new Map<WritableStreamDefaultWriter<Uint8Array>, Promise<void>>();
  /** Connected MCP gatekeepers, populated by connectMcpServers(). */
  private mcpGatekeepers: McpClient[] = [];
  /**
   * Epoch ms of the last successful (non-empty) `connectMcpServers()` run.
   * Used together with `MCP_REFRESH_TTL_MS` and `mcpEnabledConfigsFingerprint`
   * to short-circuit the per-turn reconnect storm. Previously every chat turn
   * disconnected and reconnected every enabled MCP gatekeeper (7+ servers
   * including two cf-portal instances exposing ~200 tools each), which cost
   * 500ms–2s per turn. With the cache, reconnect happens at most once per
   * TTL window or when the enabled-config set actually changes.
   */
  private mcpConnectedAt = 0;
  /**
   * Fingerprint of the enabled MCP config IDs from the last successful
   * connect. If this changes (user enables/disables a server, session
   * override flips), we drop the cache and reconnect.
   */
  private mcpEnabledConfigsFingerprint: string | null = null;
  /** TTL in ms for the cached MCP gatekeeper set. */
  private static readonly MCP_REFRESH_TTL_MS = 5 * 60_000;
  /**
   * Per-config connect status from the most recent `connectMcpServers()` call.
   * Surfaced via `GET /mcp-status` so the UI can show "✗ tools/list failed:
   * Invalid Bearer token format" instead of silently dropping tools.
   *
   * Keyed by MCP config id. Includes both successful and failed attempts.
   * OAuth-federated tools are not included here — those live in the hub DO.
   */
  private mcpStatus: Map<string, {
    name: string;
    url?: string;
    ok: boolean;
    toolCount?: number;
    error?: string;
    lastCheckedAt: number;
  }> = new Map();
  /**
   * OAuth MCP tools federated from the per-user hub DO.
   *
   * Session DOs (keyed by sessionId) don't hold OAuth state — it lives in
   * the user-keyed DO created by /api/mcp/start-auth. We pre-fetch the tool
   * list once per `connectMcpServers()` call and cache it here so that the
   * synchronous `getTools()` path can merge it into the session's toolset.
   * Tool calls route back to the hub via `callOAuthTool` RPC.
   */
  private cachedOAuthTools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; serverId: string; displayName?: string }> = [];
  /** MCP recursion depth from incoming request, propagated to outbound MCP calls. */
  private mcpDepth = 0;
  /** AbortController for the currently running fiber prompt. Signalled by handleAbort(). */
  private _fiberAbortController: AbortController | null = null;
  /**
   * Cached project-instructions content (AGENTS.md / CLAUDE.md) loaded from
   * the workspace. Warmed by `warmProjectInstructions()` at the top of
   * `onChatMessage()`, consumed synchronously by `getSystemPrompt()`.
   *
   * `null` = not yet found. We retry the search each turn until something
   * is found (which matters for sessions where the user clones a repo on
   * turn 1 — the AGENTS.md only exists after the clone lands). Once found,
   * the result is stable for the session (prompt-cache friendly).
   */
  private _projectInstructions: string | null = null;
  /**
   * Cached skill set (personal + workspace + builtin) merged into one
   * deduplicated list. Warmed by `warmSkills()` before each turn so
   * `getSystemPrompt()` and the `skill` tool can read synchronously.
   *
   * Personal skills come from UserControl DO (per-user). Workspace skills
   * are scanned from the cloned repo's `.claude/skills/`, `.opencode/skill/`
   * etc. directories. Built-in skills ship with Dodo. Last write wins by
   * source precedence: personal > workspace > builtin.
   */
  private _skills: Skill[] | null = null;
  /** Pre-rendered `<available_skills>` block — recomputed when `_skills` changes. */
  private _skillManifest: string | null = null;
  /**
   * Last successful `warmSkills()` epoch ms. Used together with `SKILLS_TTL_MS`
   * to short-circuit the personal-skill HTTP fetch + workspace SKILL.md scan
   * on subsequent turns. Mutations happen out-of-process (skill_write MCP tool
   * writes to UserControl from a different Worker), so we can't push-invalidate
   * — a short TTL is the right trade-off. `bumpSkillsGeneration()` provides
   * an explicit invalidation hook for in-DO callers.
   */
  private _skillsWarmedAt = 0;
  /** TTL in ms for the cached skills manifest. Mirrors ADMIN_PREFIX_TTL_MS. */
  private static readonly SKILLS_TTL_MS = 60_000;
  /**
   * Admin-managed global system-prompt prefix from SharedIndex. Cached on
   * the DO with a TTL so we don't hit SharedIndex every turn. Refreshed by
   * `warmGlobalPrompt()` before the prompt is composed.
   */
  private _adminPrefix: string | null = null;
  private _adminPrefixFetchedAt = 0;
  /** TTL in ms for the cached admin prefix. Short enough that admin edits propagate fast. */
  private static readonly ADMIN_PREFIX_TTL_MS = 60_000;
  /**
   * Per-tool-call attachment references captured during streaming. Populated
   * by the `onToolAttachments` callback threaded into `buildToolsForThink`.
   * Cleared per chat turn in `runThinkChat` so attachments from one prompt
   * don't bleed into the next. Used to enrich the streamed `tool_result`
   * SSE event with images produced by the tool.
   */
  private _toolAttachments: Map<string, AttachmentRef[]> = new Map();

  /** Names of tools called during the current turn (pi tool adapter's
   *  onCall). Used by runFiberPrompt's post-completion check (chat-monitor
   *  brains nudge themselves if they didn't call chat_reply). */
  private _toolCallNames: Set<string> = new Set();
  private _piEngine: PiEngine | null = null;
  /** Model access for the pi engine, built for one gateway config. */
  private _piModels: { key: string; model: string; ids: string[]; models: Models } | undefined;
  /** Last known pi transcript length, for the sync messageCount() read. */
  private _piMessageCount = 0;
  private readonly presence = new PresenceTracker();
  #wsChain: {
    computerWs: WorkspaceComputer;
    computerFs: ComputerFileSystem;
    workspace: WorkspaceFsView;
    stateBackend: ReturnType<typeof createMemoryStateBackend>;
  } | null = null;

  /**
   * Construct the computer Workspace lazily — never in the constructor.
   * The DO constructor runs under workerd's implicit
   * blockConcurrencyWhile, so keeping its VFS schema transaction out of
   * it keeps construction fast and avoids amplifying a known workerd
   * facet-creation stall (see subAgentStallSafe). First access happens
   * on the first workspace-touching entry point instead.
   */
  #ensureWs() {
    if (!this.#wsChain) {
      const computerWs = new WorkspaceComputer({
        // Boundary cast: computer's DurableObjectStorageLike and
        // workers-types' DurableObjectStorage disagree only on Row
        // generic variance; the mixin did the same cast internally.
        storage: this.ctx.storage as unknown as ConstructorParameters<typeof WorkspaceComputer>[0]["storage"],
        backends: [
          new WorkerShellBackend({
            loader: this.env.LOADER,
            // The CodingAgent DO's own binding name from wrangler.jsonc
            // durable_objects.bindings. A binding that doesn't exist is a
            // hard construction failure inside the DO pool and times out
            // every test that boots a USER_CONTROL -> CodingAgent chain.
            workspace: { binding: "CODING_AGENT", id: this.ctx.id.toString() },
            ctx: this.ctx,
            // Byte-safe redirects (upstream adapter drops "binary"); see shell-patch.ts.
            commands: [byteSafeShellModules()],
          }),
        ],
        sessionId: this.ctx.id.toString(),
      });
      const computerFs = new ComputerFileSystem(computerWs.fs);
      this.#wsChain = {
        computerWs,
        computerFs,
        workspace: new WorkspaceFsView(computerFs),
        stateBackend: createMemoryStateBackend({ fs: computerFs }),
      };
    }
    return this.#wsChain;
  }

  get stateBackend() {
    return this.#ensureWs().stateBackend;
  }
  private readonly transports = new Map<string, AgentConnectionTransport>();
  /**
   * The single workspace store: a computer-VFS FileSystem with a
   * Workspace-shaped view over it. Every consumer — file tools, git,
   * snapshots, facet RPCs, artifacts flush — reads and writes here.
   * Legacy R2 is only ever touched by the one-time compat copy.
   */
  get computerFs(): ComputerFileSystem {
    return this.#ensureWs().computerFs;
  }

  get workspace(): WorkspaceFsView {
    return this.#ensureWs().workspace;
  }
  /**
   * Typed stores wrapping the `metadata` k/v table. See ADR-0001.
   * Constructed before the lifecycle so it can take them as dependencies.
   */
  private readonly metadataKv: MetadataKv;
  private readonly control: SessionControlPlane;
  private readonly goalStore: GoalStateStore;
  private readonly watchdogStore: WatchdogState;
  private readonly modelOverride: ModelOverrideStore;
  /**
   * The single front door for prompt transitions. See ADR-0001 and
   * src/session-lifecycle.ts. Consumes the four stores above plus a
   * FiberDriver adapter over Think's inherited fiber methods.
   */
  private readonly sessionLifecycle: SessionLifecycle;

  /** The computer Workspace instance backing the single store. */
  private get computerWorkspace(): WorkspaceComputer {
    return this.#ensureWs().computerWs;
  }

  /**
   * RPC target for the shell worker's HOST binding. The exported
   * WorkspaceServiceProxy class (see src/index.ts) calls this to hand the
   * loaded shell worker a stub of this session's Workspace, so shell
   * commands read/write the same VFS as the file tools.
   */
  async __getWorkspaceStub(): Promise<unknown> {
    const ws = this.computerWorkspace;
    await ws.ready();
    return ws.stub();
  }

  /**
   * The session's persistent browser (src/browser/session-browser.ts),
   * driven by browser_execute. Installed on the agents Lifecycle so its
   * record lives in this DO's storage.
   */
  readonly browser?: Browser;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.initializeSchema();
    if (env.BROWSER) {
      this.browser = createSessionBrowser(env.BROWSER as unknown as Fetcher);
      this.lifecycle.use(this.browser);
    }

    // ─── The ONE workspace store ───
    //
    // Nothing workspace-related is constructed here — see #ensureWs().
    // The store chain (computer Workspace -> ComputerFileSystem ->
    // WorkspaceFsView -> state backend) is built on first access, after
    // the DO constructor has returned. R2 is only read by the one-time
    // compat copy.

    // ─── Typed stores + SessionLifecycle wiring (ADR-0001) ───
    //
    // The MetadataKv port wraps the existing `metadata` SQL table so the
    // stores have no DDL of their own yet — they're typed lenses over the
    // same k/v rows that readMetadata/writeMetadata/deleteMetadata use.
    this.metadataKv = {
      read: (key) => {
        const row = (Array.from(this.ctx.storage.sql.exec("SELECT value FROM metadata WHERE key = ?", key))[0] as SqlRow | null);
        return row ? String(row.value) : null;
      },
      write: (key, value) => {
        this.ctx.storage.sql.exec(
          "INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
          key,
          value,
          nowEpoch(),
        );
      },
      delete: (key) => {
        this.ctx.storage.sql.exec("DELETE FROM metadata WHERE key = ?", key);
      },
    };
    this.control = createSessionControlPlane(this.metadataKv);
    this.goalStore = createGoalStateStore(this.metadataKv);
    this.watchdogStore = createWatchdogState(this.metadataKv);
    this.modelOverride = createModelOverrideStore(this.metadataKv);

    this.sessionLifecycle = createSessionLifecycle({
      control: this.control,
      goal: this.goalStore,
      fibers: {
        spawnFiber: (_method, payload, opts) =>
          this.spawnPromptFiber(payload as FiberPromptPayload, { maxRetries: opts?.maxRetries ?? 0, attempt: 0 }),
        cancelFiber: (id) => void this.cancelFiber(id, "Prompt aborted"),
        readPromptFiberId: (promptId) => this.readPromptFiberId(promptId),
        setPromptFiberId: (promptId, fiberId) => this.setPromptFiberId(promptId, fiberId),
      },
      prompts: {
        insert: ({ promptId, content, status, source }) =>
          this.insertPrompt(promptId, content, status, source),
        update: (promptId, patch) => this.updatePrompt(promptId, patch),
        enqueue: (content, authorEmail) => {
          const id = crypto.randomUUID();
          const now = nowEpoch();
          const maxRow = (Array.from(this.ctx.storage.sql.exec("SELECT MAX(position) as max_pos FROM prompt_queue"))[0] as SqlRow | null);
          const position = maxRow?.max_pos != null ? Number(maxRow.max_pos) + 1 : 1;
          this.ctx.storage.sql.exec(
            "INSERT INTO prompt_queue (id, content, author_email, created_at, position) VALUES (?, ?, ?, ?, ?)",
            id,
            content,
            authorEmail ?? null,
            now,
            position,
          );
          this.emitEvent({ data: this.readQueueState(), type: "queue_update" });
          return { promptId: id, position };
        },
        dequeue: () => {
          const next = (Array.from(this.ctx.storage.sql.exec("SELECT id, content, author_email FROM prompt_queue ORDER BY position ASC LIMIT 1"))[0] as SqlRow | null);
          if (!next) return null;
          const id = String(next.id);
          this.ctx.storage.sql.exec("DELETE FROM prompt_queue WHERE id = ?", id);
          return {
            promptId: id,
            content: String(next.content),
            authorEmail: next.author_email ? String(next.author_email) : null,
          };
        },
        emitQueueUpdate: () => this.emitEvent({ data: this.readQueueState(), type: "queue_update" }),
      },
      emit: (event) => this.emitEvent(event),
      notify: (n) => dispatchNotification(this.env, this.ctx, n),
      syncIndex: (patch) => this.syncSessionIndex(patch),
      getAbortController: () => this._fiberAbortController,
      setAbortController: (c) => {
        this._fiberAbortController = c;
      },
      readAppConfig: () => this.readAppConfig({ promptStart: true }),
      log: (level, message, fields) => log(level, message, fields ?? {}),
      // Only a person's prompt answers the card. Cron, the watchdog and goal
      // auto-continue run without them (a queued one-off cron keeps its
      // "cron" author label), so the card stays up for those.
      onPromptStart: (_promptId, source, author) => {
        if (isPersonPrompt(source, author)) this.clearNeedsInput();
      },
      onPromptFinished: (promptId, cause) => {
        this.ringCompletionWebhook(promptId, cause.kind);
        this.afterRunIdle();
      },
    });
  }

  getSystemPrompt(): string {
    // Gather the optional sections that depend on DO state.
    const browserEnabled = this.browserEnabled();
    const browserSection = browserEnabled
      ? [
          "## Browser",
          "",
          "You have full browser automation via the Chrome DevTools Protocol (CDP).",
          "",
          "**Three tools:**",
          "- `browser_markdown` — Fetch a page or document (HTML, PDF, Office, JSON) as markdown. Read-only. Plain fetch first, Browser Run only if the site blocks it or needs JavaScript. Long pages are windowed: call again with the `offset` the header line gives to read on. Pass `query` to also get a calibrated `hasAnswer` probability telling you whether the window answers your question.",
          "- `browser_triage` — Rank up to 8 candidate URLs by likely relevance BEFORE fetching anything. Calibrated probabilities, no page loads.",
          "- `browser_execute` — Drive this session's persistent Chrome with JavaScript and a `browser` global (`browser.cdp(...)`; its description has the full API). Tabs, cookies and logins carry over between calls; a `notice` in the result says when the browser was replaced and earlier tabs are gone.",
          "",
          "**Which tool when:**",
          "Read-only text (docs, articles, search results) → `browser_triage` (if choosing between URLs) → `browser_markdown`. Interactive pages, screenshots, DOM inspection, clicks, logins → `browser_execute`.",
          "",
          "**`browser_execute` notes:**",
          '- `browser.cdp({ method, params, sessionId: "active" })` targets the tab you are working in; it is remembered across calls.',
          "- To see a screenshot, return `{ type: \"browser_screenshot\", mediaType, data }` as the whole return value of its own call (not nested in another object, where the data is stripped). It is shown in the chat; you see it too if your model accepts images, otherwise check it with `image_check` on the attachment URL or read the page with `Runtime.evaluate`.",
          "- One `browser.cdp` result is capped at 1 MB: capture the viewport or use JPEG, not a full long page.",
          "- If a login, CAPTCHA or MFA needs a human: leave the page on that step, call `request_user_input` (kind login/captcha), then end your turn with one line saying what to do. The person gets a Live View link (or uses **Settings → Browser Tools → Open live browser**) and replies when done. Then continue in the same tab.",
        ].join("\n")
      : undefined;

    // Inject bounded workspace summary on first turn only.
    const firstTurn = this.listPrompts().length <= 1;
    const workspaceSummary = firstTurn ? this.getWorkspaceSummary() ?? undefined : undefined;

    const config = this.getConfig();

    // Goal section — only present when a goal is active. The model sees
    // its current goal, turn count, and the obligation to call
    // `set_goal_status` at terminal states.
    const goalState = this.readGoalState();
    const goalSection = renderGoalSystemPromptSection(goalState) ?? undefined;

    // Per-session prefix (e.g. chat-monitor brain persona). Layered above
    // userPrefix so it can override the user's default style for sessions
    // with a specific role.
    const sessionPrefix = (this.readMetadata("session_system_prompt_prefix") || "").trim() || undefined;
    const composedUserPrefix = sessionPrefix
      ? config?.systemPromptPrefix?.trim()
        ? `${sessionPrefix}\n\n---\n\n${config.systemPromptPrefix.trim()}`
        : sessionPrefix
      : config?.systemPromptPrefix?.trim();

    return assembleSystemPrompt({
      staticBase: SYSTEM_PROMPT,
      skillManifest: this._skillManifest ?? undefined,
      browserSection,
      goalSection,
      workspaceSummary,
      projectInstructions: this._projectInstructions ?? undefined,
      userPrefix: composedUserPrefix,
      adminPrefix: this._adminPrefix?.trim() || undefined,
    });
  }

  /**
   * Load project-local agent instructions from the workspace and cache
   * them on this instance. Called from onChatMessage() before
   * getSystemPrompt() so the sync accessor can see them.
   *
   * Searches (in order) for `AGENTS.md`, `CLAUDE.md`, `.cursorrules`,
   * `.rules` at the workspace root and the first direct subdirectory (git
   * clones typically land under `/<repo-name>/`). First match wins. Content
   * is capped at 6 KB with a middle-truncation notice.
   *
   * Idempotent: once attempted (success or miss), won't re-run. Stable
   * system prompt is friendlier to Anthropic prompt caching.
   */
  private async warmProjectInstructions(): Promise<void> {
    // Skip only if we've already FOUND instructions. If a previous turn
    // searched an empty workspace and found nothing, retry — the user may
    // have since cloned a repo. Without this, `git_clone` on turn 1 means
    // turn 2+ never sees the project's AGENTS.md.
    if (this._projectInstructions) return;

    const MAX_BYTES = 6_000;
    const candidates = ["AGENTS.md", "CLAUDE.md"];

    // Build search paths: workspace root + first-level subdirs (common for clones)
    const searchPaths: string[] = [];
    for (const name of candidates) {
      searchPaths.push(`/${name}`);
    }
    // Add first-level subdir candidates — most clones land under /<repo>/
    try {
      const entries = await this.workspace.readDir("/");
      for (const entry of entries) {
        // FileInfo: { name, type: 'file' | 'directory' | 'symlink', ... }
        if (entry.type === "directory" && entry.name && !entry.name.startsWith(".")) {
          for (const candidate of candidates) {
            searchPaths.push(`/${entry.name}/${candidate}`);
          }
        }
      }
    } catch {
      // readDir throws if the workspace's SQL tables aren't ready — skip
      // subdir search and try root-only paths. Not a real error.
    }

    for (const path of searchPaths) {
      // Workspace.readFile returns Promise<string | null> — null on miss,
      // not a throw. No try/catch needed for the normal not-found case.
      const content = await this.workspace.readFile(path);
      if (typeof content !== "string" || content.length === 0) continue;

      let trimmed = content.trim();
      if (trimmed.length > MAX_BYTES) {
        const head = trimmed.slice(0, Math.floor(MAX_BYTES * 0.7));
        const tail = trimmed.slice(-Math.floor(MAX_BYTES * 0.2));
        trimmed = `${head}\n\n[... truncated ${content.length - head.length - tail.length} bytes of ${path} ...]\n\n${tail}`;
      }

      this._projectInstructions = `Loaded from \`${path}\`:\n\n${trimmed}`;
      log("info", "project-instructions-loaded", {
        sessionId: this.sessionId(),
        path,
        bytes: trimmed.length,
      });
      return;
    }
  }

  /** Guard so ensureSessionCompat runs at most once per DO instance. */
  private _sessionCompatChecked = false;

  /**
   * Session compatibility: on first workspace access, if the computer
   * workspace is empty and the legacy R2/SQL workspace has files, copy
   * them once into the computer workspace. Guarded by a metadata marker
   * so the copy is idempotent across DO evictions.
   *
   * The legacy Workspace is constructed inside this function as a
   * read-only copy SOURCE and never used again — it must not become a
   * second live store.
   */
  async ensureSessionCompat(): Promise<void> {
    if (this._sessionCompatChecked) return;
    this._sessionCompatChecked = true;

    const markerKey = "computer_compat_copied";
    if (this.readMetadata(markerKey) === "true") return;

    // Check if computer workspace already has files
    try {
      const computerEntries = await this.computerFs.readdir("/");
      if (computerEntries.length > 0) {
        this.writeMetadata(markerKey, "true");
        return;
      }
    } catch {
      // not ready or empty — proceed to copy check
    }

    // Throwaway legacy workspace: reads the shell-Workspace SQL tables
    // (still resident in this DO's SQLite) plus the R2 spill bucket.
    // Read-only — copied into the computer VFS, never written.
    const legacy = new Workspace({
      name: () => this.sessionId() || "session-pending",
      r2: this.env.WORKSPACE_BUCKET,
      sql: this.ctx.storage.sql,
    });

    let oldPaths: string[];
    try {
      oldPaths = await legacy._getAllPaths();
    } catch (e) {
      // No legacy tables (fresh session) — nothing to copy.
      log("info", "session-compat-no-legacy", {
        sessionId: this.sessionId(),
        error: e instanceof Error ? e.message : String(e),
      });
      this.writeMetadata(markerKey, "true");
      return;
    }
    if (oldPaths.length === 0) {
      this.writeMetadata(markerKey, "true");
      return;
    }

    log("info", "session-compat-copy-start", {
      sessionId: this.sessionId(),
      count: oldPaths.length,
    });

    // Dirs first so file writes never race their parents.
    for (const path of oldPaths) {
      try {
        const st = await legacy.stat(path);
        if (st?.type === "directory" && path !== "/") {
          await this.computerFs.mkdir(path, { recursive: true });
        }
      } catch (e) {
        log("warn", "session-compat-copy-error", {
          sessionId: this.sessionId(),
          path,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    for (const path of oldPaths) {
      try {
        const st = await legacy.stat(path);
        if (st?.type === "file") {
          const bytes = await legacy.readFileBytes(path);
          if (bytes !== null) {
            await this.computerFs.writeFileBytes(path, bytes);
          }
        }
      } catch (e) {
        log("warn", "session-compat-copy-error", {
          sessionId: this.sessionId(),
          path,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    this.writeMetadata(markerKey, "true");
    log("info", "session-compat-copy-done", {
      sessionId: this.sessionId(),
      count: oldPaths.length,
    });
  }

  /**
   * Force the next `warmSkills()` call to re-fetch from UserControl and
   * re-scan the workspace. Call this from any in-DO path that mutates the
   * skill state (session overrides, workspace SKILL.md writes) so the
   * change is visible immediately rather than waiting up to SKILLS_TTL_MS.
   */
  bumpSkillsGeneration(): void {
    this._skillsWarmedAt = 0;
  }

  /**
   * Warm the skill registry. Loads personal skills from UserControl,
   * scans the workspace for SKILL.md files, and merges built-in skills.
   * Caches the merged list and the rendered manifest on this instance so
   * `getSystemPrompt()` can read them synchronously.
   *
   * Called from `onChatMessage()` before each turn. TTL-cached (SKILLS_TTL_MS)
   * so subsequent turns within the window skip the personal-skill HTTP fetch
   * and workspace scan entirely — this was a 100-300ms per-turn overhead
   * before the cache landed. If everything fails the session continues with
   * no skills (degrade gracefully, never block the chat turn).
   */
  private async warmSkills(): Promise<void> {
    // TTL guard — skip re-warm if we have a recent successful result.
    // Mutations bump _skillsWarmedAt to 0 via bumpSkillsGeneration().
    if (
      this._skills !== null &&
      isCacheFresh(this._skillsWarmedAt, CodingAgent.SKILLS_TTL_MS)
    ) {
      return;
    }

    const ownerEmail = this.readMetadata("owner_email");
    const personal: Skill[] = [];
    let sessionOverrides: Array<{ skillName: string; enabled: boolean }> = [];
    if (ownerEmail) {
      try {
        const stub = getUserControlStub(this.env, ownerEmail);
        const client = createPersonalSkillClient(stub);
        const list = await client.list();
        personal.push(...list);
      } catch (error) {
        log("warn", "skills-personal-load-failed", {
          sessionId: this.sessionId(),
          error: error instanceof Error ? error.message : String(error),
        });
      }

      // Fetch per-session skill overrides (mirror of MCP overrides). Stored
      // as `(session_id, skill_name, enabled)` rows on UserControl.
      try {
        const stub = getUserControlStub(this.env, ownerEmail);
        const res = await stub.fetch(`https://user-control/sessions/${encodeURIComponent(this.sessionId())}/skill-overrides`);
        if (res.ok) {
          const body = (await res.json()) as { overrides: Array<{ skillName: string; enabled: boolean }> };
          sessionOverrides = body.overrides ?? [];
        }
      } catch (error) {
        log("warn", "skills-session-overrides-load-failed", {
          sessionId: this.sessionId(),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let workspace: Skill[] = [];
    try {
      workspace = await scanWorkspaceSkills(this.workspace);
    } catch (error) {
      log("warn", "skills-workspace-scan-failed", {
        sessionId: this.sessionId(),
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const builtin = listBuiltinSkills();

    const merged = mergeSkills(personal, workspace, builtin);

    // Apply per-session overrides to the merged list. Absence of an
    // override means the skill keeps its source-level default (personal
    // can be off, workspace and builtin default on). The renderManifest
    // filter on `enabled` does the actual gating.
    if (sessionOverrides.length > 0) {
      const overrideMap = new Map(sessionOverrides.map((o) => [o.skillName, o.enabled]));
      for (const skill of merged) {
        if (overrideMap.has(skill.name)) {
          skill.enabled = overrideMap.get(skill.name)!;
        }
      }
    }

    this._skills = merged;
    this._skillManifest = renderSkillManifest(merged) || null;
    this._skillsWarmedAt = Date.now();
    log("info", "skills-warmed", {
      sessionId: this.sessionId(),
      personal: personal.length,
      workspace: workspace.length,
      builtin: builtin.length,
      merged: merged.length,
      sessionOverrides: sessionOverrides.length,
    });
  }

  /**
   * Fetch the admin-managed global system-prompt prefix from SharedIndex
   * and cache it on this DO. Called from `onChatMessage()` before
   * `getSystemPrompt()` so the sync accessor can read it. Caches with a
   * short TTL so admin edits propagate to running sessions within a minute.
   */
  private async warmGlobalPrompt(): Promise<void> {
    const now = Date.now();
    if (now - this._adminPrefixFetchedAt < CodingAgent.ADMIN_PREFIX_TTL_MS) {
      return;
    }
    try {
      const stub = this.env.SHARED_INDEX.get(this.env.SHARED_INDEX.idFromName("global"));
      const response = await stub.fetch("https://shared-index/global-config/system_prompt_prefix");
      const body = (await response.json()) as { value: string | null };
      this._adminPrefix = body.value && body.value.trim() ? body.value : null;
      this._adminPrefixFetchedAt = now;
    } catch (error) {
      log("warn", "admin-prefix-fetch-failed", {
        sessionId: this.sessionId(),
        error: error instanceof Error ? error.message : String(error),
      });
      // Leave the previous cached value in place — better stale than empty.
    }
  }

  /**
   * Resolve a skill by name from the warmed cache. Used by the `skill`
   * tool to render full content on demand.
   */
  getSkillByName(name: string): Skill | null {
    if (!this._skills) return null;
    return this._skills.find((s) => s.name === name) ?? null;
  }

  /** Render the on-demand `skill` tool output for a given skill name. */
  renderSkillForTool(name: string): string | null {
    const skill = this.getSkillByName(name);
    if (!skill) return null;
    return renderSkillContent(skill);
  }

  /** List the warmed skills' name + source pairs (used by the skill tool's not-found branch). */
  listSkillNames(): Array<{ name: string; source: "personal" | "workspace" | "builtin" }> {
    if (!this._skills) return [];
    return this._skills.map((s) => ({ name: s.name, source: s.source }));
  }

  /**
   * Cached workspace root summary. Refreshed asynchronously by
   * `refreshWorkspaceSummary()` (called from onChatMessage before the
   * prompt is composed) because the computer VFS has no synchronous
   * read. `getWorkspaceSummary()` stays synchronous for getSystemPrompt.
   */
  private _workspaceSummary: string | null = null;

  private async refreshWorkspaceSummary(): Promise<void> {
    try {
      const entries = await this.workspace.readDir("/");
      if (!entries.length) {
        this._workspaceSummary = null;
        return;
      }
      const lines = entries.slice(0, 40).map((entry) => {
        return entry.type === "directory" ? `${entry.name}/` : entry.name;
      });
      let result = "```\n" + lines.join("\n") + "\n```";
      if (entries.length > 40) {
        result += `\n(${entries.length} entries total, showing first 40)`;
      }
      this._workspaceSummary = result;
    } catch {
      // workspace may not be ready — no summary this turn
      this._workspaceSummary = null;
    }
  }

  /**
   * Build a bounded workspace summary — shallow root listing only.
   * Returns null if the workspace is empty. Capped at ~40 entries
   * to prevent bloating the system prompt on large repos.
   */
  private getWorkspaceSummary(): string | null {
    return this._workspaceSummary;
  }

  getTools(): ToolSet {
    const appConfig = this.appConfigFromSession();
    const ownerEmail = this.readMetadata("owner_email") ?? undefined;
    const isChatMonitorBrain = this.readMetadata("is_chat_monitor_brain") === "true";
    const chatMonitorSpaceId = this.readMetadata("chat_monitor_space_id") || undefined;
    return buildToolsForThink(this.env, this.workspace, appConfig, {
      agent: this,
      // Parent reference for facet-mode explore/task tools.
      // Typed loosely on the agentic side to avoid a circular import.
      parentAgent: this,
      oauthTools: this.cachedOAuthTools,
      oauthToolExec: (serverId: string, name: string, args: unknown) => this.callOAuthToolViaHub(serverId, name, args),
      browserEnabled: this.browserEnabled(),
      isAdminUser: isAdmin(ownerEmail ?? null, this.env),
      ownerId: this.resolveOwnerId(ownerEmail),
      ownerEmail,
      sessionId: this.sessionId(),
      // Chat-monitor brain context — when set, agentic registers a
      // first-party `chat_reply` tool with no MCP namespace so the
      // persona can refer to it by its bare name.
      isChatMonitorBrain,
      chatMonitorSpaceId,
      // Forward tool-produced attachments (e.g. browser_execute screenshots)
      // to the SSE stream so the chat UI can render them in real time, and
      // persist them to SQLite so history restore after reload can surface
      // the same images. Persisted under `message_id = toolCallId` initially;
      // `runThinkChat` rebinds the rows to the assistant message id after
      // the stream completes.
      onToolAttachments: (toolCallId, attachments) => this.recordToolAttachments(toolCallId, attachments),
      stateBackend: this.stateBackend,
      shellRuntime: this.computerWorkspace.runtime as unknown as WorkspaceRuntimeClient,
      mcpGatekeepers: this.mcpGatekeepers,
      todoStore: this.todoStore(),
      readAttachment: (i: { id: string; offset?: number; limit?: number }) => this.readSessionDocument(i),
      resolveImage: (ref: string) => this.resolveImageRef(ref),
      sessionTools: this.sessionToolHost(),
    });
  }

  /** Build an AppConfig from Think's per-session config, falling back to env defaults. */
  private appConfigFromSession(): AppConfig {
    const config = this.getConfig();
    if (config) {
      return {
        activeGateway: config.activeGateway,
        aiGatewayBaseURL: config.aiGatewayBaseURL,
        gitAuthorEmail: config.gitAuthorEmail,
        gitAuthorName: config.gitAuthorName,
        model: config.model,
        opencodeBaseURL: config.opencodeBaseURL,
        systemPromptPrefix: config.systemPromptPrefix,
        exploreModel: config.exploreModel,
        taskModel: config.taskModel,
        exploreMode: config.exploreMode ?? "inprocess",
        taskMode: config.taskMode ?? "inprocess",
      };
    }
    return {
      activeGateway: "opencode",
      aiGatewayBaseURL: this.env.AI_GATEWAY_BASE_URL,
      gitAuthorEmail: this.env.GIT_AUTHOR_EMAIL ?? "dodo@example.com",
      gitAuthorName: this.env.GIT_AUTHOR_NAME ?? "Dodo",
      model: this.env.DEFAULT_MODEL,
      opencodeBaseURL: this.env.OPENCODE_BASE_URL,
      exploreModel: this.env.DEFAULT_EXPLORE_MODEL,
      taskModel: this.env.DEFAULT_TASK_MODEL,
      exploreMode: "inprocess",
      taskMode: "inprocess",
    };
  }

  /**
   * Cap on how long listOAuthTools waits for in-flight MCP connections.
   * Static and writable only so tests can shorten it.
   */
  static oauthToolsWaitMs = OAUTH_TOOLS_WAIT_MS;

  /** Hub DO OAuth provider: pins the step-up issuer on code exchange (src/mcp-oauth-provider.ts). */
  override createMcpOAuthProvider(callbackUrl: string): DodoOAuthClientProvider {
    return new DodoOAuthClientProvider(this.ctx.storage, this.name, callbackUrl);
  }

  override onStart(): void | Promise<void> {
    // Opens the Think-era SessionManager (read-only history) and restarts
    // fibers an eviction interrupted. See DodoAgentBase.
    super.onStart();
    this.mcp.configureOAuthCallback({
      successRedirect: "/mcp-oauth-success",
      errorRedirect: "/mcp-oauth-error",
    });

    // The Agents SDK owns this DO's alarm: schedule() tasks, the fiber
    // keep-alive heartbeat and eviction recovery all run from Agent.alarm().
    // Don't override alarm() or call storage.setAlarm() here — a no-op
    // "mcp-hygiene" override did both until 2026-10 and silently broke
    // session cron jobs, the watchdog and mid-turn eviction recovery.

    // Sessions from before the single-session rule could hold several Think
    // sessions; keep the most recent so migration reads one history.
    const thinkSessions = this.sessions.sessionIds();
    if (thinkSessions.length > 1) {
      const [latest, ...rest] = thinkSessions;
      log("warn", "multiple think sessions found, using most recent", { sessionId: this.sessionId(), count: thinkSessions.length });
      this.setThinkSessionId(latest!);
      for (const extra of rest) this.sessions.delete(extra);
    }

    // Dodo's existing init logic
    const details = this.readSessionDetails();
    this.setState({
      ...(this.state as SessionState),
      ...details,
      activeStreamCount: this.clients.size,
      messageCount: this.messageCount(),
    } as never);

    // Reconcile orphaned prompt queue — if no prompt is active but the queue
    // has items, the DO likely evicted between lifecycle.finish() clearing
    // active_prompt_id and the queue dequeue running. Use lifecycle.start
    // with source="queue" to drain a single item with the right policy.
    if (this.control.readActivePromptId()) {
      // finish() drains the queue itself.
      void this.failInterruptedInlinePrompt();
    } else {
      void this.drainOneQueuedPrompt();
    }

    // Hub DO: a step-up park whose expiry could not be scheduled.
    this.rescheduleUnscheduledParks();
  }

  /**
   * A fresh instance found an active prompt with no fiber: an inline run
   * (sync /message, image generation) that died with the old instance, or a
   * prompt evicted before its fiber spawned. Nothing will ever finish it, so
   * fail it; otherwise the session stays "running" and every prompt queues
   * behind it. Fiber-backed prompts are left to onFiberRecovered.
   */
  private async failInterruptedInlinePrompt(): Promise<void> {
    const promptId = this.control.readActivePromptId();
    if (!promptId || this.readPromptFiberId(promptId) || (await this.hasFiberForPrompt(promptId))) return;
    // Finished or replaced while we asked the SDK. lifecycle.finish would
    // ignore it anyway; this keeps the warning below honest.
    if (this.control.readActivePromptId() !== promptId) return;
    log("warn", "failing an inline prompt interrupted by a restart", { sessionId: this.sessionId(), promptId });
    try {
      await this.finishPrompt(promptId, { error: "Interrupted: the session restarted while this prompt was running", status: "failed" });
    } catch (error) {
      log("warn", "could not fail the interrupted inline prompt", { sessionId: this.sessionId(), promptId, error: String(error) });
    }
    this.emitEvent({ data: this.listPrompts(), type: "prompt" });
    this.emitEvent({ data: this.readSessionDetails(), type: "state" });
  }

  private async drainOneQueuedPrompt(): Promise<void> {
    const next = (Array.from(this.ctx.storage.sql.exec("SELECT id, content, author_email FROM prompt_queue ORDER BY position ASC LIMIT 1"))[0] as SqlRow | null);
    if (!next) return;
    const queuedId = String(next.id);
    const content = String(next.content);
    const authorEmail = next.author_email ? String(next.author_email) : null;
    this.ctx.storage.sql.exec("DELETE FROM prompt_queue WHERE id = ?", queuedId);
    this.emitEvent({ data: this.readQueueState(), type: "queue_update" });
    await this.sessionLifecycle.start({ source: "queue", content, authorEmail });
  }

  async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // Normalise the incoming owner email and reconcile if it's drifted from
    // the stored owner_email metadata. This runs for every HTTP request into
    // the DO (sessions *and* the per-user OAuth hub) so Access identity drift
    // is caught before any MCP call.
    const incomingEmail = (request.headers.get("x-owner-email") ?? request.headers.get("x-dodo-owner-email") ?? "")
      .trim()
      .toLowerCase();
    if (incomingEmail) {
      await this.reconcileOwnerIdentity(incomingEmail);
    }

    // One-time copy of legacy R2 workspace files into the computer workspace.
    await this.ensureSessionCompat();

    try {
      if (request.method === "GET" && url.pathname === "/ws") {
        // Non-WebSocket request to the WS endpoint
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }

      if (request.method === "GET" && url.pathname === "/") {
        // No prompt yet: load the owner's config so the details show the
        // owner's model, not the Worker default. Only when the session has
        // no config: a later change to the owner's config shows from the
        // next prompt.
        if (!this.getConfig()) await this.refreshConfigFromOwner();
        return Response.json(this.readSessionDetails());
      }

      if (request.method === "DELETE" && url.pathname === "/") {
        const ownerEmail = request.headers.get("x-owner-email");
        if (ownerEmail && !this.readMetadata("owner_email")) {
          this.writeMetadata("owner_email", ownerEmail);
        }
        const sid = this.sessionId();
        await this.syncSessionIndex({ status: "deleted" });
        await this.destroyStorage();
        return Response.json({ deleted: true, sessionId: sid });
      }

      // MCP connection status — surfaces per-config connect/listTools results
      // from the last connectMcpServers() run. Failures here are why tools
      // sometimes silently fail to appear; the UI can read this endpoint to
      // show "✗ <name>: <error>" alongside each MCP config row.
      if (request.method === "GET" && url.pathname === "/mcp-status") {
        const statuses = Array.from(this.mcpStatus.entries()).map(([id, s]) => ({
          id,
          name: s.name,
          url: s.url,
          ok: s.ok,
          toolCount: s.toolCount,
          error: s.error,
          lastCheckedAt: s.lastCheckedAt,
        }));
        return Response.json({ statuses });
      }

      // Debug endpoint: run compaction diagnostics without side effects
      if (request.method === "POST" && url.pathname === "/debug/evict") {
        log("warn", "debug: evicting session DO", { sessionId: this.sessionId(), activePrompt: this.readMetadata("active_prompt_id") });
        // Abort after the response is sent; the next request or alarm starts a fresh instance.
        setTimeout(() => this.ctx.abort("debug evict"), 50);
        return Response.json({ evicting: true });
      }

      if (request.method === "POST" && url.pathname === "/debug/compact") {
        if (this.agentEngine() !== "pi") return Response.json({ error: "session is not on pi yet" }, { status: 409 });
        const before = Number(this.readMetadata("pi_context_tokens") ?? 0);
        const settled = await this.piEngine().compact();
        return Response.json({ before, settled, compactionCount: await this.refreshPiCompactionCount() });
      }

      if (request.method === "GET" && url.pathname === "/debug/compaction") {
        if (this.agentEngine() === "pi") {
          // pi compacts on its own (background + blocking + overflow retry); report what it did.
          const details = this.readSessionDetails();
          return Response.json({
            engine: "pi",
            model: details.model,
            contextWindow: details.contextWindow,
            contextBudget: details.contextBudget,
            contextTokens: Number(this.readMetadata("pi_context_tokens") ?? 0),
            usagePercent: details.contextUsagePercent,
            compactionCount: details.compactionCount,
            ...(await this.piEngine().inspect()),
          });
        }
        // Think-era session not migrated yet: nothing compacts it any more.
        return Response.json({ engine: "think", note: "history moves to pi on the next prompt; pi compacts from then on" });
      }

      if (request.method === "GET" && url.pathname === "/messages") {
        return Response.json({ messages: await this.listMessages() });
      }

      if (request.method === "GET" && url.pathname === "/prompts") {
        return Response.json({ prompts: this.listPrompts(), needsInput: this.readNeedsInput() });
      }

      if (request.method === "GET" && url.pathname === "/todos") {
        return Response.json({ items: this.listTodos() });
      }

      if (request.method === "GET" && url.pathname === "/prompts/count") {
        // Lightweight count endpoint used by the UserControl idle-session
        // sweep. Full /prompts would serialise the whole list.
        // `messages` counts transcript messages too: a fork imports the
        // source's messages but not its prompt rows, so prompts alone
        // reads 0 and the sweep would delete a forked conversation.
        // message_metadata gets a row for every message appendTranscript
        // writes (fork import, /generate). Think-era history is counted
        // from its own table, which stays in place after migration to pi.
        // Overcounting only keeps a session; undercounting deletes one.
        const row = (Array.from(this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM prompts"))[0] as SqlRow | null);
        const msgRow = (Array.from(this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM message_metadata"))[0] as SqlRow | null);
        const thinkMessages = this.sessions.sessionIds().reduce((n, id) => n + this.sessions.getMessageCount(id), 0);
        return Response.json({ count: Number(row?.n ?? 0), messages: Math.max(Number(msgRow?.n ?? 0), thinkMessages) });
      }

      if (request.method === "GET" && url.pathname === "/prompt-queue") {
        return Response.json(this.readQueueState());
      }

      if (request.method === "DELETE" && url.pathname.startsWith("/prompt-queue/")) {
        const queueId = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
        this.ctx.storage.sql.exec("DELETE FROM prompt_queue WHERE id = ?", queueId);
        this.emitEvent({ data: this.readQueueState(), type: "queue_update" });
        return Response.json({ deleted: true, id: queueId });
      }

      if (request.method === "GET" && url.pathname === "/cron") {
        return Response.json({ jobs: this.listCronJobs() });
      }

      if (request.method === "POST" && url.pathname === "/cron") {
        return await this.handleCreateCron(request);
      }

      if (request.method === "DELETE" && url.pathname.startsWith("/cron/")) {
        return await this.handleDeleteCron(url.pathname.split("/").at(-1) ?? "");
      }

      // Session watchdog — autonomous stall detection for long-running
      // prompts. PUT installs/replaces a watchdog; GET reports config
      // + counters; DELETE removes the watchdog and cancels its
      // schedule. See src/watchdog.ts for the pure decision logic.
      if (request.method === "GET" && url.pathname === "/engine") {
        const engine = this.agentEngine();
        if (engine !== "pi" || url.searchParams.get("detail") !== "1") return Response.json({ engine });
        return Response.json({ engine, ...(await this.piEngine().inspect()) });
      }
      if (request.method === "PUT" && url.pathname === "/engine") {
        const body = (await request.json().catch(() => ({}))) as { engine?: unknown };
        return this.handleSetEngine(body.engine);
      }
      if (request.method === "GET" && url.pathname === "/watchdog") {
        return Response.json(this.watchdogStore.read());
      }
      if (request.method === "PUT" && url.pathname === "/watchdog") {
        return await this.handleInstallWatchdog(request);
      }
      if (request.method === "DELETE" && url.pathname === "/watchdog") {
        return await this.handleDeleteWatchdog();
      }

      // Phase 5 — facet transcripts surface. Two read-only endpoints
      // backing the `GET /session/:id/facets` /
      // `GET /session/:id/facets/:facetName/transcript` HTTP routes.
      if (request.method === "GET" && url.pathname === "/facets") {
        const limit = Number(url.searchParams.get("limit") ?? 50);
        return Response.json({ runs: await this.listFacetRuns(limit) });
      }

      if (url.pathname.startsWith("/facets/")) {
        const parts = url.pathname.split("/").filter(Boolean);
        // GET /facets/<facetName>/transcript
        if (request.method === "GET" && parts.length === 3 && parts[2] === "transcript") {
          const facetName = decodeURIComponent(parts[1]);
          const transcript = await this.getFacetTranscript(facetName);
          if (!transcript) {
            return Response.json({ error: "facet not found" }, { status: 404 });
          }
          return Response.json(transcript);
        }
        // POST /facets/<facetName>/apply — merge scratch writes back
        // into the parent workspace. Body: { paths: string[] }.
        if (request.method === "POST" && parts.length === 3 && parts[2] === "apply") {
          const facetName = decodeURIComponent(parts[1]);
          let body: { paths?: unknown };
          try {
            body = (await request.json()) as { paths?: unknown };
          } catch {
            return Response.json({ error: "invalid JSON body" }, { status: 400 });
          }
          if (!Array.isArray(body.paths) || !body.paths.every((p) => typeof p === "string")) {
            return Response.json(
              { error: "body.paths must be an array of strings" },
              { status: 400 },
            );
          }
          const paths = body.paths as string[];
          if (paths.length === 0) {
            return Response.json(
              { error: "body.paths must be non-empty" },
              { status: 400 },
            );
          }
          if (paths.length > 500) {
            return Response.json(
              { error: "body.paths too large (max 500 per call)" },
              { status: 400 },
            );
          }
          try {
            const result = await this.applyTaskScratch(facetName, paths);
            return Response.json(result);
          } catch (err) {
            if (err instanceof FacetNotFoundError) {
              return Response.json({ error: "facet not found" }, { status: 404 });
            }
            throw err;
          }
        }
      }

      if (request.method === "GET" && url.pathname === "/snapshot") {
        // Phase 0 diagnostics for fork-snapshot 400s — measure the
        // serialized JSON size before it crosses the wire so we know
        // exactly what the receiver is dealing with. (plan
        // 2026-04-25-dodo-seed-fork-large-snapshot.md phase 0)
        const exportStart = Date.now();
        const snapshot = await this.exportSnapshot();
        const exportMs = Date.now() - exportStart;
        const serializeStart = Date.now();
        const json = JSON.stringify(snapshot);
        const serializeMs = Date.now() - serializeStart;
        const fileCount = Array.isArray((snapshot as { files?: unknown[] }).files)
          ? (snapshot as { files: unknown[] }).files.length
          : 0;
        log("info", "snapshot: exported", {
          sessionId: this.sessionId() || request.headers.get("x-dodo-session-id") || "",
          fileCount,
          jsonBytes: json.length,
          jsonSizeMB: (json.length / 1024 / 1024).toFixed(2),
          exportMs,
          serializeMs,
        });
        return new Response(json, {
          headers: {
            "content-type": "application/json",
            "content-length": String(json.length),
          },
        });
      }

      if (request.method === "POST" && (url.pathname === "/snapshot" || url.pathname === "/snapshot/import")) {
        return await this.handleImportSnapshot(request);
      }

      if (request.method === "GET" && url.pathname === "/events") {
        return await this.openEventStream(request);
      }

      if (request.method === "GET" && url.pathname === "/browser") {
        const enabled = this.browserEnabled();
        const sid = this.sessionId() || request.headers.get("x-dodo-session-id") || "";
        return Response.json({ browserEnabled: enabled, sessionId: sid });
      }

      if (url.pathname === "/browser/live") {
        if (!this.browser) return Response.json({ error: "No browser binding" }, { status: 404 });
        if (request.method === "DELETE") return Response.json({ closed: await this.browser.close() });
        const view = await this.browser.liveView({ mode: "tab" });
        if (!view) return Response.json({ error: "No browser running in this session. It starts on the first browser_execute call." }, { status: 404 });
        return Response.json(view, { headers: { "cache-control": "no-store" } });
      }

      if (request.method === "PUT" && url.pathname === "/browser") {
        const body = (await request.json()) as { enabled?: boolean };
        const enabled = Boolean(body.enabled);
        this.writeMetadata("browser_enabled", String(enabled));
        const sid = this.sessionId() || request.headers.get("x-dodo-session-id") || "";
        return Response.json({ browserEnabled: enabled, sessionId: sid });
      }

      if (request.method === "GET" && url.pathname === "/goal") {
        return Response.json(this.readGoalState());
      }

      if (request.method === "PUT" && url.pathname === "/goal") {
        const body = (await request.json()) as { text?: string; maxTurns?: number; role?: string };
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          return Response.json({ error: "text required (non-empty string)" }, { status: 400 });
        }
        const state = this.setGoal({
          text: body.text,
          maxTurns: body.maxTurns,
          role: body.role,
        });
        return Response.json(state);
      }

      if (request.method === "DELETE" && url.pathname === "/goal") {
        this.clearGoal();
        return Response.json({ cleared: true });
      }

      if (request.method === "PUT" && url.pathname === "/autopilot-flag") {
        const body = (await request.json()) as { isAutopilot?: boolean; role?: string };
        const isAutopilot = Boolean(body.isAutopilot);
        this.writeMetadata("is_autopilot", String(isAutopilot));
        if (body.role) {
          this.writeMetadata("autopilot_role", body.role);
        }
        return Response.json({ isAutopilot, role: body.role ?? null });
      }

      if (request.method === "GET" && url.pathname === "/autopilot-flag") {
        const isAutopilot = this.readMetadata("is_autopilot") === "true";
        const role = this.readMetadata("autopilot_role");
        return Response.json({ isAutopilot, role });
      }

      // Chat-monitor brain flag — mirrors autopilot-flag. Set by
      // ChatMonitorAgent when it spawns a brain session; the `chat_reply`
      // MCP tool refuses to send unless the calling session has this flag.
      if (request.method === "PUT" && url.pathname === "/chat-monitor-flag") {
        const body = (await request.json()) as { isChatMonitorBrain?: boolean; spaceId?: string };
        const flag = Boolean(body.isChatMonitorBrain);
        this.writeMetadata("is_chat_monitor_brain", String(flag));
        if (typeof body.spaceId === "string" && body.spaceId.length > 0) {
          this.writeMetadata("chat_monitor_space_id", body.spaceId);
        } else if (!flag) {
          this.writeMetadata("chat_monitor_space_id", "");
        }
        return Response.json({ isChatMonitorBrain: flag, spaceId: body.spaceId ?? null });
      }

      if (request.method === "GET" && url.pathname === "/chat-monitor-flag") {
        const flag = this.readMetadata("is_chat_monitor_brain") === "true";
        const spaceId = this.readMetadata("chat_monitor_space_id") || null;
        return Response.json({ isChatMonitorBrain: flag, spaceId });
      }

      // Per-session system-prompt prefix. Mirrors the user-level
      // `systemPromptPrefix` but is local to this session. Used by
      // ChatMonitorAgent to install the chat-monitor brain's persona +
      // hard rules. Layered ABOVE user/admin prefixes in getSystemPrompt.
      if (request.method === "PUT" && url.pathname === "/system-prompt-prefix") {
        const body = (await request.json()) as { text?: string };
        if (typeof body.text === "string") {
          this.writeMetadata("session_system_prompt_prefix", body.text);
        } else {
          this.writeMetadata("session_system_prompt_prefix", "");
        }
        return Response.json({ ok: true });
      }

      if (request.method === "GET" && url.pathname === "/system-prompt-prefix") {
        return Response.json({ text: this.readMetadata("session_system_prompt_prefix") || "" });
      }

      if (request.method === "GET" && url.pathname === "/files") {
        return await this.handleListFiles(url);
      }

      if (request.method === "GET" && url.pathname === "/file") {
        return await this.handleReadFile(url);
      }

      if (request.method === "GET" && url.pathname === "/artifacts") {
        return await this.handleArtifactsInfo(request);
      }

      if (request.method === "PUT" && url.pathname === "/file") {
        return await this.handleWriteFile(request, url);
      }

      if (request.method === "PATCH" && url.pathname === "/file") {
        return await this.handleReplaceInFile(request, url);
      }

      if (request.method === "DELETE" && url.pathname === "/file") {
        return await this.handleDeleteFile(url);
      }

      if (request.method === "POST" && url.pathname === "/search") {
        return await this.handleSearchFiles(request);
      }

      if (request.method === "POST" && url.pathname === "/execute") {
        return await this.handleExecute(request);
      }

      if (request.method === "GET" && url.pathname === "/git/status") {
        return await this.handleGitStatus(url);
      }

      if (request.method === "GET" && url.pathname === "/git/log") {
        return await this.handleGitLog(url);
      }

      if (request.method === "GET" && url.pathname === "/git/diff") {
        return await this.handleGitDiff(url);
      }

      if (request.method === "POST" && url.pathname === "/git/init") {
        return await this.handleGitInit(request);
      }

      if (request.method === "POST" && url.pathname === "/git/clone") {
        return await this.handleGitClone(request);
      }

      if (request.method === "POST" && url.pathname === "/git/add") {
        return await this.handleGitAdd(request);
      }

      if (request.method === "POST" && url.pathname === "/git/commit") {
        return await this.handleGitCommit(request);
      }

      if (request.method === "POST" && url.pathname === "/git/branch") {
        return await this.handleGitBranch(request);
      }

      if (request.method === "POST" && url.pathname === "/git/checkout") {
        return await this.handleGitCheckout(request);
      }

      if (request.method === "POST" && url.pathname === "/git/pull") {
        return await this.handleGitPull(request);
      }

      if (request.method === "POST" && url.pathname === "/git/push") {
        return await this.handleGitPush(request);
      }

      if (request.method === "POST" && url.pathname === "/git/push-checked") {
        return await this.handleGitPushChecked(request);
      }

      if (request.method === "POST" && url.pathname === "/git/verify-branch") {
        return await this.handleGitVerifyBranch(request);
      }

      if (request.method === "POST" && url.pathname === "/git/remote") {
        return await this.handleGitRemote(request);
      }

      if (request.method === "POST" && url.pathname === "/git/publish-to-github") {
        return await this.handleGitPublishToGitHub(request);
      }

      if (request.method === "POST" && url.pathname === "/message") {
        return await this.handleMessage(request);
      }

      if (request.method === "POST" && url.pathname === "/prompt") {
        return await this.handlePrompt(request);
      }

      if (request.method === "POST" && url.pathname === "/generate") {
        return await this.handleGenerate(request);
      }

      if (request.method === "POST" && url.pathname === "/edit-image") {
        return await this.handleEditImage(request);
      }

      if (request.method === "POST" && url.pathname === "/abort") {
        return await this.handleAbort();
      }

      if (request.method === "PUT" && url.pathname === "/model-override") {
        return await this.handleModelOverride(request);
      }

      return new Response("Not Found", { status: 404 });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unexpected request failure";
      return Response.json({ error: message }, { status: 400 });
    }
  }

  // ─── WebSocket lifecycle (Agent SDK / partyserver) ───

  async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    const url = new URL(ctx.request.url);
    const email = url.searchParams.get("email") ?? "anonymous";
    const displayName = url.searchParams.get("displayName") ?? email;
    const permission = url.searchParams.get("permission") ?? "readwrite";
    const lastMessageCountParam = url.searchParams.get("lastMessageCount");

    // Cap'n Web RPC protocol — store transport for message routing
    if (url.searchParams.get("protocol") === "capnweb") {
      const transport = new AgentConnectionTransport(connection);
      this.transports.set(connection.id, transport);
      // Future: create RpcSession with transport and wire to DodoPublicApi
      // For now, the transport is stored so onMessage can route to it.
      return;
    }

    this.presence.join(connection.id, {
      connectedAt: Date.now(),
      displayName,
      email,
      permission,
    });

    // Determine which messages to send in the ready payload.
    // If the client provides lastMessageCount (reconnection), only send
    // messages they haven't seen yet. Otherwise send the last 50.
    const allMessages = await this.listMessages();
    let messages: ChatMessageRecord[];
    if (lastMessageCountParam !== null) {
      const lastCount = Math.max(0, parseInt(lastMessageCountParam, 10) || 0);
      messages = allMessages.slice(lastCount);
    } else {
      messages = allMessages.slice(-50);
    }

    const readyPayload = JSON.stringify({
      type: "ready",
      state: this.readSessionDetails(),
      presence: this.presence.getAll(),
      messages,
      totalMessages: allMessages.length,
    });
    connection.send(readyPayload);

    // Broadcast updated presence to all WebSocket clients
    this.broadcastPresence();
  }

  async onMessage(connection: Connection, message: WSMessage): Promise<void> {
    if (typeof message !== "string") return;

    // Route Cap'n Web RPC messages to the stored transport
    const transport = this.transports.get(connection.id);
    if (transport) {
      transport.deliver(message);
      return;
    }

    this.presence.updateActivity(connection.id);

    let parsed: { type: string; [key: string]: unknown };
    try {
      parsed = JSON.parse(message);
    } catch {
      connection.send(JSON.stringify({ type: "error", error: "Invalid JSON" }));
      return;
    }

    // Enforce permission: readonly clients cannot perform write actions
    const writeActions = new Set(["prompt", "message", "abort", "cron-create", "cron-delete"]);
    if (writeActions.has(parsed.type)) {
      const permission = this.getConnectionPermission(connection);
      if (permission === "readonly") {
        return; // silently drop — readonly clients cannot perform write actions
      }
    }

    switch (parsed.type) {
      case "ping":
        connection.send(JSON.stringify({ type: "pong" }));
        break;

      case "typing": {
        const isTyping = Boolean(parsed.isTyping);
        this.presence.setTyping(connection.id, isTyping);
        this.broadcastTyping();
        break;
      }

      case "prompt": {
        const content = typeof parsed.content === "string" ? parsed.content.trim() : "";
        const entry = this.presence.get(connection.id);
        const sessionId = this.sessionId();
        if (!sessionId) {
          connection.send(JSON.stringify({ type: "error", error: "Session not initialized" }));
          return;
        }
        const r = await this.sessionLifecycle.start({ source: "user", content, authorEmail: entry?.email });
        if (r.kind === "rejected") {
          connection.send(JSON.stringify({ type: "error", error: r.message }));
        } else if (r.kind === "queued") {
          connection.send(JSON.stringify({ type: "prompt_queued", promptId: r.promptId, position: r.position, queued: true }));
        } else if (r.kind === "started") {
          connection.send(JSON.stringify({ type: "prompt_queued", promptId: r.promptId }));
        }
        break;
      }

      case "abort": {
        const r = await this.sessionLifecycle.abortActive();
        if (r.kind === "noop") {
          connection.send(JSON.stringify({ type: "error", error: "No active prompt" }));
        } else {
          connection.send(JSON.stringify({ type: "aborted", promptId: r.promptId }));
        }
        break;
      }

      default:
        connection.send(JSON.stringify({ type: "error", error: `Unknown message type: ${parsed.type}` }));
    }
  }

  async onClose(connection: Connection): Promise<void> {
    // Clean up Cap'n Web transport if present
    const transport = this.transports.get(connection.id);
    if (transport) {
      transport.close();
      this.transports.delete(connection.id);
    }

    const hadEntry = this.presence.has(connection.id);
    this.presence.leave(connection.id);
    if (hadEntry) {
      this.broadcastPresence();
    }
  }

  async onError(connectionOrError: Connection | unknown, error?: unknown): Promise<void> {
    // Handle the Connection overload
    if (connectionOrError && typeof connectionOrError === "object" && "id" in connectionOrError) {
      const connection = connectionOrError as Connection;
      // Clean up Cap'n Web transport if present
      const transport = this.transports.get(connection.id);
      if (transport) {
        transport.abort(error);
        this.transports.delete(connection.id);
      }
      this.presence.leave(connection.id);
      this.broadcastPresence();
    }
  }

  /** Broadcast a JSON message to all connected WebSocket clients (excluding one). */
  private broadcastToWebSockets(message: string, excludeId?: string): void {
    for (const conn of this.getConnections()) {
      if (excludeId && conn.id === excludeId) continue;
      try {
        conn.send(message);
      } catch {
        // connection may have closed
      }
    }
  }

  /** Get the permission level for a WebSocket connection. */
  private getConnectionPermission(connection: Connection): string {
    const entry = this.presence.get(connection.id);
    return entry?.permission ?? "readonly";
  }

  /** Broadcast current presence list to all WebSocket clients. */
  private broadcastPresence(): void {
    const payload = JSON.stringify({
      type: "presence",
      users: this.presence.getAll(),
    });
    this.broadcastToWebSockets(payload);
  }

  /** Broadcast current typing users to all WebSocket clients. */
  private broadcastTyping(): void {
    const payload = JSON.stringify({
      type: "typing",
      users: this.presence.getAll().filter((u) => u.isTyping),
    });
    this.broadcastToWebSockets(payload);
  }

  private initializeSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Sidecar metadata for Think messages — Dodo-specific fields
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS message_metadata (
        message_id TEXT PRIMARY KEY,
        author_email TEXT,
        model TEXT,
        provider TEXT,
        token_input INTEGER NOT NULL DEFAULT 0,
        token_output INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      )
    `);

    // Attachment refs (screenshots, generated images, user uploads) tied to
    // a specific message. Stored here instead of inside the Think UIMessage
    // parts because:
    //   1. Think's enforceRowSizeLimit replaces tool outputs > 1KB with a
    //      placeholder during persistence — base64 screenshots would vanish.
    //   2. Tool-result events fire with the tool_call_id before the assistant
    //      message the tool ran under has an id. Persisting refs here (keyed
    //      by message_id — initially the tool_call bucket, later rebound to
    //      the assistant message id once known) lets history restore surface
    //      screenshots for the right message on reload.
    //
    // R2 lifecycle (30 days) is the canonical retention; this table is just
    // a pointer index. If a pointer outlives its R2 object the client gets
    // a 404 on load — acceptable degradation for long-gone history.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS message_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL,
        tool_call_id TEXT,
        media_type TEXT NOT NULL,
        url TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL,
        name TEXT,
        created_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_message_attachments_msg ON message_attachments(message_id)",
    );
    // Migration: add `name` to DOs created before the column existed. SQLite
    // throws "duplicate column" if it's already there — swallow that so the
    // migration is idempotent on every boot.
    try {
      this.ctx.storage.sql.exec("ALTER TABLE message_attachments ADD COLUMN name TEXT");
    } catch {
      // column already exists — expected on all but the first boot after deploy
    }

    // Lazy attachment reads: large docs (PDFs/text) are stored to R2 as
    // readable text and tracked here. The model sees only a ~40-token stub
    // in the prompt and pulls slices on demand via `read_attachment`.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS session_documents (
        doc_id       TEXT PRIMARY KEY,
        message_id   TEXT NOT NULL,
        label        TEXT NOT NULL,
        media_type   TEXT NOT NULL,
        r2_url       TEXT NOT NULL,
        total_chars  INTEGER NOT NULL,
        est_tokens   INTEGER NOT NULL,
        created_at   INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS idx_session_documents_msg ON session_documents(message_id)",
    );

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS prompts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        result_message_id TEXT,
        fiber_id TEXT,
        author_email TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS cron_jobs (
        schedule_id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        prompt TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS prompt_queue (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        author_email TEXT,
        created_at INTEGER NOT NULL,
        position INTEGER NOT NULL
      )
    `);

    // Per-session todo list — backs the `todo_*` tools. Scoped to the
    // session so no cross-session leakage. Persisted through compaction
    // (which summarizes messages, not this table) so the model always
    // has a stable checklist to refer to after context summaries.
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS session_todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','in_progress','completed','cancelled')),
        priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Phase 5 — facet run index. Tracks every ExploreAgent / TaskAgent
    // invocation on this session so `GET /session/:id/facets` can
    // enumerate recent facet runs and deep-link into their transcripts.
    //
    // One row per run; facet transcripts themselves live in the facet
    // DO's own SQLite (see ExploreAgent.getTranscript / TaskAgent.getTranscript).
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS facet_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        facet_type TEXT NOT NULL CHECK(facet_type IN ('explore','task')),
        facet_name TEXT NOT NULL,
        input TEXT NOT NULL,
        summary_preview TEXT,
        token_input INTEGER NOT NULL DEFAULT 0,
        token_output INTEGER NOT NULL DEFAULT 0,
        workspace_mode TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL CHECK(status IN ('running','completed','failed'))
      )
    `);

    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_prompts_created ON prompts(created_at)");
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_prompt_queue_position ON prompt_queue(position ASC)");
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_session_todos_status ON session_todos(status)");
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_facet_runs_started ON facet_runs(started_at DESC)");
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_facet_runs_name ON facet_runs(facet_name)");
  }

  /**
   * Expose a stable read/write surface to the `todo_*` tools in agentic.ts
   * without coupling them to the DO internals. Each method is a small,
   * synchronous SQL operation — no async bookkeeping needed.
   */
  private listTodos(): TodoItem[] {
    const rows = Array.from(this.ctx.storage.sql.exec(
      "SELECT id, content, status, priority, created_at, updated_at FROM session_todos ORDER BY id ASC",
    ));
    return rows.map((r) => ({
      id: Number(r.id),
      content: String(r.content),
      status: r.status as TodoStatus,
      priority: r.priority as TodoPriority,
    }));
  }

  /** Broadcast the current todo list to all SSE/WebSocket subscribers. */
  private emitTodos(): void {
    this.emitEvent({ data: { items: this.listTodos() }, type: "todos" });
  }

  private todoStore(): TodoStore {
    return {
      list: () => this.listTodos(),
      add: (content, priority) => {
        const now = nowEpoch();
        this.ctx.storage.sql.exec(
          "INSERT INTO session_todos (content, status, priority, created_at, updated_at) VALUES (?, 'pending', ?, ?, ?)",
          content,
          priority ?? "medium",
          now,
          now,
        );
        this.emitTodos();
      },
      update: (id, patch) => {
        const now = nowEpoch();
        const existing = (Array.from(this.ctx.storage.sql.exec("SELECT id FROM session_todos WHERE id = ?", id))[0] as SqlRow | null);
        if (!existing) return false;
        if (patch.status) {
          this.ctx.storage.sql.exec(
            "UPDATE session_todos SET status = ?, updated_at = ? WHERE id = ?",
            patch.status,
            now,
            id,
          );
        }
        if (patch.content) {
          this.ctx.storage.sql.exec(
            "UPDATE session_todos SET content = ?, updated_at = ? WHERE id = ?",
            patch.content,
            now,
            id,
          );
        }
        if (patch.priority) {
          this.ctx.storage.sql.exec(
            "UPDATE session_todos SET priority = ?, updated_at = ? WHERE id = ?",
            patch.priority,
            now,
            id,
          );
        }
        this.emitTodos();
        return true;
      },
      clear: () => {
        this.ctx.storage.sql.exec("DELETE FROM session_todos");
        this.emitTodos();
      },
    };
  }

  private async handleListFiles(url: URL): Promise<Response> {
    const path = normalizePath(url.searchParams.get("path") ?? "/");

    // Fast path: serve from the cached artifacts clone when available.
    // The cache only exists once a turn has flushed; before that, fall
    // through to the workspace shell so the first turn renders normally.
    // We catch any error so a transient artifacts hiccup never breaks
    // the file tree.
    try {
      const cache = await this.getArtifactsFsCache();
      if (cache) {
        const result = await listArtifactsTree(cache, path);
        if (result) return Response.json(result);
      }
    } catch (err) {
      log("warn", "[files] artifacts fast-path failed, falling back", { path, err: err instanceof Error ? err.message : String(err) });
    }

    const entries = await this.workspace.readDir(path);
    return Response.json({ entries: entries.map((entry) => this.mapWorkspaceEntry(entry)) });
  }

  private async handleReadFile(url: URL): Promise<Response> {
    const path = normalizePath(url.searchParams.get("path") ?? "");

    // Same fast-path strategy as handleListFiles. If the file isn't
    // present in the artifacts clone (e.g. written this turn but not
    // yet flushed) we drop through to the workspace.
    try {
      const cache = await this.getArtifactsFsCache();
      if (cache) {
        const result = await readArtifactsFile(cache, path);
        if (result) return Response.json(result);
      }
    } catch (err) {
      log("warn", "[file] artifacts fast-path failed, falling back", { path, err: err instanceof Error ? err.message : String(err) });
    }

    const content = await this.workspace.readFile(path);
    if (content === null) {
      return Response.json({ error: `File not found: ${path}` }, { status: 404 });
    }

    return Response.json({ content, path });
  }

  /**
   * Return artifacts repo metadata + a short-lived authenticated clone
   * URL the customer can paste into a terminal. Token TTL matches what
   * `getOrCreateArtifactsContext` mints (1h).
   *
   * Falls back to the `x-dodo-session-id` header for the session id
   * hint — DO metadata isn't populated until the first message/prompt
   * runs through `ensureMetadata`, so a fresh session that has only
   * ever been hit on this endpoint would otherwise lose the name.
   */
  private async handleArtifactsInfo(request: Request): Promise<Response> {
    const sessionIdHint = this.sessionId() || request.headers.get("x-dodo-session-id") || "";
    const ctx = await this.getOrCreateArtifactsContext(sessionIdHint).catch(() => null);
    if (!ctx) {
      return Response.json({ error: "Artifacts unavailable for this session" }, { status: 503 });
    }
    const cloneUrl = buildArtifactsCloneUrl(ctx.remote, ctx.tokenSecret);
    return Response.json({
      name: sessionIdHint ? `dodo-${sessionIdHint}` : null,
      remote: ctx.remote,
      cloneUrl,
      // Surface the same TTL the binding minted so the UI can show
      // an accurate "regenerate" hint as expiry approaches.
      tokenTtlSeconds: ARTIFACTS_TOKEN_TTL_SECONDS,
    });
  }

  private async handleWriteFile(request: Request, url: URL): Promise<Response> {
    const path = normalizePath(url.searchParams.get("path") ?? "");
    const body = writeFileSchema.parse(await request.json());
    await this.workspace.writeFile(path, body.content, body.mimeType);
    const content = await this.workspace.readFile(path);
    this.emitEvent({ data: { path, type: "write" }, type: "file" });
    return Response.json({ content, path, written: true });
  }

  private async handleReplaceInFile(request: Request, url: URL): Promise<Response> {
    const path = normalizePath(url.searchParams.get("path") ?? "");
    const body = replaceFileSchema.parse(await request.json());
    const result = await this.stateBackend.replaceInFile(path, body.search, body.replacement);
    this.emitEvent({ data: { path, type: "edit" }, type: "file" });
    return Response.json({ path, result });
  }

  private async handleDeleteFile(url: URL): Promise<Response> {
    const path = normalizePath(url.searchParams.get("path") ?? "");
    if (path === "/") {
      return Response.json({ error: "Cannot delete workspace root" }, { status: 400 });
    }
    await this.workspace.rm(path, { force: true, recursive: true });
    this.emitEvent({ data: { path, type: "delete" }, type: "file" });
    return Response.json({ deleted: true, path });
  }

  private async handleSearchFiles(request: Request): Promise<Response> {
    const body = searchFilesSchema.parse(await request.json());
    const result = await this.stateBackend.searchFiles(body.pattern, body.query);
    return Response.json({ matches: result });
  }

  private async handleExecute(request: Request): Promise<Response> {
    const body = executeCodeSchema.parse(await request.json());
    const ownerEmail = request.headers.get("x-owner-email") ?? this.readMetadata("owner_email") ?? undefined;
    this.ensureMetadata(this.requireSessionId(request), ownerEmail);

    if (!this.env.LOADER) {
      throw new Error("Dynamic Worker loader is not configured");
    }

    const outbound = this.env.OUTBOUND ?? null;

    const executor = new DynamicWorkerExecutor({
      globalOutbound: outbound,
      loader: this.env.LOADER,
      timeout: 30000,
    });

    const execution: ExecuteResult = await executor.execute(body.code, [resolveProvider(stateToolsFromBackend(this.stateBackend))]);

    this.emitEvent({ data: execution, type: "execution" });
    return Response.json(execution, { status: execution.error ? 400 : 200 });
  }

  private async handleGitInit(request: Request): Promise<Response> {
    const body = gitDirSchema.parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    const result = await git.init({ defaultBranch: "main", dir: body.dir ? normalizePath(body.dir) : undefined });
    return Response.json(result);
  }

  private async handleGitClone(request: Request): Promise<Response> {
    const body = gitCloneSchema.parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    const dir = body.dir ? normalizePath(body.dir) : undefined;
    const ownerEmail = request.headers.get("x-owner-email") ?? this.readMetadata("owner_email") ?? undefined;
    const token = await resolveRemoteToken({ dir, env: this.env, git, url: body.url, ownerEmail });
    // depth 0 = full history (pass undefined to isomorphic-git), undefined = shallow default of 1
    const cloneDepth = body.depth === 0 ? undefined : (body.depth ?? 1);
    const result = await git.clone({
      branch: body.branch,
      depth: cloneDepth,
      dir,
      singleBranch: body.singleBranch ?? true,
      token,
      url: body.url,
    });
    return Response.json(result);
  }

  private async handleGitAdd(request: Request): Promise<Response> {
    const body = z.object({ dir: z.string().optional(), filepath: z.string().min(1) }).strict().parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    try {
      return Response.json(await git.add({ dir: body.dir ? normalizePath(body.dir) : undefined, filepath: body.filepath }));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("Could not find HEAD") || msg.includes("NotFoundError") || msg.includes("Could not find .git")) {
        return Response.json({ error: "No git repository found. Run git_init to create one, or git_clone to clone an existing repo." }, { status: 400 });
      }
      return Response.json({ error: msg }, { status: 400 });
    }
  }

  private async handleGitCommit(request: Request): Promise<Response> {
    const body = gitCommitSchema.parse(await request.json());
    const ownerEmail = request.headers.get("x-owner-email");
    if (ownerEmail && !this.readMetadata("owner_email")) {
      this.writeMetadata("owner_email", ownerEmail);
    }
    const git = createWorkspaceGit(this.computerFs);
    try {
      const dir = body.dir ? normalizePath(body.dir) : undefined;
      const statusEntries = await git.status({ dir });
      if (!Array.isArray(statusEntries) || statusEntries.length === 0) {
        return Response.json({ error: "Nothing to commit. Make sure you edited files and staged them before committing." }, { status: 400 });
      }
      const config = await this.readAppConfig();
      // Use x-author-email when present so guest commits land under the
      // committing human's identity, not the session owner's. The header
      // is set server-side from the authenticated email — clients can't
      // spoof it. (audit finding M10)
      const authorEmail = request.headers.get("x-author-email");
      const result = await git.commit({ author: defaultAuthor(config, authorEmail), dir, message: body.message });
      return Response.json(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Translate common git errors into actionable messages
      if (msg.includes("startsWith") || msg.includes("Could not find HEAD") || msg.includes("NotFoundError")) {
        // Check if git is initialized
        try {
          await git.log({ depth: 1, dir: body.dir ? normalizePath(body.dir) : undefined });
        } catch {
          return Response.json({ error: "No git repository found. Run git_init to create one, or git_clone to clone an existing repo." }, { status: 400 });
        }
        return Response.json({ error: "Nothing to commit. Stage files with git_add before committing." }, { status: 400 });
      }
      return Response.json({ error: msg }, { status: 400 });
    }
  }

  private async handleGitStatus(url: URL): Promise<Response> {
    const git = createWorkspaceGit(this.computerFs);
    const dir = url.searchParams.get("dir");
    try {
      const entries = await git.status({ dir: dir ? normalizePath(dir) : undefined });
      return Response.json({ entries });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("Could not find HEAD") || msg.includes("NotFoundError")) {
        return Response.json({ error: "No git repository found. Run git_init to create one, or git_clone to clone an existing repo." }, { status: 400 });
      }
      return Response.json({ error: msg }, { status: 400 });
    }
  }

  private async handleGitLog(url: URL): Promise<Response> {
    const git = createWorkspaceGit(this.computerFs);
    const dir = url.searchParams.get("dir");
    const depth = url.searchParams.get("depth");
    try {
      const entries = await git.log({ depth: depth ? Number(depth) : undefined, dir: dir ? normalizePath(dir) : undefined });
      return Response.json({ entries });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("Could not find HEAD") || msg.includes("NotFoundError")) {
        return Response.json({ error: "No git history found. Run git_init to create a repository, or git_clone to clone an existing one." }, { status: 400 });
      }
      return Response.json({ error: msg }, { status: 400 });
    }
  }

  private async handleGitDiff(url: URL): Promise<Response> {
    const git = createWorkspaceGit(this.computerFs);
    const dir = url.searchParams.get("dir");
    try {
      const entries = await git.diff({ dir: dir ? normalizePath(dir) : undefined });
      return Response.json({ entries });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("Could not find HEAD") || msg.includes("NotFoundError")) {
        return Response.json({ error: "No git repository found. Run git_init to create one, or git_clone to clone an existing repo." }, { status: 400 });
      }
      return Response.json({ error: msg }, { status: 400 });
    }
  }

  private async handleGitBranch(request: Request): Promise<Response> {
    const body = gitBranchSchema.parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    return Response.json(await git.branch({ delete: body.delete, dir: body.dir ? normalizePath(body.dir) : undefined, list: body.list, name: body.name }));
  }

  private async handleGitCheckout(request: Request): Promise<Response> {
    const body = gitCheckoutSchema.parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    return Response.json(
      await git.checkout({ branch: body.branch, dir: body.dir ? normalizePath(body.dir) : undefined, force: body.force, ref: body.ref }),
    );
  }

  private async handleGitPull(request: Request): Promise<Response> {
    const body = z.object({ dir: z.string().optional(), ref: z.string().optional(), remote: z.string().optional() }).strict().parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    const dir = body.dir ? normalizePath(body.dir) : undefined;
    const ownerEmail = request.headers.get("x-owner-email") ?? this.readMetadata("owner_email") ?? undefined;
    const token = await resolveRemoteToken({ dir, env: this.env, git, remote: body.remote, ownerEmail });
    const config = await this.readAppConfig();
    return Response.json(await git.pull({ author: defaultAuthor(config), dir, ref: body.ref, remote: body.remote, token }));
  }

  private async handleGitPush(request: Request): Promise<Response> {
    const body = z.object({ dir: z.string().optional(), force: z.boolean().optional(), ref: z.string().optional(), remote: z.string().optional(), baseRef: z.string().optional(), expectedFiles: z.array(z.string()).optional() }).strict().parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    const dir = body.dir ? normalizePath(body.dir) : undefined;
    const ownerEmail = request.headers.get("x-owner-email") ?? this.readMetadata("owner_email") ?? undefined;
    try {
      const token = await resolveRemoteToken({ dir, env: this.env, git, remote: body.remote, ownerEmail });
      const result = await git.push({ dir, force: body.force, ref: body.ref, remote: body.remote, token });
      if (!result.ok) {
        const refErrors = Object.entries(result.refs ?? {})
          .filter(([, v]) => !v.ok)
          .map(([k, v]) => `${k}: ${v.error}`)
          .join("; ");
        return Response.json({ error: `Push failed: ${refErrors || "remote rejected the push"}`, refs: result.refs }, { status: 422 });
      }
      // Detect no-op pushes: ok=true but no refs changed
      const refs = result.refs ?? {};
      if (Object.keys(refs).length === 0) {
        return Response.json({ error: "Push was a no-op — no refs were pushed. Verify you are on the correct branch and have committed changes.", refs }, { status: 422 });
      }
      if (body.ref) {
        const verification = await verifyRemoteBranch({
          baseRef: body.baseRef,
          dir,
          env: this.env,
          expectedFiles: body.expectedFiles,
          git,
          ownerEmail,
          ref: body.ref,
          remote: body.remote,
        });
        if (!verification.ok) {
          return Response.json({ error: verification.error ?? `Branch '${body.ref}' failed verification after push`, refs, verification }, { status: 422 });
        }
        return Response.json({ ...result, verification });
      }
      return Response.json(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("Could not find HEAD") || msg.includes("NotFoundError")) {
        return Response.json({ error: "No git repository found. Run git_init to create one, or git_clone to clone an existing repo." }, { status: 400 });
      }
      if (msg.includes("remote") || msg.includes("getRemoteInfo")) {
        return Response.json({ error: "No remote configured. Run git_clone to work with a remote repository, or add a remote with git_remote." }, { status: 400 });
      }
      return Response.json({ error: msg }, { status: 400 });
    }
  }

  private async handleGitPushChecked(request: Request): Promise<Response> {
    const body = z.object({ dir: z.string().optional(), force: z.boolean().optional(), ref: z.string().min(1), remote: z.string().optional(), baseRef: z.string().optional(), expectedFiles: z.array(z.string()).optional() }).strict().parse(await request.json());
    return this.handleGitPush(new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: JSON.stringify(body),
    }));
  }

  private async handleGitVerifyBranch(request: Request): Promise<Response> {
    const body = z.object({ dir: z.string().optional(), ref: z.string().min(1), remote: z.string().optional(), baseRef: z.string().optional(), expectedFiles: z.array(z.string()).optional() }).strict().parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    const dir = body.dir ? normalizePath(body.dir) : undefined;
    const ownerEmail = request.headers.get("x-owner-email") ?? this.readMetadata("owner_email") ?? undefined;
    const verification = await verifyRemoteBranch({
      baseRef: body.baseRef,
      dir,
      env: this.env,
      expectedFiles: body.expectedFiles,
      git,
      ownerEmail,
      ref: body.ref,
      remote: body.remote,
    });
    if (!verification.ok) {
      return Response.json(verification, { status: 422 });
    }
    return Response.json(verification);
  }

  private async handleGitRemote(request: Request): Promise<Response> {
    const body = gitRemoteSchema.parse(await request.json());
    const git = createWorkspaceGit(this.computerFs);
    const dir = body.dir ? normalizePath(body.dir) : undefined;
    return Response.json(
      await git.remote({ add: body.add, dir, list: body.list, remove: body.remove }),
    );
  }

  /**
   * Push the workspace to a freshly-created GitHub repo. The MCP tool
   * `publish_to_github` calls this after creating the repo via the GitHub API
   * — by the time we get here the remote URL is real and we just need to
   * configure a remote pointing at it and push.
   *
   * Distinct from `handleGitPush` because:
   *  - It (re)writes the `github` remote idempotently — handy when the user
   *    re-runs publish after fixing something.
   *  - It defaults `ref` to the current branch (or `main`) so the agent
   *    doesn't have to guess.
   *  - It rejects an empty workspace with a clear message before issuing
   *    a push that would just be a no-op.
   */
  private async handleGitPublishToGitHub(request: Request): Promise<Response> {
    const body = z.object({
      cloneUrl: z.string().url().describe("https://github.com/<owner>/<repo>.git"),
      dir: z.string().optional(),
      ref: z.string().optional(),
      remoteName: z.string().optional(),
    }).strict().parse(await request.json());

    const git = createWorkspaceGit(this.computerFs);
    const dir = body.dir ? normalizePath(body.dir) : undefined;
    const remoteName = body.remoteName ?? "github";
    const ownerEmail = request.headers.get("x-owner-email") ?? this.readMetadata("owner_email") ?? undefined;

    // Ensure the workspace is a git repo. If `flushTurnToArtifacts` already
    // ran this turn, it is. Otherwise initialise it, mirroring the auto-init
    // path in artifacts.ts so we never publish a repo with no history.
    try {
      await git.status({ dir });
    } catch {
      try {
        await git.init({ defaultBranch: "main", dir });
      } catch (err) {
        return Response.json({ error: `Could not init workspace as a git repo: ${err instanceof Error ? err.message : String(err)}` }, { status: 400 });
      }
    }

    // Resolve the branch to push. Prefer the explicit ref, then current
    // branch, then fall back to `main` (which is what artifacts.ts uses).
    let ref = body.ref;
    if (!ref) {
      try {
        const branchInfo = await git.branch({ dir, list: true });
        if (branchInfo && typeof branchInfo === "object" && "current" in branchInfo && typeof branchInfo.current === "string") {
          ref = branchInfo.current;
        }
      } catch {
        // Fall through — empty repos before the first commit have no branch.
      }
    }
    ref = ref ?? "main";

    // Refuse to publish a repo that has nothing to push. Without this check
    // git.push silently succeeds with zero refs, the GitHub repo stays empty,
    // and the user is left wondering why nothing happened.
    try {
      const log = await git.log({ depth: 1, dir, ref });
      if (!Array.isArray(log) || log.length === 0) {
        return Response.json({ error: `Branch '${ref}' has no commits. Stage and commit your work first (git_add + git_commit), then retry publish_to_github.` }, { status: 400 });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json({ error: `Branch '${ref}' has no commits or does not exist (${msg}). Stage and commit your work first.` }, { status: 400 });
    }

    // Configure the GitHub remote idempotently. `git.remote({ add })` errors
    // if the remote already exists, so remove first if present.
    try {
      const remotes = (await git.remote({ dir, list: true })) as unknown as Array<{ remote: string; url: string }>;
      if (Array.isArray(remotes) && remotes.some((r) => r.remote === remoteName)) {
        await git.remote({ dir, remove: remoteName });
      }
      await git.remote({ dir, add: { name: remoteName, url: body.cloneUrl } });
    } catch (err) {
      return Response.json({ error: `Could not configure '${remoteName}' remote: ${err instanceof Error ? err.message : String(err)}` }, { status: 500 });
    }

    // Resolve the GitHub token via the standard remote-url-aware path. This
    // honours per-user secrets first, then falls back to env (admin only) —
    // identical policy to git_push and pr_create.
    let token: string | undefined;
    try {
      token = await resolveRemoteToken({ dir, env: this.env, git, remote: remoteName, ownerEmail, url: body.cloneUrl });
    } catch (err) {
      return Response.json({ error: `Could not resolve GitHub token: ${err instanceof Error ? err.message : String(err)}` }, { status: 500 });
    }
    if (!token) {
      return Response.json({ error: "No GitHub token available for the push. Add 'github_token' via the secrets UI." }, { status: 400 });
    }

    try {
      const result = await git.push({ dir, ref, remote: remoteName, token });
      if (!result.ok) {
        const refErrors = Object.entries(result.refs ?? {})
          .filter(([, v]) => !v.ok)
          .map(([k, v]) => `${k}: ${v.error}`)
          .join("; ");
        return Response.json({ error: `Push to GitHub failed: ${refErrors || "remote rejected the push"}`, refs: result.refs }, { status: 422 });
      }
      const refs = result.refs ?? {};
      if (Object.keys(refs).length === 0) {
        return Response.json({ error: "Push was a no-op — no refs were pushed. The branch may already match the remote.", refs }, { status: 422 });
      }
      return Response.json({ ok: true, ref, remoteName, refs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return Response.json({ error: `Push to GitHub failed: ${msg}` }, { status: 500 });
    }
  }

  private async handleCreateCron(request: Request): Promise<Response> {
    const body = cronCreateSchema.parse(await request.json());
    return Response.json(await this.createCronJob(body), { status: 201 });
  }

  private async createCronJob(body: z.infer<typeof cronCreateSchema>): Promise<CronJobRecord> {
    let scheduled;
    if (body.type === "delayed") {
      scheduled = await this.schedule(body.delayInSeconds, "runCronPrompt", { description: body.description, prompt: body.prompt });
    } else if (body.type === "scheduled") {
      scheduled = await this.schedule(new Date(body.date), "runCronPrompt", { description: body.description, prompt: body.prompt });
    } else if (body.type === "cron") {
      scheduled = await this.schedule(body.cron, "runCronPrompt", { description: body.description, prompt: body.prompt });
    } else {
      scheduled = await this.scheduleEvery(body.intervalSeconds, "runCronPrompt", { description: body.description, prompt: body.prompt });
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO cron_jobs (schedule_id, description, prompt, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(schedule_id) DO UPDATE SET description = excluded.description, prompt = excluded.prompt",
      scheduled.id,
      body.description,
      body.prompt,
      nowEpoch(),
    );
    this.emitEvent({ type: "cron_update", data: { jobs: this.listCronJobs() } });
    return this.toCronJobRecord(scheduled, body.description, body.prompt);
  }

  private async handleDeleteCron(scheduleId: string): Promise<Response> {
    const id = decodeURIComponent(scheduleId);
    await this.deleteCronJob(id);
    return Response.json({ deleted: true, id });
  }

  private async deleteCronJob(id: string): Promise<boolean> {
    const cancelled = await this.cancelSchedule(id);
    this.ctx.storage.sql.exec("DELETE FROM cron_jobs WHERE schedule_id = ?", id);
    this.emitEvent({ type: "cron_update", data: { jobs: this.listCronJobs() } });
    return cancelled;
  }

  // ─── Agent session tools (schedule_prompt, request_user_input) ───────

  private sessionToolHost(): SessionToolHost {
    const toRecord = (j: CronJobRecord) => ({ id: j.id, description: j.description, prompt: j.payload, scheduleType: j.scheduleType, nextRunAt: j.nextRunAt });
    return {
      createSchedule: async ({ description, prompt, ...spec }) => toRecord(await this.createCronJob({ description, prompt, ...spec } as z.infer<typeof cronCreateSchema>)),
      listSchedules: () => this.listCronJobs().map(toRecord),
      cancelSchedule: (id) => this.deleteCronJob(id),
      requestUserInput: (input) => this.requestUserInput(input),
      resolveOAuthStepUp: (serverId) => this.resolveOAuthStepUp(serverId),
    };
  }

  readNeedsInput(): NeedsInput | null {
    const raw = this.readMetadata(NEEDS_INPUT_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as NeedsInput;
    } catch {
      return null;
    }
  }

  private clearNeedsInput(): void {
    if (this.readMetadata(NEEDS_INPUT_KEY) === null) return;
    this.ctx.storage.sql.exec("DELETE FROM metadata WHERE key = ?", NEEDS_INPUT_KEY);
    this.emitEvent({ type: "needs_input", data: null });
  }

  private async requestUserInput(input: { kind: InputKind; reason: string; oauthServerId?: string }): Promise<NeedsInput> {
    const current = this.readNeedsInput();
    if (input.oauthServerId) {
      // No await between read and write: parallel step-ups in one turn
      // can't overwrite each other. One notification per card, not per call.
      const { card, changed, fresh } = addOAuthStepUp(current, { kind: input.kind, reason: input.reason, serverId: input.oauthServerId }, new Date().toISOString());
      if (!changed) return card;
      this.writeMetadata(NEEDS_INPUT_KEY, JSON.stringify(card));
      this.emitEvent({ type: "needs_input", data: card });
      if (fresh) this.notifyNeedsInput(card.reason);
      return card;
    }
    // Models often follow a step-up card with their own request_user_input
    // (and the card can outlive automatic prompts): keep the Approve access
    // card instead of replacing it with one that has no button. The tool
    // result tells the model it was kept. Servers the hub no longer waits on
    // (approved, link expired) go first, so a dead card can't swallow a
    // new question.
    if (oauthEntriesOf(current).length > 0) {
      for (const { serverId } of oauthEntriesOf(current)) await this.resolveOAuthStepUp(serverId);
      const left = this.readNeedsInput();
      if (oauthEntriesOf(left).length > 0) return left!;
    }
    let liveView = false;
    if (this.browser) {
      try {
        liveView = !!(await this.browser.liveView({ mode: "tab" }))?.targets.length;
      } catch (err) {
        log("warn", "request_user_input: live view check failed", { sessionId: this.sessionId(), error: err instanceof Error ? err.message : String(err) });
      }
      // A step-up may have raised its card during that await.
      const now = this.readNeedsInput();
      if (oauthEntriesOf(now).length > 0) return now!;
    }
    const state: NeedsInput = { kind: input.kind, reason: input.reason, liveView, at: new Date().toISOString() };
    this.writeMetadata(NEEDS_INPUT_KEY, JSON.stringify(state));
    this.emitEvent({ type: "needs_input", data: state });
    this.notifyNeedsInput(input.reason);
    // Keep the browser (and the page the person must act on) alive past
    // Browser Run's idle keep_alive while we wait for them.
    if (liveView) await this.schedule(BROWSER_WARM_INTERVAL_SECONDS, "keepBrowserWarm", { left: BROWSER_WARM_TICKS });
    return state;
  }

  private notifyNeedsInput(reason: string): void {
    dispatchNotification(this.env, this.ctx, {
      kind: "needs-input",
      title: `Dodo needs you: ${this.control.read().title ?? this.sessionId()}`,
      body: reason.slice(0, 200),
      tags: "raising_hand,robot",
      priority: "high",
      ownerEmail: this.readMetadata("owner_email") ?? undefined,
    });
  }

  /**
   * A call to an OAuth server on the card worked. If the hub has no step-up
   * waiting for that server any more (the person approved, maybe before the
   * model ended its turn, or the link expired), take it off the card so the
   * button doesn't dead-end in "already connected". Only asks the hub when
   * the card has that server.
   */
  private async resolveOAuthStepUp(serverId: string): Promise<void> {
    if (!oauthEntriesOf(this.readNeedsInput()).some((e) => e.serverId === serverId)) return;
    let pending = true;
    try {
      pending = await this.oauthStepUpPendingViaHub(serverId);
    } catch (err) {
      log("warn", "oauth step-up pending check failed; keeping the card", { serverId, error: err instanceof Error ? err.message : String(err) });
    }
    if (pending) return;
    // Re-read: the card may have changed during the hub call.
    const current = this.readNeedsInput();
    if (!current) return;
    const next = removeOAuthStepUp(current, serverId);
    if (next === current) return;
    if (!next) {
      this.clearNeedsInput();
      return;
    }
    this.writeMetadata(NEEDS_INPUT_KEY, JSON.stringify(next));
    this.emitEvent({ type: "needs_input", data: next });
  }

  /** Schedule callback: one CDP command so Browser Run doesn't reclaim the browser while a person is needed. */
  async keepBrowserWarm(payload: { left: number }): Promise<void> {
    if (!this.browser || !this.readNeedsInput()?.liveView) return;
    try {
      const view = await this.browser.liveView({ mode: "tab" });
      if (!view) return; // gone already: don't create a new one
      const conn = await this.browser.connect();
      try {
        await conn.cdp.send("Browser.getVersion");
      } finally {
        conn.cdp.close();
      }
    } catch (err) {
      log("warn", "keepBrowserWarm failed", { sessionId: this.sessionId(), error: err instanceof Error ? err.message : String(err) });
    }
    if (payload.left > 1) await this.schedule(BROWSER_WARM_INTERVAL_SECONDS, "keepBrowserWarm", { left: payload.left - 1 });
  }

  /** POST the session's completion webhook (a doorbell: ids + status, no content). */
  private ringCompletionWebhook(promptId: string, status: "completed" | "failed" | "aborted"): void {
    const url = this.readMetadata(COMPLETION_WEBHOOK_KEY);
    if (!url) return;
    const body = JSON.stringify({
      event: "prompt.finished",
      sessionId: this.sessionId(),
      promptId,
      status,
      needsInput: this.readNeedsInput() !== null,
    });
    this.ctx.waitUntil(postCompletionWebhook(url, body).catch((err) => {
      log("warn", "completion webhook failed", { sessionId: this.sessionId(), promptId, error: err instanceof Error ? err.message : String(err) });
    }));
  }

  // ─── Session watchdog ──────────────────────────────────────────────
  //
  // Each session can have at most one watchdog. The config lives in
  // metadata under `watchdog_config` (JSON-encoded) and the recurring
  // tick is registered as a cron schedule pointing at
  // `runWatchdogCheck`. Counters (`watchdog_last_*`) are kept in
  // metadata for observability. The schedule id is also stored so
  // re-installs can cancel cleanly.

  private async handleInstallWatchdog(request: Request): Promise<Response> {
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return Response.json({ error: "Body must be JSON" }, { status: 400 });
    }
    let config: WatchdogConfig;
    try {
      config = normaliseWatchdogConfig(raw);
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
    }

    // Cancel any existing watchdog schedule before installing the new one.
    const prevScheduleId = this.watchdogStore.readScheduleId();
    if (prevScheduleId) {
      try { await this.cancelSchedule(prevScheduleId); } catch { /* no-op */ }
    }

    const scheduled = await this.schedule(config.checkCron, "runWatchdogCheck", {});
    this.watchdogStore.install(config, scheduled.id);
    return Response.json(this.watchdogStore.read(), { status: 201 });
  }

  private async handleDeleteWatchdog(): Promise<Response> {
    const scheduleId = this.watchdogStore.readScheduleId();
    if (scheduleId) {
      try { await this.cancelSchedule(scheduleId); } catch { /* no-op */ }
    }
    this.watchdogStore.uninstall();
    return Response.json({ deleted: true });
  }

  /** Recurring watchdog tick. Runs at the configured cron cadence;
   *  reads current session state, decides whether to act, and either
   *  notifies, aborts, or nudges. Safe to call when no watchdog is
   *  installed — it just no-ops. */
  async runWatchdogCheck(): Promise<void> {
    const config = this.watchdogStore.readConfig();
    if (!config) return;

    const now = nowEpoch();
    this.watchdogStore.recordChecked(now);

    // Resolve last-activity timestamp. `updated_at` is stamped on every
    // metadata write — we parse the ISO string back to epoch seconds.
    const snapshot = this.control.read();
    const updatedAtEpoch = snapshot.updatedAt
      ? Math.floor(Date.parse(snapshot.updatedAt) / 1000)
      : null;

    const verdict = evaluateSession(
      {
        status: snapshot.status,
        activePromptId: snapshot.activePromptId,
        lastActivityAt: updatedAtEpoch ?? 0,
        lastFiredForPromptId: this.watchdogStore.readLastFiredForPromptId(),
        config,
      },
      now * 1000,
    );
    if (verdict.kind !== "stalled") return;

    const sessionId = snapshot.sessionId ?? "unknown";
    const title = snapshot.title ?? sessionId;
    const ownerEmail = snapshot.ownerEmail ?? undefined;

    // Record fire BEFORE taking action so a retry of this same tick
    // (alarm replay) won't double-fire.
    this.watchdogStore.recordFired(verdict.activePromptId, now);

    const body = formatStallBody(sessionId, verdict, config.action);

    if (verdict.recommend === "abort" || verdict.recommend === "nudge") {
      try {
        await this.handleAbort();
      } catch (err) {
        // Abort failures are non-fatal — fall through to the notification
        // so the user finds out something went wrong.
        log("warn", "watchdog: abort failed", { sessionId, err: err instanceof Error ? err.message : String(err) });
      }
    }

    if (verdict.recommend === "nudge") {
      const nudge = config.nudgePrompt ?? DEFAULT_NUDGE_PROMPT;
      try {
        await this.sessionLifecycle.start({ source: "watchdog", content: nudge });
      } catch (err) {
        log("warn", "watchdog: nudge dispatch failed", { sessionId, err: err instanceof Error ? err.message : String(err) });
      }
    }

    dispatchNotification(this.env, this.ctx, {
      kind: "watchdog-stalled",
      title: `Dodo: ${title} (stalled)`,
      body,
      tags: "warning,robot",
      priority: "high",
      ownerEmail,
    });

    // Live UI update — emit on the per-session SSE channel so the
    // watchdog panel can refresh without polling.
    this.emitEvent({
      data: {
        action: config.action,
        stallSeconds: verdict.stallSeconds,
        activePromptId: verdict.activePromptId,
        firedAt: now,
      },
      type: "watchdog_fired",
    });
  }

  async runCronPrompt(payload: { description: string; prompt: string }, schedule?: { type?: string }): Promise<void> {
    // Pre-derive title from description when no title is set yet — cron
    // is invoked from a schedule callback, not a user, so we want the
    // schedule's description in the UI rather than a content-derived snippet.
    if (!this.control.readTitle()) {
      this.control.setTitle(payload.description);
    }
    // A one-off job (delayed / at a date) that comes due while another prompt
    // runs is queued: skipping it would lose it for good. Recurring jobs
    // (cron / interval) still skip a busy tick so they don't pile up.
    const oneOff = schedule?.type === "delayed" || schedule?.type === "scheduled";
    await this.sessionLifecycle.start({ source: "cron", content: payload.prompt, ...(oneOff ? { onBusy: "queue" as const } : {}) });
  }

  private listCronJobs(): CronJobRecord[] {
    const jobs: CronJobRecord[] = [];
    for (const row of Array.from(this.ctx.storage.sql.exec("SELECT schedule_id, description, prompt, created_at FROM cron_jobs ORDER BY created_at DESC"))) {
      const schedule = this.getSchedule<{ description: string; prompt: string }>(String(row.schedule_id));
      // A one-off that already fired has no schedule left: drop its row
      // (it used to linger in the list with id "missing").
      if (!schedule) {
        this.ctx.storage.sql.exec("DELETE FROM cron_jobs WHERE schedule_id = ?", String(row.schedule_id));
        continue;
      }
      jobs.push(this.toCronJobRecord(schedule, String(row.description), String(row.prompt), Number(row.created_at)));
    }
    return jobs;
  }

  private toCronJobRecord(
    schedule: ReturnType<CodingAgent["getSchedule"]>,
    description: string,
    prompt: string,
    createdAt = nowEpoch(),
  ): CronJobRecord {
    return {
      callback: schedule?.callback ?? "runCronPrompt",
      createdAt: epochToIso(createdAt),
      description,
      id: schedule?.id ?? "missing",
      nextRunAt: schedule ? epochToIso(schedule.time) : null,
      payload: prompt,
      scheduleType: schedule?.type ?? "scheduled",
    };
  }

  private async exportSnapshot(): Promise<SessionSnapshot | SnapshotV2> {
    const paths = await this.workspace.getAllPaths();
    const files: Array<{ content: string; path: string; encoding?: "base64" }> = [];

    for (const path of paths) {
      const stat = await this.workspace.stat(path);
      if (!stat || stat.type !== "file") {
        continue;
      }
      // Binary files (git internals) must be base64-encoded to survive JSON round-trip
      const isBinary = path.startsWith("/.git/") || path.includes("/.git/");
      if (isBinary) {
        const bytes = await this.workspace.readFileBytes(path);
        if (bytes !== null) {
          // Convert Uint8Array to base64 in chunks. The spread form
          // (`String.fromCharCode(...bytes)`) blows the call stack on git
          // pack files >~64 KB, which any non-trivial clone produces, and
          // aborts the snapshot export. (audit finding H9)
          files.push({ content: bytesToBase64Chunked(bytes), path, encoding: "base64" });
        }
      } else {
        const content = await this.workspace.readFile(path);
        if (content !== null) {
          files.push({ content, path });
        }
      }
    }

    // V2 snapshot: UIMessages + sidecar metadata, from whichever engine holds them
    const history = await this.transcriptUIMessages();
    return {
      version: 2,
      title: this.readMetadata("title"),
      files,
      messages: history.map((msg) => {
        const meta = this.readMessageMetadata(msg.id);
        return {
          uiMessage: msg,
          metadata: {
            authorEmail: meta?.authorEmail,
            model: meta?.model,
            provider: meta?.provider,
            tokenInput: meta?.tokenInput ?? 0,
            tokenOutput: meta?.tokenOutput ?? 0,
          },
        };
      }),
    } satisfies SnapshotV2;
  }

  private async handleImportSnapshot(request: Request): Promise<Response> {
    const ownerEmail = request.headers.get("x-owner-email");
    this.ensureMetadata(this.requireSessionId(request), ownerEmail);
    const url = new URL(request.url);
    let snapshotInput: unknown;
    const snapshotId = url.searchParams.get("snapshotId");
    if (snapshotId) {
      if (!ownerEmail) {
        throw new Error("Session has no owner_email. Run migration (POST /api/admin/migrate) to fix legacy sessions.");
      }
      const stub = getUserControlStub(this.env, ownerEmail);
      const response = await stub.fetch(`https://user-control/fork-snapshots/${encodeURIComponent(snapshotId)}`);
      snapshotInput = await response.json();
    } else {
      snapshotInput = await request.json();
    }

    const raw = snapshotInput as Record<string, unknown>;
    const version = typeof raw.version === "number" ? raw.version : 1;

    if (version === 2) {
      // V2 import: UIMessages + sidecar metadata → pi transcript
      const v2 = snapshotInput as SnapshotV2;
      if (v2.title) this.writeMetadata("title", v2.title);
      for (const file of v2.files) {
        const normalized = normalizePath(file.path);
        if ((file as { encoding?: string }).encoding === "base64") {
          // Decode base64 back to binary
          const binary = atob(file.content);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          await this.workspace.writeFileBytes(normalized, bytes);
        } else {
          await this.workspace.writeFile(normalized, file.content);
        }
      }
      await this.appendTranscript(v2.messages);

      return Response.json({ imported: true, version: 2, messages: v2.messages.length, files: v2.files.length });
    }

    // V1 import: flat ChatMessageRecord[] → pi transcript
    const snapshot = z.object({ files: z.array(z.object({ content: z.string(), path: z.string().min(1) })), messages: z.array(z.object({ content: z.string(), createdAt: z.string(), id: z.string(), model: z.string().nullable(), provider: z.string().nullable(), role: z.enum(["assistant", "system", "tool", "user"]) })), title: z.string().nullable() }).parse(snapshotInput) as SessionSnapshot;

    if (snapshot.title) {
      this.writeMetadata("title", snapshot.title);
    }

    for (const file of snapshot.files) {
      const normalized = normalizePath(file.path);
      if ((file as { encoding?: string }).encoding === "base64") {
        const binary = atob(file.content);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        await this.workspace.writeFileBytes(normalized, bytes);
      } else {
        await this.workspace.writeFile(normalized, file.content);
      }
    }

    await this.appendTranscript(
      snapshot.messages.map((message) => ({
        uiMessage: chatRecordToUIMessage(message),
        metadata: { authorEmail: message.authorEmail, model: message.model, provider: message.provider, tokenInput: message.tokenInput, tokenOutput: message.tokenOutput },
      })),
    );

    return Response.json({ imported: true, messages: snapshot.messages.length, files: snapshot.files.length });
  }

  private async handleMessage(request: Request): Promise<Response> {
    const input = sendMessageSchema.parse(await request.json());
    const sessionId = this.requireSessionId(request);
    const authorEmail = request.headers.get("x-author-email");
    const ownerEmail = request.headers.get("x-owner-email");
    this.mcpDepth = parseInt(request.headers.get("x-dodo-mcp-depth") ?? "0", 10) || 0;
    this.ensureMetadata(sessionId, ownerEmail);
    const overrideDenied = this.applyModelOverride(input, authorEmail);
    if (overrideDenied) return overrideDenied;

    // Server-side slash command routing so /generate works from every entry
    // point (browser UI, MCP tools, webhooks) — not just the client JS. We do
    // this before the active-prompt check because `runImageGeneration` has its
    // own 409 handling for that case.
    const imagePrompt = extractGeneratePrompt(input.content);
    if (imagePrompt) {
      this.ensureThinkConfig(request);
      return this.runImageGeneration({
        prompt: imagePrompt,
        sessionId,
        authorEmail,
        ownerEmail,
      });
    }

    // Text-only model + an image in play (attached, or the last generated
    // one): Clef decides edit (Replicate) vs question (the model, which can
    // use image_check). Needs the model config, hence ensureThinkConfig first.
    this.ensureThinkConfig(request);
    const editImages = await this.imageEditTarget(input.content, input.images);
    if (editImages) {
      return this.runImageGeneration({ prompt: input.content, sessionId, authorEmail, ownerEmail, images: editImages });
    }

    // handleMessage is synchronous — callers (MCP, external integrations) expect the
    // assistant response in the HTTP reply. Queuing would lose the response, so a
    // busy session gets 409 (the "message" policy rejects). The run goes through
    // SessionLifecycle like image generation: it holds the active prompt id, so an
    // async /prompt queues behind it instead of starting on top, and abort / the
    // watchdog can stop it. No fiber: the run is inline, and onStart fails it if
    // the DO restarts mid-run (failInterruptedInlinePrompt).
    //
    // Before status goes "running": ensureThinkConfig leaves a running
    // session's config alone.
    this.ensureThinkConfig(request);
    const started = await this.sessionLifecycle.start({ source: "message", content: input.content, authorEmail });
    if (started.kind === "rejected") {
      return Response.json({ error: started.reason === "busy" ? "A prompt is already running" : started.message }, { status: started.reason === "busy" ? 409 : 400 });
    }
    if (started.kind !== "started") {
      return Response.json({ error: "Unable to start the message" }, { status: 500 });
    }
    const promptId = started.promptId;
    const aborted = () => Response.json({ error: "Prompt aborted", aborted: true, promptId, sessionId }, { status: 409 });
    // start() awaits the session index sync after setting the active prompt.
    // An abort in that window finished the prompt before our controller
    // existed: don't run it.
    if (this.control.readActivePromptId() !== promptId) {
      // start()'s "running" index sync may have landed after the abort's "idle" one.
      // Unless a queued prompt has started since: then the index is right.
      if (!this.control.readActivePromptId()) await this.syncSessionIndex({ status: "idle" }).catch(() => {});
      this.emitEvent({ data: this.listPrompts(), type: "prompt" });
      this.emitEvent({ data: this.readSessionDetails(), type: "state" });
      return aborted();
    }
    this.markPromptRunning(promptId);

    // handleAbort() (and the watchdog) abort this controller via lifecycle.abortActive.
    const controller = new AbortController();
    this._fiberAbortController = controller;
    const signal = controller.signal;

    try {
      // Inside the try, so a UserControl failure here still sets the session idle.
      await this.readAppConfig({ promptStart: true });
      if (signal.aborted) return aborted();
      await this.migrateThinkSessionToPi();
      if (signal.aborted) return aborted();
      const result = await this.runPiChat(input.content, { promptId, authorEmail: authorEmail ?? undefined, images: input.images, signal });
      if (signal.aborted) return aborted();

      // Guard: treat empty LLM response as a failure (same as runFiberPrompt)
      if (!result.text && !result.assistantMessageId) {
        const message = "LLM returned an empty response — the model may be unavailable or the request was rejected. Try again or switch models.";
        this.emitEvent({ data: { message }, type: "error_message" });
        // lifecycle.finish sets the session idle and sends the prompt-error notification.
        await this.finishPrompt(promptId, { error: message, status: "failed" });
        return Response.json({ error: message, sessionId }, { status: 502 });
      }

      const config = this.getConfig();
      const assistantRecord = uiMessageToChatRecord(
        { id: result.assistantMessageId, role: "assistant", parts: [{ type: "text", text: result.text }] },
        { messageId: result.assistantMessageId, model: config?.model ?? null, provider: config?.activeGateway ?? null, tokenInput: result.tokenInput, tokenOutput: result.tokenOutput, authorEmail: null, createdAt: nowEpoch() },
      );

      // The answer goes out before finish, which may start a queued prompt.
      this.emitEvent({ data: assistantRecord, type: "message" });
      try {
        await this.finishPrompt(promptId, { resultMessageId: result.assistantMessageId, status: "completed", text: result.text });
      } catch (error) {
        // The answer is stored and sent, so the caller still gets it. If finish
        // threw before it released the session, release it here.
        log("error", "sync message: finish after a completed run failed", { sessionId, promptId, error: String(error) });
        // Best effort only: nothing here may fall through to the outer catch,
        // which would mark the delivered answer failed.
        try {
          if (this.control.readActivePromptId() === promptId) {
            try {
              this.updatePrompt(promptId, { status: "completed", resultMessageId: result.assistantMessageId });
            } catch (e) {
              log("error", "sync message: could not mark the prompt completed", { sessionId, promptId, error: String(e) });
            }
            this.control.endPrompt();
            await this.syncSessionIndex({ status: "idle" }).catch(() => {});
            this.ringCompletionWebhook(promptId, "completed");
          }
          this.afterRunIdle(); // flag-guarded: a no-op unless a config refresh is pending
          // finish may have thrown before (or while) draining the queue.
          if (!this.control.readActivePromptId()) void this.drainOneQueuedPrompt().catch(() => {});
        } catch (e) {
          log("error", "sync message: could not release the session after a failed finish", { sessionId, promptId, error: String(e) });
        }
      }

      return Response.json({ gateway: config?.activeGateway ?? "opencode", message: assistantRecord, promptId, sessionId, steps: result.steps, toolCalls: result.toolCalls });
    } catch (error) {
      // abortActive already finished the prompt as aborted.
      if (signal.aborted) return aborted();
      const message = error instanceof Error ? error.message : "Unknown LLM failure";
      this.emitEvent({ data: { message }, type: "error_message" });
      await this.finishPrompt(promptId, { error: message, status: "failed" });
      return Response.json({ error: message, sessionId }, { status: 502 });
    } finally {
      // A queued prompt may already have started its own fiber (and controller).
      if (this._fiberAbortController === controller) this._fiberAbortController = null;
      this.emitEvent({ data: this.listPrompts(), type: "prompt" });
      this.emitEvent({ data: this.readSessionDetails(), type: "state" });
    }
  }

  private async handlePrompt(request: Request): Promise<Response> {
    const input = sendMessageSchema.parse(await request.json());
    const sessionId = this.requireSessionId(request);
    const authorEmail = request.headers.get("x-author-email");
    const ownerEmail = request.headers.get("x-owner-email");
    this.mcpDepth = parseInt(request.headers.get("x-dodo-mcp-depth") ?? "0", 10) || 0;
    this.ensureMetadata(sessionId, ownerEmail);
    const overrideDenied = this.applyModelOverride(input, authorEmail);
    if (overrideDenied) return overrideDenied;
    this.ensureThinkConfig(request);
    if (input.callbackUrl !== undefined) {
      const bad = checkCallbackUrl(input.callbackUrl);
      if (bad) return Response.json({ error: bad }, { status: 400 });
      this.writeMetadata(COMPLETION_WEBHOOK_KEY, input.callbackUrl);
    }

    // Server-side slash routing — /generate works the same whether it comes
    // from the browser UI, an MCP `send_prompt` call, a webhook, etc. Image
    // uploads alongside /generate are ignored (FLUX-1-schnell is text-to-image
    // only; multi-reference inputs are FLUX.2).
    const imagePrompt = extractGeneratePrompt(input.content);
    if (imagePrompt) {
      return this.runImageGeneration({
        prompt: imagePrompt,
        sessionId,
        authorEmail,
        ownerEmail,
      });
    }

    // Text-only model + an image in play: Clef decides whether this is an
    // edit (Replicate) or a question (the model, with image_check).
    const editImages = await this.imageEditTarget(input.content, input.images);
    if (editImages) {
      return this.runImageGeneration({ prompt: input.content, sessionId, authorEmail, ownerEmail, images: editImages });
    }

    const r = await this.sessionLifecycle.start({
      source: "user",
      content: input.content,
      authorEmail,
      images: input.images,
    });
    if (r.kind === "rejected") {
      return Response.json({ error: r.message }, { status: 400 });
    }
    if (r.kind === "queued") {
      return Response.json({ status: "queued", promptId: r.promptId, position: r.position }, { status: 202 });
    }
    if (r.kind === "skipped") {
      // Shouldn't happen for source=user, but be defensive.
      return Response.json({ status: "skipped" }, { status: 409 });
    }
    return Response.json({ promptId: r.promptId, status: "queued" }, { status: 202 });
  }

  private async handleGenerate(request: Request): Promise<Response> {
    const input = generateImageSchema.parse(await request.json());
    const sessionId = this.requireSessionId(request);
    const authorEmail = request.headers.get("x-author-email");
    const ownerEmail = request.headers.get("x-owner-email");
    this.ensureMetadata(sessionId, ownerEmail);
    this.ensureThinkConfig(request);
    return this.runImageGeneration({
      prompt: input.content,
      sessionId,
      authorEmail,
      ownerEmail,
    });
  }

  /** Edit one or more images via Replicate. Same lifecycle/persistence as
   *  generation, but carries the input images through to the model. */
  private async handleEditImage(request: Request): Promise<Response> {
    const input = editImageSchema.parse(await request.json());
    const sessionId = this.requireSessionId(request);
    const authorEmail = request.headers.get("x-author-email");
    const ownerEmail = request.headers.get("x-owner-email");
    this.ensureMetadata(sessionId, ownerEmail);
    this.ensureThinkConfig(request);
    return this.runImageGeneration({
      prompt: input.content,
      sessionId,
      authorEmail,
      ownerEmail,
      images: input.images,
    });
  }

  /** Shared image-generation core. Invoked by `handleGenerate` (dedicated
   *  endpoint) and by `handleMessage`/`handlePrompt` when they detect a
   *  `/generate` slash command in the chat content. Returns a Response so
   *  callers can bubble errors and status codes without double-wrapping. */
  /** Resolve the Replicate image model from the session's Think config,
   *  falling back to the env default then the hardcoded nano-banana-2. */
  private resolveImageModel(): string {
    const fromConfig = this.getConfig()?.replicateImageModel?.trim();
    return fromConfig || this.env.DEFAULT_REPLICATE_IMAGE_MODEL || DEFAULT_REPLICATE_IMAGE_MODEL;
  }

  /**
   * Image generation + editing via Replicate (default `google/nano-banana-2`).
   * When `images` is non-empty the call edits those images; otherwise it's
   * text-to-image. Shared by `handleGenerate` (no images), the inline
   * `/generate` slash, and `handleEditImage` (with images).
   */
  private async runImageGeneration(opts: {
    prompt: string;
    sessionId: string;
    authorEmail: string | null;
    ownerEmail: string | null;
    images?: ReplicateImageInput[];
  }): Promise<Response> {
    if (opts.prompt.length > REPLICATE_MAX_PROMPT_LENGTH) {
      return Response.json({ error: `Prompt exceeds ${REPLICATE_MAX_PROMPT_LENGTH} characters` }, { status: 400 });
    }

    const isEdit = !!(opts.images && opts.images.length > 0);
    const model = this.resolveImageModel();

    // Start a synchronous prompt via lifecycle. image-gen's policy rejects
    // when busy (matches the pre-refactor 409 behaviour) and uses
    // synchronous=true so no fiber is spawned — we run inline below.
    const startResult = await this.sessionLifecycle.start({
      source: "image-gen",
      content: opts.prompt,
      authorEmail: opts.authorEmail,
    });
    if (startResult.kind === "rejected") {
      return Response.json({ error: "A prompt is already running" }, { status: 409 });
    }
    if (startResult.kind !== "started") {
      // Shouldn't be reachable for source=image-gen, but be safe.
      return Response.json({ error: "Unable to start image generation" }, { status: 500 });
    }
    const promptId = startResult.promptId;
    this.markPromptRunning(promptId);

    try {
      // 1. Persist user prompt message
      const userMsgId = await this.persistGenerateUserMessage(opts.prompt, opts.authorEmail);

      // 2. Generate / edit the image via Replicate.
      const result = await runReplicateImage({
        env: this.env,
        model,
        prompt: opts.prompt,
        images: opts.images,
      });
      const imageData = result.imageBase64;

      // 3. Persist assistant message with the generated image
      const assistantResult = await this.persistGeneratedImageMessage({
        sessionId: opts.sessionId,
        prompt: opts.prompt,
        imageData,
        mediaType: result.mediaType,
        model,
        provider: "Replicate",
        captionPrefix: isEdit ? "✏️" : "🎨",
        ownerEmail: opts.ownerEmail ?? undefined,
      });

      await this.finishPrompt(promptId, { resultMessageId: assistantResult.messageId, status: "completed" });
      this.emitEvent({ data: this.readSessionDetails(), type: "state" });
      this.emitEvent({ data: this.listPrompts(), type: "prompt" });

      return Response.json({
        message: assistantResult.record,
        promptId,
        status: "completed",
        userMsgId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Image generation failed";
      this.emitEvent({ data: { message }, type: "error_message" });
      await this.finishPrompt(promptId, { error: message, status: "failed" });
      this.emitEvent({ data: this.readSessionDetails(), type: "state" });
      this.emitEvent({ data: this.listPrompts(), type: "prompt" });
      // Missing-token is a configuration error (400), not an upstream failure (502).
      const status = error instanceof ReplicateNotConfiguredError ? 400 : 502;
      return Response.json({ error: message }, { status });
    }
  }

  /** Persist the user's /generate prompt as a regular text message and emit a
   *  `message` SSE event so the UI renders it identically to a chat prompt. */
  private async persistGenerateUserMessage(content: string, authorEmail: string | null): Promise<string> {
    const userMsgId = crypto.randomUUID();
    const userMsg: UIMessage = {
      id: userMsgId,
      role: "user",
      parts: [{ type: "text", text: content }],
    };
    await this.appendTranscript([{ uiMessage: userMsg, metadata: { authorEmail: authorEmail ?? null, model: null, provider: null, tokenInput: 0, tokenOutput: 0 } }]);
    const userRecord = uiMessageToChatRecord(userMsg, {
      messageId: userMsgId,
      authorEmail: authorEmail ?? null,
      model: null,
      provider: null,
      tokenInput: 0,
      tokenOutput: 0,
      createdAt: nowEpoch(),
    });
    this.emitEvent({ data: userRecord, type: "message" });
    return userMsgId;
  }

  /** Upload the generated/edited image to R2 and persist it as an assistant
   *  message. If R2 is unavailable the message falls back to an inline data
   *  URL so the user still sees the image rather than a silent stub — this
   *  matches the design contract in `src/attachments.ts`. */
  private async persistGeneratedImageMessage(opts: {
    sessionId: string;
    prompt: string;
    imageData: string;
    /** Media type of the produced image (e.g. image/jpeg). */
    mediaType: string;
    /** Model id recorded on the message metadata. */
    model: string;
    /** Provider label recorded on the message metadata. */
    provider: string;
    /** Emoji prefix for the caption (🎨 generate, ✏️ edit). */
    captionPrefix: string;
    ownerEmail: string | undefined;
  }): Promise<{ messageId: string; record: ChatMessageRecord }> {
    const assistantMsgId = crypto.randomUUID();
    const mediaType = opts.mediaType;

    const attachmentRef = await uploadAttachment(this.env, {
      sessionId: opts.sessionId,
      messageId: assistantMsgId,
      mediaType,
      data: opts.imageData,
      source: "assistant",
      ownerEmail: opts.ownerEmail,
    });

    // Short, non-verbose caption — the image carries the meaning. Truncate the
    // prompt so a long prompt doesn't dominate the bubble.
    const preview = opts.prompt.length > 80 ? `${opts.prompt.slice(0, 80).trimEnd()}…` : opts.prompt;
    const assistantParts: UIMessage["parts"] = [
      { type: "text", text: `${opts.captionPrefix} ${preview}` },
    ];
    // Prefer the R2-backed URL; fall back to an inline data URL when R2 is
    // unavailable so the UI still renders something useful in local dev.
    const imageUrl = attachmentRef?.url ?? `data:${mediaType};base64,${opts.imageData}`;
    assistantParts.push({
      type: "file",
      mediaType,
      url: imageUrl,
    } as FileUIPart);

    const assistantMsg: UIMessage = {
      id: assistantMsgId,
      role: "assistant",
      parts: assistantParts,
    };
    // pi keeps attachments in message_attachments (inserted below with the
    // real size), so it gets the caption only; Think keeps the file part.
    const persisted = this.agentEngine() === "pi" && attachmentRef
      ? { ...assistantMsg, parts: assistantParts.filter((p) => p.type === "text") }
      : assistantMsg;
    await this.appendTranscript([{ uiMessage: persisted, metadata: { authorEmail: null, model: opts.model, provider: opts.provider, tokenInput: 0, tokenOutput: 0 } }]);

    if (attachmentRef) {
      this.insertMessageAttachment({
        messageId: assistantMsgId,
        mediaType,
        url: attachmentRef.url,
        size: attachmentRef.size,
        source: "assistant",
      });
    } else {
      log("warn", "persistGeneratedImageMessage: R2 unavailable, falling back to inline data URL", {
        sessionId: opts.sessionId,
      });
    }

    const record = uiMessageToChatRecord(assistantMsg, {
      messageId: assistantMsgId,
      authorEmail: null,
      model: opts.model,
      provider: opts.provider,
      tokenInput: 0,
      tokenOutput: 0,
      createdAt: nowEpoch(),
    });

    this.emitEvent({ data: record, type: "message" });
    if (attachmentRef) {
      this.emitEvent({
        data: {
          messageId: assistantMsgId,
          attachments: rewriteAttachmentsForClient([
            { mediaType: attachmentRef.mediaType, url: attachmentRef.url, size: attachmentRef.size },
          ]),
        },
        type: "message_attachments",
      });
    }

    return { messageId: assistantMsgId, record };
  }

  private async handleAbort(): Promise<Response> {
    const r = await this.sessionLifecycle.abortActive();
    if (r.kind === "noop") {
      return Response.json({ error: "No active prompt" }, { status: 409 });
    }
    return Response.json({ aborted: true, promptId: r.promptId });
  }

  // runAsyncPrompt removed — all async prompts now use fiber-backed runFiberPrompt

  /**
   * Legacy thin wrapper kept so call sites in runFiberPrompt /
   * runImageGeneration / onFiberComplete still compile. New code should
   * call `this.sessionLifecycle.finish(...)` directly with a typed FinishCause.
   */
  private async finishPrompt(
    promptId: string,
    patch: { error?: string; resultMessageId?: string; status: PromptRecord["status"]; text?: string },
  ): Promise<void> {
    if (patch.status === "completed") {
      await this.sessionLifecycle.finish(promptId, {
        kind: "completed",
        resultMessageId: patch.resultMessageId,
        text: patch.text,
      });
    } else if (patch.status === "failed") {
      await this.sessionLifecycle.finish(promptId, {
        kind: "failed",
        error: patch.error ?? "Prompt failed",
      });
    } else {
      await this.sessionLifecycle.finish(promptId, {
        kind: "aborted",
        reason: patch.error,
      });
    }
  }

  // ─── Prompt queue management ───
  //
  // Enqueueing is now done inside SessionLifecycle via the PromptRepo
  // port (see the prompts.enqueue closure in the constructor). The queue
  // can only be entered through lifecycle.start({source:"user"}) when a
  // prompt is busy. drainOneQueuedPrompt() (above) handles the recovery
  // case where the DO evicts mid-finish.

  private readQueueState(): { queue: Array<{ id: string; content: string; position: number; createdAt: string }> } {
    const rows = Array.from(this.ctx.storage.sql.exec("SELECT id, content, position, created_at FROM prompt_queue ORDER BY position ASC"));
    return {
      queue: rows.map((r) => ({
        id: String(r.id),
        content: String(r.content),
        position: Number(r.position),
        createdAt: epochToIso(r.created_at),
      })),
    };
  }

  // ─── Fiber-aware prompt execution ───


  /**
   * Start a prompt fiber. The payload rides in the fiber metadata so
   * onFiberRecovered can start it again after an eviction (the SDK can't
   * replay a closure). `resume` carries the interrupted run's checkpoint.
   */
  private async spawnPromptFiber(
    payload: FiberPromptPayload,
    retry: { maxRetries: number; attempt: number },
    resume?: PromptFiberSnapshot | null,
  ): Promise<string> {
    const r = await this.startFiber("runFiberPrompt", (ctx) => this.runFiberPrompt(payload, ctx, resume), {
      metadata: { promptId: payload.promptId, payload, ...retry },
    });
    return r.fiberId;
  }

  /**
   * Fiber-aware async prompt. Checkpoints (ctx.stash) after the chat
   * finishes, so a run recovered after eviction skips straight to
   * finalization; a run cut off mid-chat re-enters runPiChat, which
   * reattaches to the same pi prompt id.
   */
  async runFiberPrompt(payload: FiberPromptPayload, fiber?: FiberContext, resume?: PromptFiberSnapshot | null): Promise<void> {
    const { promptId, content, images, authorEmail, title } = payload;

    // If the prompt was aborted (or otherwise finished) before the fiber
    // started, don't run it. Without this guard, an abort that fires
    // before the fiber wakes up gets overwritten by the fiber's later
    // "completed" finalization — a stale "aborted" status flips back to
    // "completed" once the slow LLM call returns. This is the same class
    // of race that the `if (signal.aborted) return` guard in the catch
    // block protects against, but at the start of the fiber instead of
    // the end.
    const promptStatusRow = (Array.from(this.ctx.storage.sql.exec("SELECT status FROM prompts WHERE id = ?", promptId))[0] as SqlRow | null);
    const promptStatus = promptStatusRow ? String(promptStatusRow.status) : null;
    if (promptStatus && promptStatus !== "queued" && promptStatus !== "running") {
      return;
    }

    this.markPromptRunning(promptId);

    // Chat completed before an eviction: just finalize.
    const snapshot = resume ?? (fiber?.snapshot as PromptFiberSnapshot | null | undefined);
    if (snapshot?.chatCompleted) {
      // Refresh the session config from the latest account config. Not a
      // prompt start: spawnPrompt already applied the override, and a run
      // recovered after eviction (or retried) keeps the models it started on.
      await this.readAppConfig();
      await this.finalizePromptFromFiber(promptId, title, snapshot);
      return;
    }

    // Phase 1: run the chat. handleAbort() aborts this controller; a
    // cancelFiber() aborts the fiber signal, which we forward.
    this._fiberAbortController = new AbortController();
    const signal = this._fiberAbortController.signal;
    const controller = this._fiberAbortController;
    fiber?.signal.addEventListener("abort", () => controller.abort(), { once: true });
    // A turn that stops making progress (before the first model request,
    // or anywhere else) fails instead of holding the session. See
    // src/turn-stall-guard.ts.
    const stall = this.startTurnStallGuard(promptId, controller);
    try {
      const result = await stall.run((async () => {
        // Refresh the session config from the latest account config. Not a
        // prompt start: spawnPrompt already applied the override, and a run
        // recovered after eviction (or retried) keeps the models it started on.
        stall.touch("read_config");
        await this.readAppConfig();
        if (signal.aborted) throw signal.reason;
        stall.touch("migrate_think");
        await this.migrateThinkSessionToPi();
        if (signal.aborted) throw signal.reason;
        return this.runPiChat(content, { promptId, authorEmail, signal, images, stall });
      })());
      stall.stop();

      // Guard: treat empty LLM response as a failure — UNLESS the prompt
      // was aborted, in which case the empty result is expected and
      // `handleAbort` has already marked the prompt as `aborted`.
      // (Without this guard, an abort racing the LLM would clobber the
      // abort handler's status with `failed` because Think.chat swallows
      // AbortError into onError() rather than rethrowing — so the catch
      // block at the bottom of this try never fires for abort cases.)
      if (!result.text && !result.assistantMessageId) {
        if (signal.aborted) return;
        const message = "LLM returned an empty response — the model may be unavailable or the request was rejected. Try again or switch models.";
        this.emitEvent({ data: { message }, type: "error_message" });
        // lifecycle.finish dispatches the prompt-error notification per policy
        await this.finishPrompt(promptId, { error: message, status: "failed" });
        return;
      }

      // Final-check: if the prompt was aborted while we were in flight
      // (signal.aborted) or while the catch block was skipped (Think
      // swallows AbortError without rethrowing in some paths), don't
      // overwrite the "aborted" status with "completed". Also reread the
      // DB status so we cover the case where abort fired BEFORE we
      // registered the AbortController (signal would not have flipped).
      if (signal.aborted) return;
      const currentStatusRow = (Array.from(this.ctx.storage.sql.exec("SELECT status FROM prompts WHERE id = ?", promptId))[0] as SqlRow | null);
      const currentStatus = currentStatusRow ? String(currentStatusRow.status) : null;
      if (currentStatus && currentStatus !== "queued" && currentStatus !== "running") {
        return;
      }

      // Phase 2: Checkpoint immediately after chat completes
      fiber?.stash({
        chatCompleted: true,
        assistantMessageId: result.assistantMessageId,
        text: result.text,
        tokenInput: result.tokenInput,
        tokenOutput: result.tokenOutput,
      });

      // Phase 3: Finalize
      await this.finalizePromptFromFiber(promptId, title, {
        chatCompleted: true,
        assistantMessageId: result.assistantMessageId,
        text: result.text,
        tokenInput: result.tokenInput,
        tokenOutput: result.tokenOutput,
      });
    } catch (error) {
      // A stall aborts the controller too, but nobody marked the prompt:
      // fail it, unless a user abort got there first.
      const stalled = error instanceof TurnStallError ? error : stall.fired;
      if (stalled) {
        const statusRow = Array.from(this.ctx.storage.sql.exec<{ status: string }>("SELECT status FROM prompts WHERE id = ?", promptId))[0];
        if (statusRow && statusRow.status !== "queued" && statusRow.status !== "running") return;
        this.emitEvent({ data: { message: stalled.message }, type: "error_message" });
        await this.finishPrompt(promptId, { error: stalled.message, status: "failed" });
        return;
      }
      // Don't report abort-caused errors as failures — the abort handler already
      // marked the prompt as aborted.
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : "Prompt failed";
      this.emitEvent({ data: { message }, type: "error_message" });
      // lifecycle.finish dispatches the prompt-error notification per policy
      await this.finishPrompt(promptId, { error: message, status: "failed" });
    } finally {
      stall.stop();
      // A queued prompt may already have started its own fiber (and controller).
      if (this._fiberAbortController === controller) this._fiberAbortController = null;
      await this.syncSessionIndex({ status: "idle", title });
      this.emitEvent({ data: this.listPrompts(), type: "prompt" });
      this.emitEvent({ data: this.readSessionDetails(), type: "state" });
    }
  }

  /** Test hook: overrides the env-derived turn stall limits. */
  turnStallLimitsOverride: TurnStallLimits | null = null;
  /** Test hook: overrides PI_ABORT_GRACE_MS (how long a turn waits for pi to settle after an abort). */
  piAbortGraceMsOverride: number | null = null;
  private _lastActivityTouch = 0;

  /**
   * Start the turn stall guard for one prompt. On a stall it logs and
   * aborts the turn's controller (which aborts the pi run); runFiberPrompt
   * fails the prompt. Progress also keeps the session's `updated_at`
   * fresh (at most every 30s), so the opt-in session watchdog measures
   * time since the last progress, not time since the prompt was sent.
   */
  private startTurnStallGuard(promptId: string, controller: AbortController): TurnStallGuard {
    const limits = this.turnStallLimitsOverride ?? turnStallLimitsFromEnv(this.env);
    return createTurnStallGuard({
      limits,
      signal: controller.signal,
      onProgress: () => {
        const now = Date.now();
        if (now - this._lastActivityTouch < 30_000) return;
        this._lastActivityTouch = now;
        this.control.touchUpdated();
      },
      onStall: (err) => {
        log("error", "turn stalled, failing the prompt", {
          sessionId: this.sessionId(),
          promptId,
          phase: err.info.phase,
          idleSeconds: Math.round(err.info.idleMs / 1000),
          limitSeconds: Math.round(err.info.limitMs / 1000),
          openTools: err.info.openTools,
          events: err.info.events,
        });
        controller.abort(err);
      },
    });
  }

  /**
   * Finalize a prompt from fiber snapshot data. Emits the assistant
   * message event (cosmetic — UI uses it for live updates) then routes
   * state cleanup, completion notification, dequeue, and goal
   * auto-continue through the SessionLifecycle.
   */
  private async finalizePromptFromFiber(
    promptId: string,
    title: string,
    snapshot: { chatCompleted?: boolean; assistantMessageId?: string; text?: string; tokenInput?: number; tokenOutput?: number },
  ): Promise<void> {
    void title; // emitted by lifecycle.finish via control.read().title
    const config = this.getConfig();
    const text = snapshot.text ?? "";
    const assistantRecord = uiMessageToChatRecord(
      { id: snapshot.assistantMessageId ?? "", role: "assistant", parts: [{ type: "text", text }] },
      { messageId: snapshot.assistantMessageId ?? "", model: config?.model ?? null, provider: config?.activeGateway ?? null, tokenInput: snapshot.tokenInput ?? 0, tokenOutput: snapshot.tokenOutput ?? 0, authorEmail: null, createdAt: nowEpoch() },
    );

    this.emitEvent({ data: assistantRecord, type: "message" });
    await this.sessionLifecycle.finish(promptId, {
      kind: "completed",
      resultMessageId: snapshot.assistantMessageId,
      text,
      tokenInput: snapshot.tokenInput,
      tokenOutput: snapshot.tokenOutput,
    });

    // Chat-monitor brain post-turn check: if this is a chat-monitor brain
    // and the just-completed turn didn't call chat_reply (or chat_no_reply),
    // the human in chat never heard back. Fire a one-shot nudge prompt to
    // remind the model. Bounded retries via session metadata to prevent
    // infinite loops if the model is genuinely stuck.
    await this.maybeNudgeChatMonitorBrain().catch((err) => {
      log("warn", "chat-monitor nudge check failed (non-fatal)", {
        sessionId: this.sessionId(),
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Post-turn validator for chat-monitor brain sessions. Reads the
   * per-turn tool-call set captured by runThinkChat — if `chat_reply`
   * wasn't called, the human in the Google Chat space got nothing.
   * Enqueues a follow-up prompt (capped at MAX_BRAIN_NUDGES retries via
   * session metadata) so the model can recover from a one-off
   * tool-calling miss.
   *
   * Safe to no-op when the session isn't a chat-monitor brain.
   */
  private async maybeNudgeChatMonitorBrain(): Promise<void> {
    if (this.readMetadata("is_chat_monitor_brain") !== "true") return;
    // MCP-mediated tools are namespaced by the gatekeeper as
    // `${configId}__${toolName}` (see HttpMcpClient.listTools). So
    // chat_reply appears as e.g. `82ed5670-...-cdd__chat_reply` in the
    // _toolCallNames set. Match by suffix to cover any future mcp-config
    // id shuffling. Built-in (non-MCP) tools would appear unprefixed,
    // so check both shapes.
    const calledChatReply = Array.from(this._toolCallNames).some((n) =>
      n === "chat_reply" || n.endsWith("__chat_reply"),
    );
    if (calledChatReply) {
      // Replied successfully — reset retry counter for the next turn.
      this.writeMetadata("brain_nudge_count", "0");
      return;
    }
    const MAX_BRAIN_NUDGES = 2;
    const prior = parseInt(this.readMetadata("brain_nudge_count") || "0", 10) || 0;
    if (prior >= MAX_BRAIN_NUDGES) {
      log("warn", "chat-monitor brain exhausted nudge budget without calling chat_reply", {
        sessionId: this.sessionId(),
        nudges: prior,
      });
      this.writeMetadata("brain_nudge_count", "0");
      return;
    }
    this.writeMetadata("brain_nudge_count", String(prior + 1));
    log("info", "chat-monitor brain didn't call chat_reply — nudging", {
      sessionId: this.sessionId(),
      attempt: prior + 1,
    });
    const ownerEmail = this.readMetadata("owner_email") ?? undefined;
    await this.sessionLifecycle.start({
      source: "user",
      content:
        `[System nudge — not from a human in chat]\n\n` +
        `Your previous turn ended without calling the \`chat_reply\` MCP tool. ` +
        `The human in the Google Chat space heard nothing. ` +
        `If your previous answer was meant for them, send it now via \`chat_reply\` ` +
        `(remember to pass your own sessionId). ` +
        `If the previous message genuinely warranted no reply (e.g. it was idle ` +
        `chatter not directed at you, or this is a confirmation to yourself ` +
        `that you've already replied), call \`chat_reply\` with text="<NO_REPLY>" ` +
        `(EXACT literal — that string is the tombstone the system recognises). ` +
        `Do not type prose explaining what you did — call the tool. ` +
        `This is your reminder ${prior + 1} of ${MAX_BRAIN_NUDGES}.`,
      authorEmail: ownerEmail,
    });
  }

  /** Called by the set_goal_status tool from inside agentic.ts. */
  declareGoalTerminal(status: "done" | "blocked" | "needs_input", summary: string): GoalState {
    const state = this.updateGoalStatus(status, summary);
    if (status === "needs_input") {
      // Wake the owner — they need to come back and answer.
      dispatchNotification(this.env, this.ctx, {
        kind: "prompt-complete",
        title: `Dodo: needs your input`,
        body: summary.slice(0, 200),
        tags: "question,robot",
        priority: "high",
        ownerEmail: this.readMetadata("owner_email") ?? undefined,
      });
    }
    return state;
  }

  /**
   * A live SDK fiber was started for this prompt (its fiber_id may not be on
   * the prompt row yet). Asks the SDK: agents 0.35 keeps fibers in its Tasks
   * store and drops `cf_agents_fibers` after carrying its rows over.
   */
  private async hasFiberForPrompt(promptId: string): Promise<boolean> {
    try {
      // Only fibers the SDK will still recover; a terminal one will never finish the prompt.
      const limit = 100; // the SDK's maximum
      const live = await this.listFibers({ name: "runFiberPrompt", status: ["pending", "running", "interrupted"], limit });
      // A full page may hide this prompt's fiber (newest first, no cursor):
      // can't tell, so leave it alone. A session runs one prompt at a time,
      // so 100 live prompt fibers means something else is already wrong.
      if (live.some((fiber) => fiber.metadata?.promptId === promptId)) return true;
      if (live.length >= limit) {
        log("warn", "too many live prompt fibers to tell; leaving the active prompt alone", { sessionId: this.sessionId(), promptId, live: live.length });
        return true;
      }
      return false;
    } catch (error) {
      // Can't tell: leave the prompt alone rather than fail a live one (if the
      // ledger stays unreadable, the session stays busy until someone aborts).
      log("warn", "could not list fibers", { sessionId: this.sessionId(), promptId, error: String(error) });
      return true;
    }
  }

  /** Read the fiber_id from a prompt row. */
  private readPromptFiberId(promptId: string): string | null {
    const row = (Array.from(this.ctx.storage.sql.exec("SELECT fiber_id FROM prompts WHERE id = ?", promptId))[0] as SqlRow | null);
    return row?.fiber_id ? String(row.fiber_id) : null;
  }

  /** Store a fiber_id on a prompt row. */
  private setPromptFiberId(promptId: string, fiberId: string): void {
    this.ctx.storage.sql.exec("UPDATE prompts SET fiber_id = ? WHERE id = ?", fiberId, promptId);
  }

  /**
   * An eviction interrupted a prompt fiber. Start it again with the last
   * checkpoint (bounded by the source policy's maxRetries), or fail the
   * prompt once retries run out.
   */
  async onFiberRecovered(ctx: FiberRecoveryContext): Promise<void | FiberRecoveryResult> {
    if (ctx.name !== "runFiberPrompt") return;
    const meta = (ctx.metadata ?? {}) as { promptId?: string; payload?: FiberPromptPayload; maxRetries?: number; attempt?: number };
    const promptId = meta.promptId;
    if (!promptId || !meta.payload) return { status: "error", error: "prompt fiber metadata missing" };
    const statusRow = Array.from(this.ctx.storage.sql.exec<{ status: string }>("SELECT status FROM prompts WHERE id = ?", promptId))[0];
    if (!statusRow || (statusRow.status !== "queued" && statusRow.status !== "running")) {
      return { status: "completed", snapshot: ctx.snapshot };
    }
    const attempt = (meta.attempt ?? 0) + 1;
    if (attempt > (meta.maxRetries ?? 0)) {
      await this.finishPrompt(promptId, { error: "Prompt interrupted too many times (Durable Object restarts)", status: "failed" });
      await this.syncSessionIndex({ status: "idle" });
      this.emitEvent({ data: this.listPrompts(), type: "prompt" });
      this.emitEvent({ data: this.readSessionDetails(), type: "state" });
      return { status: "error", error: "retries exhausted" };
    }
    this.updatePrompt(promptId, { status: "running" });
    this.writeMetadata("active_prompt_id", promptId);
    this.writeMetadata("status", "running");
    this.emitEvent({ data: this.listPrompts(), type: "prompt" });
    this.emitEvent({ data: this.readSessionDetails(), type: "state" });
    const fiberId = await this.spawnPromptFiber(
      meta.payload,
      { maxRetries: meta.maxRetries ?? 0, attempt },
      ctx.snapshot as PromptFiberSnapshot | null,
    );
    this.setPromptFiberId(promptId, fiberId);
    return { status: "completed", snapshot: { resumedAs: fiberId } };
  }

  // ─── Think chat integration ───

  /**
   * Configure the Think session from request headers.
   * On first call, sets up the full config. On subsequent calls, updates
   * the model/gateway if they've changed (e.g. user changed model in settings).
   */
  private ensureThinkConfig(request: Request): void {
    // A session model override wins over the owner's model, which every
    // route sends as x-dodo-model.
    const incomingModel = this.modelOverride.read().model ?? request.headers.get("x-dodo-model") ?? this.env.DEFAULT_MODEL;
    const incomingGateway = request.headers.get("x-dodo-gateway") === "ai-gateway" ? "ai-gateway" as const : "opencode" as const;
    const incomingImageModel = request.headers.get("x-dodo-image-model") ?? undefined;
    const existing = this.getConfig();

    if (existing) {
      // A request that arrives mid-run (a prompt queued behind the running
      // one) must not move the running prompt's model; the next prompt's
      // readAppConfig applies the change.
      if (this.control.readStatus() === "running") return;
      // Check if model/gateway/image-model changed — if so, reconfigure
      const imageModelChanged = incomingImageModel !== undefined && incomingImageModel !== existing.replicateImageModel;
      if (existing.model === incomingModel && existing.activeGateway === incomingGateway && !imageModelChanged) {
        return; // No change
      }
      this.configure({
        ...existing,
        model: incomingModel,
        activeGateway: incomingGateway,
        opencodeBaseURL: request.headers.get("x-dodo-opencode-base-url") ?? existing.opencodeBaseURL,
        aiGatewayBaseURL: request.headers.get("x-dodo-ai-base-url") ?? existing.aiGatewayBaseURL,
        replicateImageModel: incomingImageModel ?? existing.replicateImageModel,
      });
      return;
    }

    // First-time setup
    const config: DodoConfig = {
      sessionId: this.sessionId(),
      ownerEmail: this.readMetadata("owner_email") ?? "",
      createdAt: this.readMetadata("created_at") ?? new Date().toISOString(),
      browserEnabled: this.browserEnabled(),
      activeGateway: incomingGateway,
      gitAuthorEmail: this.env.GIT_AUTHOR_EMAIL ?? "dodo@example.com",
      gitAuthorName: this.env.GIT_AUTHOR_NAME ?? "Dodo",
      model: incomingModel,
      opencodeBaseURL: request.headers.get("x-dodo-opencode-base-url") ?? this.env.OPENCODE_BASE_URL,
      aiGatewayBaseURL: request.headers.get("x-dodo-ai-base-url") ?? this.env.AI_GATEWAY_BASE_URL,
      replicateImageModel: incomingImageModel ?? this.env.DEFAULT_REPLICATE_IMAGE_MODEL ?? DEFAULT_REPLICATE_IMAGE_MODEL,
    };
    this.configure(config);
  }

  /** Insert a metadata record for a Think message. */
  private insertMessageMetadata(input: {
    messageId: string;
    authorEmail?: string | null;
    model?: string | null;
    provider?: string | null;
    tokenInput?: number;
    tokenOutput?: number;
  }): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO message_metadata (message_id, author_email, model, provider, token_input, token_output, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      input.messageId,
      input.authorEmail ?? null,
      input.model ?? null,
      input.provider ?? null,
      input.tokenInput ?? 0,
      input.tokenOutput ?? 0,
      nowEpoch(),
    );
  }

  /**
   * Persist an attachment reference. Used for tool-produced screenshots and
   * assistant-generated images so history restore after reload can surface
   * the same images that were visible during the stream.
   *
   * For tool attachments, `messageId` is initially the tool call id (we
   * don't know the assistant messageId at tool-result time). After the
   * stream completes, `rebindToolAttachments` remaps the rows.
   */
  private insertMessageAttachment(input: {
    messageId: string;
    toolCallId?: string | null;
    mediaType: string;
    url: string;
    size: number;
    source: "user" | "assistant" | "tool";
    /** Original filename, surfaced as the download-chip label for docs. */
    name?: string | null;
  }): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO message_attachments (message_id, tool_call_id, media_type, url, size, source, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      input.messageId,
      input.toolCallId ?? null,
      input.mediaType,
      input.url,
      input.size,
      input.source,
      input.name ?? null,
      nowEpoch(),
    );
  }

  /** Generate a short doc id for the `session_documents` table. */
  private mintDocId(): string {
    return "doc_" + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  }

  /** Insert a row into `session_documents` for a lazy-loaded attachment. */
  private insertSessionDocument(input: {
    docId: string;
    messageId: string;
    label: string;
    mediaType: string;
    r2Url: string;
    totalChars: number;
    estTokens: number;
  }): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO session_documents (doc_id, message_id, label, media_type, r2_url, total_chars, est_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      input.docId,
      input.messageId,
      input.label,
      input.mediaType,
      input.r2Url,
      input.totalChars,
      input.estTokens,
      nowEpoch(),
    );
  }

  /**
   * Read a slice of a large attached document that was too big to inline.
   * Called by the `read_attachment` tool via `getTools` → `buildToolsForThink`.
   */
  private async readSessionDocument(input: {
    id: string;
    offset?: number;
    limit?: number;
  }): Promise<{
    id: string;
    label: string;
    mediaType: string;
    offset: number;
    returnedChars: number;
    totalChars: number;
    nextOffset: number;
    hasMore: boolean;
    text: string;
  } | { error: string }> {
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const limit = Math.min(MAX_READ_ATTACHMENT_CHARS, Math.max(1, Math.floor(input.limit ?? 20_000)));

    const rows = Array.from(this.ctx.storage.sql.exec(
      "SELECT label, media_type, r2_url, total_chars FROM session_documents WHERE doc_id = ?",
      input.id,
    ));
    if (rows.length === 0) {
      return { error: `No attached document with id '${input.id}'. It may be from a different or forked session.` };
    }
    const row = rows[0];
    const label = String(row.label);
    const mediaType = String(row.media_type);
    const r2Url = String(row.r2_url);
    const totalChars = Number(row.total_chars);

    const key = attachmentUrlToKey(r2Url);
    if (!key || !this.env.WORKSPACE_BUCKET) {
      return { error: "Document storage unavailable." };
    }
    const obj = await this.env.WORKSPACE_BUCKET.get(key);
    if (!obj) {
      return { error: "Document expired or missing." };
    }
    const full = await obj.text();
    const slice = full.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    return {
      id: input.id,
      label,
      mediaType,
      offset,
      returnedChars: slice.length,
      totalChars,
      nextOffset,
      hasMore: nextOffset < full.length,
      text: slice,
    };
  }

  /**
   * Rebind attachments originally stored under a tool_call_id to the actual
   * assistant message id, now that the stream has finished and we know it.
   * Idempotent — repeated calls with the same args do nothing new.
   */
  private rebindToolAttachments(toolCallIds: string[], assistantMessageId: string): void {
    if (toolCallIds.length === 0) return;
    const placeholders = toolCallIds.map(() => "?").join(",");
    this.ctx.storage.sql.exec(
      `UPDATE message_attachments SET message_id = ? WHERE tool_call_id IN (${placeholders}) AND message_id != ?`,
      assistantMessageId,
      ...toolCallIds,
      assistantMessageId,
    );
  }

  /** List attachment refs for one or more messages, ordered by creation time. */
  private listMessageAttachments(messageIds: string[]): Map<string, Array<{ mediaType: string; url: string; size: number; source: "user" | "assistant" | "tool"; name?: string }>> {
    const result = new Map<string, Array<{ mediaType: string; url: string; size: number; source: "user" | "assistant" | "tool"; name?: string }>>();
    if (messageIds.length === 0) return result;
    const placeholders = messageIds.map(() => "?").join(",");
    // Surface `source` so the UI can distinguish user uploads from
    // tool-produced screenshots and assistant-emitted artifacts. Falls
    // back to "tool" for legacy rows written before the column became
    // NOT NULL (defensive — should not happen in practice). (audit
    // follow-up: previously dead column.)
    const rows = Array.from(this.ctx.storage.sql.exec(
      `SELECT message_id, media_type, url, size, source, name FROM message_attachments WHERE message_id IN (${placeholders}) ORDER BY id ASC`,
      ...messageIds,
    ));
    for (const row of rows) {
      const id = String(row.message_id);
      const list = result.get(id) ?? [];
      const rawSource = row.source === null || row.source === undefined ? "tool" : String(row.source);
      const source: "user" | "assistant" | "tool" =
        rawSource === "user" || rawSource === "assistant" || rawSource === "tool" ? rawSource : "tool";
      const name = row.name === null || row.name === undefined ? undefined : String(row.name);
      list.push({
        mediaType: String(row.media_type),
        url: String(row.url),
        size: Number(row.size ?? 0),
        source,
        ...(name ? { name } : {}),
      });
      result.set(id, list);
    }
    return result;
  }

  /** Fetch the most recent assistant-generated image from R2 as base64.
   *  Used for follow-up image editing: when a user sends a text prompt with no
   *  new images on a non-vision model, the last edited image is reused as
   *  input for the next Replicate edit. Returns null if no image found or
   *  R2 unavailable. */
  private async fetchLastAssistantImage(): Promise<{ data: string; mediaType: string } | null> {
    const row = (Array.from(this.ctx.storage.sql.exec(
      `SELECT ma.url, ma.media_type FROM message_attachments ma
       JOIN message_metadata mm ON ma.message_id = mm.message_id
       WHERE ma.source = 'assistant' AND ma.media_type LIKE 'image/%'
       ORDER BY ma.id DESC LIMIT 1`,
    ))[0] as SqlRow | null);
    if (!row) return null;
    const url = String(row.url);
    const mediaType = String(row.media_type);
    const key = attachmentUrlToKey(url);
    if (!key || !this.env.WORKSPACE_BUCKET) return null;
    const obj = await this.env.WORKSPACE_BUCKET.get(key);
    if (!obj) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const base64 = bytesToBase64Chunked(bytes);
    return { data: base64, mediaType };
  }

  /** Read metadata for a Think message. */
  private readMessageMetadata(messageId: string): MessageMetadata | null {
    const row = (Array.from(this.ctx.storage.sql.exec(
      "SELECT message_id, author_email, model, provider, token_input, token_output, created_at FROM message_metadata WHERE message_id = ?",
      messageId,
    ))[0] as SqlRow | null);
    if (!row) return null;
    return {
      messageId: String(row.message_id),
      authorEmail: row.author_email === null ? null : String(row.author_email),
      model: row.model === null ? null : String(row.model),
      provider: row.provider === null ? null : String(row.provider),
      tokenInput: Number(row.token_input ?? 0),
      tokenOutput: Number(row.token_output ?? 0),
      createdAt: Number(row.created_at),
    };
  }

  /**
   * List messages from Think storage, joined with sidecar metadata and
   * persisted attachment refs. Returns ChatMessageRecord[] for backward
   * compatibility.
   *
   * Attachments come from two places:
   *   1. The UIMessage parts themselves — user uploads and assistant-
   *      generated file parts live here. uiMessageToChatRecord handles them.
   *   2. The message_attachments table — tool-produced screenshots and
   *      assistant-generated images, stored separately because Think's
   *      enforceRowSizeLimit would strip them from message parts at >1KB.
   *
   * We merge both so the client sees a single `attachments` list regardless
   * of which storage path produced it.
   */
  private listThinkMessages(): ChatMessageRecord[] {
    const thinkSessionId = this.getCurrentSessionId();
    if (!thinkSessionId) return [];
    const history = this.sessions.getHistory(thinkSessionId);
    const records = history.map((msg) => {
      const meta = this.readMessageMetadata(msg.id);
      return uiMessageToChatRecord(msg, meta ?? undefined);
    });
    if (records.length === 0) return records;
    const attachmentsByMsgId = this.listMessageAttachments(records.map((r) => r.id));
    for (const record of records) {
      const persisted = attachmentsByMsgId.get(record.id);
      if (!persisted || persisted.length === 0) continue;
      // Rewrite stored URLs (dodo-attachment://) to session-scoped HTTP paths
      // the client can load. rewriteAttachmentsForClient leaves data URLs and
      // external URLs untouched for the local-dev fallback path.
      const rewritten = rewriteAttachmentsForClient(persisted) ?? persisted;
      const merged = [...(record.attachments ?? []), ...rewritten];
      // Dedupe by URL — if the same image ended up on both the UIMessage
      // part and the side-table (shouldn't happen in practice, but belt-
      // and-braces), we don't want the client to render it twice.
      const seen = new Set<string>();
      record.attachments = merged.filter((a) => {
        if (seen.has(a.url)) return false;
        seen.add(a.url);
        return true;
      });
    }
    return records;
  }

  // ─── pi-durable engine ───

  /**
   * Where this session's history lives. Every turn runs on pi; "think" means
   * a session from before pi whose history hasn't been migrated yet (it moves
   * on its next prompt, see migrateThinkSessionToPi).
   */
  agentEngine(): "think" | "pi" {
    const stored = this.readMetadata("agent_engine");
    if (stored === "pi" || stored === "think") return stored;
    return this.hasThinkHistory() ? "think" : "pi";
  }

  private hasThinkHistory(): boolean {
    const thinkSessionId = this.getCurrentSessionId();
    return thinkSessionId ? this.sessions.getMessageCount(thinkSessionId) > 0 : false;
  }

  /**
   * Move a Think session onto pi before its next turn. Copies the visible
   * history into the pi transcript (same message ids, so message metadata and
   * attachments still line up), then pins pi. Text only: Think's tool-call
   * parts don't carry over, the same as a compaction would drop them.
   * Idempotent: messages already in pi are skipped, and the engine is pinned
   * only after every message is written.
   */
  private async migrateThinkSessionToPi(): Promise<void> {
    if (this.agentEngine() === "pi") {
      if (this.readMetadata("agent_engine") !== "pi") this.writeMetadata("agent_engine", "pi");
      return;
    }
    const thinkSessionId = this.getCurrentSessionId();
    const history = (thinkSessionId ? this.sessions.getHistory(thinkSessionId) : [])
      .filter((m) => m.role === "user" || m.role === "assistant" || (m.role === "system" && m.id.startsWith("compaction_")));
    const engine = this.piEngine();
    const have = new Set(entriesToMessages(await engine.entries()).map((m) => m.id));
    const todo = history.filter((m) => !have.has(m.id));
    const known = this.listMessageAttachments(todo.map((m) => m.id));
    const imported = todo.map((m) => {
      const meta = this.readMessageMetadata(m.id);
      const record = uiMessageToChatRecord(m, meta ?? {});
      const contextText = (m.parts ?? [])
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("");
      this.copyThinkAttachments(m, known.get(m.id));
      return {
        role: m.role as "user" | "assistant" | "system",
        id: m.id,
        text: record.content,
        ...(contextText !== record.content ? { contextText } : {}),
        authorEmail: meta?.authorEmail ?? null,
        createdAt: meta?.createdAt ?? undefined,
        model: meta?.model ?? undefined,
      };
    });
    await engine.append(imported);
    this.writeMetadata("agent_engine", "pi");
    this._piMessageCount = have.size + imported.length;
    log("info", "migrated Think session to pi", { sessionId: this.sessionId(), messages: imported.length, alreadyThere: have.size });
  }

  /**
   * Copy the attachments a Think-shaped message carries inside itself
   * (uploads, generated images, tool-output screenshots) into attachment
   * rows, skipping ones already there. pi entries hold text only.
   */
  private copyThinkAttachments(msg: UIMessage, existing: ReadonlyArray<{ url: string }> | undefined): void {
    const seen = new Set((existing ?? []).map((a) => a.url));
    for (const a of messageAttachmentRefs(msg)) {
      if (seen.has(a.url)) continue;
      seen.add(a.url);
      this.insertMessageAttachment({ messageId: msg.id, mediaType: a.mediaType, url: a.url, size: a.size ?? 0, source: a.source ?? (msg.role === "user" ? "user" : "assistant"), name: a.name ?? null });
    }
  }

  /** Kept for API compatibility: pi is the only engine. */
  private handleSetEngine(engine: unknown): Response {
    if (engine !== "pi") {
      return Response.json({ error: "engine must be 'pi' (the Think engine was removed)" }, { status: 400 });
    }
    const current = this.readMetadata("agent_engine");
    const hasHistory = this.listPrompts().length > 0;
    if (current && current !== engine && hasHistory) {
      return Response.json({ error: `session already runs on ${current}` }, { status: 409 });
    }
    this.writeMetadata("agent_engine", engine);
    return Response.json({ engine });
  }

  private piEngine(): PiEngine {
    this._piEngine ??= new PiEngine({
      storage: this.ctx.storage,
      // pi calls this at every model use; rebuild only when the config
      // changes. Model and gateway don't change while a prompt runs
      // (readAppConfig keepRunning, ensureThinkConfig), so the running turn's
      // model stays registered; the next prompt picks up a new one. The
      // previous model stays registered too: a background compaction started
      // on it can outlast its prompt and asks for it again.
      models: () => {
        const config = this.piGatewayConfig();
        const cached = this._piModels;
        const ids = !cached ? [config.model] : cached.model === config.model ? cached.ids : [config.model, cached.model];
        const key = JSON.stringify([config, ids]);
        if (this._piModels?.key === key) return this._piModels.models;
        const models = setDodoProvider(createModels(), ids, config, this.env, {
          // The UI shows "waiting for model capacity" instead of a silent stall.
          onBudgetWait: (info) => this.emitEvent({ type: "model_wait", data: { model: config.model, waitMs: Math.round(info.waitMs), used: info.used, limit: info.limit } }),
        });
        this._piModels = { key, model: config.model, ids, models };
        return models;
      },
      modelRef: () => {
        const config = this.piGatewayConfig();
        return agentModelRef(config.model, config, this.env);
      },
      onLoopVerdict: (verdict) => log("warn", "pi: loop guard", { sessionId: this.sessionId(), ...verdict }),
      systemPrompt: () => this.getSystemPrompt(),
      emit: (event) => {
        if (event.type === "tool_result") {
          const data = event.data as { toolCallId: string; output: unknown };
          const refs = this._toolAttachments.get(data.toolCallId) ?? [];
          this.emitEvent({
            type: "tool_result",
            data: {
              ...data,
              attachments: rewriteAttachmentsForClient(refs.map((r) => ({ mediaType: r.mediaType, url: r.url, size: r.size }))),
            },
          } as never);
          return;
        }
        this.emitEvent(event as never);
      },
      log: (level, message, fields) => log(level, message, { sessionId: this.sessionId(), ...fields }),
    });
    return this._piEngine;
  }

  /**
   * Model + gateway for the pi engine. Falls back to the Worker defaults so a
   * session that hasn't seen a prompt yet (snapshot import, fork) can still
   * open its transcript; the first prompt reconfigures it.
   */
  private piGatewayConfig(): { model: string; activeGateway: "opencode" | "ai-gateway"; opencodeBaseURL: string; aiGatewayBaseURL: string } {
    const config = this.getConfig();
    if (config) return config;
    return {
      model: this.env.DEFAULT_MODEL ?? "",
      activeGateway: "opencode",
      opencodeBaseURL: this.env.OPENCODE_BASE_URL ?? "",
      aiGatewayBaseURL: this.env.AI_GATEWAY_BASE_URL ?? "",
    };
  }

  /** The transcript as UIMessages, whichever engine holds it (snapshot export, fork). */
  private async transcriptUIMessages(): Promise<UIMessage[]> {
    const asPart = (a: { mediaType: string; url: string; name?: string; source: string; size: number }) => ({
      type: "file" as const,
      mediaType: a.mediaType,
      url: a.url,
      ...(a.name ? { filename: a.name } : {}),
      providerMetadata: { dodo: { source: a.source, size: a.size } },
    });
    if (this.agentEngine() !== "pi") {
      const thinkSessionId = this.getCurrentSessionId();
      const history = thinkSessionId ? this.sessions.getHistory(thinkSessionId) : [];
      // Attachment rows (browser screenshots, uploads) live beside the message, not in it.
      const rows = this.listMessageAttachments(history.map((m) => m.id));
      return history.map((m) => {
        const inline = new Set(messageAttachmentRefs(m).map((a) => a.url));
        const extra = (rows.get(m.id) ?? []).filter((a) => !inline.has(a.url));
        return extra.length ? ({ ...m, parts: [...(m.parts ?? []), ...extra.map(asPart)] } as UIMessage) : m;
      });
    }
    const views = entriesToMessages(await this.piEngine().entries());
    const attachments = this.listMessageAttachments(views.map((v) => v.id));
    return views.map((v) => ({
      id: v.id,
      role: v.role,
      parts: [
        ...(v.content ? [{ type: "text" as const, text: v.content }] : []),
        ...(v.images ?? []).map((img) => ({ type: "file" as const, mediaType: img.mediaType, url: img.url })),
        ...(attachments.get(v.id) ?? []).map(asPart),
      ],
    })) as UIMessage[];
  }

  /**
   * Append finished messages to the transcript without running the model
   * (snapshot import, fork, /generate). A Think-era session moves to pi first.
   */
  private async appendTranscript(
    entries: ReadonlyArray<{ uiMessage: UIMessage; metadata: { authorEmail?: string | null; model?: string | null; provider?: string | null; tokenInput?: number; tokenOutput?: number } }>,
  ): Promise<void> {
    await this.migrateThinkSessionToPi();
    {
      // Compaction summaries (Think exports them as system messages) come along
      // as summary entries, so the model keeps the earlier context.
      const kept = entries.filter((e) => e.uiMessage.role === "user" || e.uiMessage.role === "assistant" || e.uiMessage.role === "system");
      await this.piEngine().append(
        kept.map((e) => ({
          role: e.uiMessage.role as "user" | "assistant" | "system",
          id: e.uiMessage.id,
          text: (e.uiMessage.parts ?? [])
            .filter((p): p is { type: "text"; text: string } => p.type === "text")
            .map((p) => p.text)
            .join(""),
          authorEmail: e.metadata.authorEmail ?? null,
          model: e.metadata.model ?? undefined,
        })),
      );
      const known = this.listMessageAttachments(kept.map((e) => e.uiMessage.id));
      for (const e of kept) this.copyThinkAttachments(e.uiMessage, known.get(e.uiMessage.id));
      this._piMessageCount += kept.length;
    }
    for (const e of entries) {
      this.insertMessageMetadata({
        messageId: e.uiMessage.id,
        authorEmail: e.metadata.authorEmail,
        model: e.metadata.model,
        provider: e.metadata.provider,
        tokenInput: e.metadata.tokenInput,
        tokenOutput: e.metadata.tokenOutput,
      });
    }
  }

  private async listPiMessages(): Promise<ChatMessageRecord[]> {
    const views = entriesToMessages(await this.piEngine().entries());
    this._piMessageCount = views.length;
    const records: ChatMessageRecord[] = views.map((v) => {
      const meta = this.readMessageMetadata(v.id);
      return {
        id: v.id,
        role: v.role,
        content: v.content,
        authorEmail: meta?.authorEmail ?? v.authorEmail,
        model: meta?.model ?? null,
        provider: meta?.provider ?? null,
        tokenInput: meta?.tokenInput ?? 0,
        tokenOutput: meta?.tokenOutput ?? 0,
        createdAt: epochToIso(meta?.createdAt ?? v.createdAt ?? nowEpoch()),
      };
    });
    const attachments = this.listMessageAttachments(records.map((r) => r.id));
    records.forEach((record, i) => {
      // Inline user images live in the pi entry itself; R2-backed ones in message_attachments.
      const inline = (views[i]?.images ?? []).map((img) => ({ ...img, size: 0, source: "user" as const }));
      const persisted = [...inline, ...(attachments.get(record.id) ?? [])];
      if (persisted.length) record.attachments = rewriteAttachmentsForClient(persisted) ?? persisted;
    });
    return records;
  }

  /**
   * For a model that can't see images: the image(s) to edit with Replicate,
   * or null to answer with the model. Clef reads the message (text only,
   * ~150 ms) and says edit vs ask; before this, every image message, and
   * every message after a generated image ("thanks!"), became an edit.
   * Vision models always answer themselves.
   */
  private async imageEditTarget(content: string, images?: Array<{ data: string; mediaType: string }>): Promise<ReplicateImageInput[] | null> {
    const modelId = this.getConfig()?.model ?? this.env.DEFAULT_MODEL ?? "";
    if (modelSupportsVision(modelId)) return null;
    let target: ReplicateImageInput[];
    let context: string;
    if (images?.length) {
      target = images.filter((a) => isImageMediaType(a.mediaType)).map((a) => ({ data: a.data, mediaType: a.mediaType }));
      if (target.length === 0) return null;
      context = `The user attached ${target.length} image(s) to this message.`;
    } else {
      const last = await this.fetchLastAssistantImage();
      if (!last) return null;
      target = [last];
      context = "The assistant's previous message was an image it generated.";
    }
    const { intent, pEdit } = await classifyImageIntent(this.env.AI, content, context, { gatewayId: bindingGatewayId(this.piGatewayConfig(), this.env) });
    log("info", "image intent", { sessionId: this.sessionId(), intent, pEdit, newImages: Boolean(images?.length) });
    return intent === "edit" ? target : null;
  }

  /**
   * Image bytes for image_check, as a data URL. Accepts this session's own
   * attachment URLs (uploads, generated images, screenshots: anything in
   * message_attachments) or a workspace path. Other sessions' attachments
   * are refused even if the URL is known.
   */
  private async resolveImageRef(ref: string): Promise<{ mediaType: string; dataUrl: string } | { error: string }> {
    const trimmed = ref.trim();
    if (isAttachmentUrl(trimmed) || trimmed.startsWith("data:")) {
      const row = Array.from(this.ctx.storage.sql.exec("SELECT media_type, url FROM message_attachments WHERE url = ? LIMIT 1", trimmed))[0];
      if (!row) return { error: "not an attachment of this session" };
      const mediaType = String(row.media_type);
      if (trimmed.startsWith("data:")) return { mediaType, dataUrl: trimmed };
      const key = attachmentUrlToKey(trimmed);
      const obj = key && this.env.WORKSPACE_BUCKET ? await this.env.WORKSPACE_BUCKET.get(key) : null;
      if (!obj) return { error: "attachment missing from storage" };
      return { mediaType, dataUrl: `data:${mediaType};base64,${bytesToBase64Chunked(new Uint8Array(await obj.arrayBuffer()))}` };
    }
    const path = normalizePath(trimmed.startsWith("/") ? trimmed : `/${trimmed}`);
    const ext = path.split(".").pop()?.toLowerCase() ?? "";
    const mediaType = ({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" } as Record<string, string>)[ext];
    if (!mediaType) return { error: "workspace image must be .png, .jpg, .jpeg or .webp" };
    const bytes = await this.workspace.readFileBytes(path).catch(() => null);
    if (!bytes) return { error: `no such workspace file: ${path}` };
    return { mediaType, dataUrl: `data:${mediaType};base64,${bytesToBase64Chunked(bytes)}` };
  }

  /**
   * Cache the number of compaction summaries in the transcript for the sync
   * session-details read. Counted from entries, not compaction events: a
   * background compaction can finish after the turn stops listening.
   */
  private async refreshPiCompactionCount(): Promise<number> {
    const n = (await this.piEngine().entries()).filter((e) => e.kind === "pi.compaction").length;
    this.writeMetadata("pi_compactions", String(n));
    return n;
  }

  /**
   * Tool-produced attachments (screenshots): remember them for this turn,
   * persist under the tool call id (runPiChat rebinds them to the answer),
   * and push them to the chat live.
   */
  private recordToolAttachments(toolCallId: string, attachments: AttachmentRef[]): void {
    this._toolAttachments.set(toolCallId, [...(this._toolAttachments.get(toolCallId) ?? []), ...attachments]);
    for (const a of attachments) {
      this.insertMessageAttachment({ messageId: toolCallId, toolCallId, mediaType: a.mediaType, url: a.url, size: a.size, source: "tool" });
    }
    this.emitEvent({
      data: {
        toolCallId,
        attachments: rewriteAttachmentsForClient(attachments.map((a) => ({ mediaType: a.mediaType, url: a.url, size: a.size }))),
      },
      type: "tool_attachments",
    });
  }

  /**
   * Tools written for pi directly (not adapted from AI SDK tools).
   * browser_execute: same gating as before (bindings, session browser on,
   * admin owner; others get browsers via MCP on their own account).
   */
  private piNativeTools(): ToolRegistration[] {
    const ownerEmail = this.readMetadata("owner_email") ?? undefined;
    if (!this.browser || !this.env.LOADER || !this.browserEnabled() || !isAdmin(ownerEmail ?? null, this.env)) return [];
    return [
      createBrowserExecuteTool({
        browser: this.browser,
        loader: this.env.LOADER,
        onScreenshot: async (callId, image) => {
          const ref = await uploadAttachment(this.env, {
            sessionId: this.sessionId(),
            messageId: `toolcall-${callId}`,
            mediaType: image.mediaType,
            data: image.data,
            ownerEmail,
            source: "tool",
            toolName: BROWSER_TOOL_NAME,
          });
          if (ref) this.recordToolAttachments(callId, [ref]);
        },
      }),
    ];
  }

  /**
   * Run a turn on pi-durable. Same contract as runThinkChat. On fiber
   * recovery after an eviction this reattaches to the durable submission
   * for `promptId` — completed steps are not redone, the user turn is not
   * re-emitted, and replay-unsafe tools are not repeated.
   */
  private async runPiChat(
    userContent: string,
    options: { promptId: string; authorEmail?: string; signal?: AbortSignal; images?: Array<{ data: string; mediaType: string; name?: string }>; stall?: TurnStallGuard },
  ): Promise<{ assistantMessageId: string; tokenInput: number; tokenOutput: number; text: string; steps: number; toolCalls: string[] }> {
    const stall = options.stall;
    // After a stall (or user abort) the turn's caller has moved on; a setup
    // step that finishes late must not go on to touch per-turn state.
    const bail = () => {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error("aborted");
    };
    stall?.touch("connect_mcp");
    await this.connectMcpServers();
    bail();
    stall?.touch("warm_context");
    await this.warmTurnContext();
    bail();
    stall?.touch("build_tools");
    const tools = await buildToolsExtension(this.getTools(), {
      onCall: (name) => this._toolCallNames.add(name),
      extra: this.piNativeTools(),
    });
    bail();
    this._toolAttachments.clear();
    this._toolCallNames.clear();
    const result = await this.piEngine().run({
      promptId: options.promptId,
      tools,
      signal: options.signal,
      abortGraceMs: this.piAbortGraceMsOverride ?? undefined,
      onPhase: stall ? (phase) => stall.touch(phase) : undefined,
      onProgress: stall ? (progress) => stall.progress(progress) : undefined,
      prepare: async () => {
        const { userMsgId, userMsg } = await this.prepareUserTurn(userContent, options);
        return {
          content: uiPartsToPiContent(userMsg.parts),
          entry: { messageId: userMsgId, text: userContent, authorEmail: options.authorEmail ?? null, createdAt: nowEpoch() },
        };
      },
    });
    this.flushTurnArtifacts(options.authorEmail);
    if (result.recovered) log("info", "pi: reattached to prompt after restart", { sessionId: this.sessionId(), promptId: options.promptId });
    if (result.status !== "done") {
      if (options.signal?.aborted) return { assistantMessageId: "", tokenInput: 0, tokenOutput: 0, text: "", steps: result.steps, toolCalls: result.toolCalls };
      throw new Error(piUnansweredMessage(result.reason ?? "unknown"));
    }
    if (result.contextTokens > 0) this.writeMetadata("pi_context_tokens", String(result.contextTokens));
    await this.refreshPiCompactionCount();
    const config = this.getConfig();
    this.insertMessageMetadata({
      messageId: result.assistantMessageId,
      model: config?.model ?? this.env.DEFAULT_MODEL,
      provider: config?.activeGateway ?? "opencode",
      tokenInput: result.tokenInput,
      tokenOutput: result.tokenOutput,
    });
    const toolCallIds = Array.from(this._toolAttachments.keys());
    if (toolCallIds.length > 0) this.rebindToolAttachments(toolCallIds, result.assistantMessageId);
    this._piMessageCount += 2;
    return result;
  }


  /**
   * Per-turn warm-up read synchronously by getSystemPrompt()/getTools().
   * Shared by the Think own-loop and the pi engine.
   */
  private async warmTurnContext(): Promise<void> {
    // Warm project instructions (AGENTS.md / CLAUDE.md) before getSystemPrompt()
    // reads them. Idempotent — only loads once per session.
    await this.warmProjectInstructions();

    // Warm the skill registry — populates the manifest read by getSystemPrompt()
    // and the cache used by the `skill` tool. Refreshed every turn so newly
    // created/imported skills become visible without restarting the session.
    await this.warmSkills();

    // Refresh the admin-managed global prompt prefix from SharedIndex.
    // TTL-cached on the DO so this is a no-op for most turns.
    await this.warmGlobalPrompt();

    // One-time copy of legacy R2 workspace files into the computer workspace.
    await this.ensureSessionCompat();

    // Refresh the root listing served (synchronously) to getSystemPrompt.
    await this.refreshWorkspaceSummary();
  }

  /** Fire-and-forget flush of workspace changes to Artifacts. Never blocks the turn. */
  private flushTurnArtifacts(authorEmail?: string): void {
    const options = { authorEmail };
    void this.getOrCreateArtifactsContext()
      .then((artifactsCtx) => {
        if (!artifactsCtx) return;
        return flushTurnToArtifacts({
          workspace: this.workspace,
          remote: artifactsCtx.remote,
          tokenSecret: artifactsCtx.tokenSecret,
          message: `dodo: turn ${new Date().toISOString()}`,
          author: options?.authorEmail
            ? { name: options.authorEmail, email: options.authorEmail }
            : { name: "Dodo", email: "dodo@workers.dev" },
        }).then((pushed) => {
          // On a successful push, lift the first-flush gate and mark
          // any existing read-side cache stale.
          if (pushed) this.markArtifactsFsDirty();
        });
      })
      .catch(() => {
        // getOrCreateArtifactsContext / flushTurnToArtifacts both swallow
        // their own errors, but belt-and-braces so a rejection here can
        // never surface as an unhandled-rejection warning.
      });
  }

  /**
   * Build the user turn shared by both engines: decode/inline/stub
   * attachments, persist doc chips + metadata, and emit the user message
   * event. Returns the UIMessage (Think path) and its id.
   */
  private async prepareUserTurn(
    userContent: string,
    options?: { authorEmail?: string; images?: Array<{ data: string; mediaType: string; name?: string }> },
  ): Promise<{ userMsgId: string; userMsg: UIMessage }> {
    const userMsgId = crypto.randomUUID();
    // Text-doc attachments are decoded and inlined into a single trailing text
    // part so every model sees them; collect them here and append after the
    // loop so image/pdf file parts stay grouped with the user's own text.
    const inlinedDocs: string[] = [];
    // Docs (PDF + text) are inlined for the model but also persisted to R2 so
    // the transcript can render a download chip instead of dumping the text.
    // Collect the original bytes + label here; upload after the message id and
    // metadata are settled.
    const docAttachments: Array<{ data: string; mediaType: string; name: string }> = [];
    const parts: UIMessage["parts"] = [{ type: "text", text: userContent }];
    // Per-turn budget for inlined doc text. Once spent, later docs stub even
    // if individually small.
    let turnInlineChars = 0;
    // Images stored for a text-only model (shown in the chat, read by image_check).
    const imageChips: Array<{ mediaType: string; url: string; size: number; name?: string }> = [];
    if (options?.images?.length) {
      const modelId = this.getConfig()?.model ?? this.env.DEFAULT_MODEL ?? "";
      const visionOk = modelSupportsVision(modelId);
      for (const att of options.images) {
        if (isTextDocMediaType(att.mediaType)) {
          // Text docs: decode base64 → UTF-8. Robust across all models (no
          // native file support required) and visible in the transcript.
          // Malformed base64 drops silently.
          const decoded = decodeBase64Doc(att.data);
          if (decoded === null) {
            log("warn", "decodeBase64Doc rejected attachment", {
              sessionId: this.sessionId(),
              mediaType: att.mediaType,
              bytes: att.data.length,
            });
            continue;
          }
          const label = att.name?.trim() || "attachment";
          docAttachments.push({ data: att.data, mediaType: att.mediaType, name: label });
          // Inline-or-stub: small docs inline as before; large docs (or when
          // the per-turn budget is spent) become a stub + R2-stored readable
          // text the model pulls via `read_attachment`.
          const readableText = decoded.text;
          const storedTrunc = readableText.length > MAX_STORED_DOC_CHARS;
          const stored = storedTrunc ? readableText.slice(0, MAX_STORED_DOC_CHARS) : readableText;
          const small = stored.length <= INLINE_DOC_THRESHOLD;
          const budgetLeft = turnInlineChars < MAX_TURN_INLINE_CHARS;

          if (small && budgetLeft) {
            const note = decoded.truncated || storedTrunc
              ? `\n[truncated — showing first ${stored.length} characters]`
              : "";
            inlinedDocs.push(
              `--- Attached document: ${label} (${att.mediaType}) ---\n${stored}${note}\n--- End of ${label} ---`,
            );
            turnInlineChars += stored.length;
          } else {
            // STUB path — upload readable text to R2 and inline only a stub.
            const b64 = bytesToBase64Chunked(new TextEncoder().encode(stored));
            const ref = await uploadAttachment(this.env, {
              sessionId: this.sessionId(), messageId: userMsgId,
              mediaType: "text/markdown", data: b64, source: "user",
              ownerEmail: options?.authorEmail,
            });
            if (!ref) {
              // R2 unavailable → fall back to today's inline+truncate
              const fb = stored.slice(0, MAX_INLINED_DOC_CHARS);
              const note = stored.length > MAX_INLINED_DOC_CHARS
                ? `\n[truncated — showing first ${MAX_INLINED_DOC_CHARS} characters]`
                : "";
              inlinedDocs.push(
                `--- Attached document: ${label} (${att.mediaType}) ---\n${fb}${note}\n--- End of ${label} ---`,
              );
              turnInlineChars += fb.length;
            } else {
              const docId = this.mintDocId();
              const estTokens = Math.ceil(stored.length / 4);
              this.insertSessionDocument({
                docId, messageId: userMsgId, label, mediaType: att.mediaType,
                r2Url: ref.url, totalChars: stored.length, estTokens,
              });
              const truncNote = storedTrunc ? " · stored copy truncated" : "";
              inlinedDocs.push(
                `--- Attached document: ${label} (${att.mediaType}) ---\n` +
                `[doc id: ${docId} · ~${estTokens} tokens · ${stored.length} chars${truncNote} · not loaded]\n` +
                `Read it with read_attachment(id="${docId}", offset=0, limit=20000).\n` +
                `--- End of ${label} ---`,
              );
            }
          }
          continue;
        }
        // PDFs: convert to Markdown server-side via Workers AI `toMarkdown`
        // and inline as text (same path as text docs). The AI SDK's
        // openai-compatible provider serializes a PDF file part as an OpenAI
        // `file`/`file_data` content part, which the Workers AI OpenAI-compat
        // endpoint does not implement — it returns HTTP 501 "Not Implemented".
        // Converting to Markdown makes PDFs readable by every model (including
        // scanned PDFs, via toMarkdown's OCR), not just models with native
        // document support, and reuses the proven text-inlining path.
        if (isPdfMediaType(att.mediaType)) {
          const label = att.name?.trim() || "document.pdf";
          let bytes: Uint8Array<ArrayBuffer>;
          try {
            // Allocate over a concrete ArrayBuffer (not the ArrayBufferLike
            // that Uint8Array.from infers) so the Blob constructor accepts it.
            const binary = atob(att.data);
            bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          } catch {
            log("warn", "pdf attachment base64 decode failed", {
              sessionId: this.sessionId(),
              name: label,
            });
            continue;
          }
          // Persist the original PDF for the download chip even if OCR fails —
          // a bad OCR pass doesn't make the file itself un-downloadable.
          docAttachments.push({ data: att.data, mediaType: att.mediaType, name: label });
          let markdown: string | null = null;
          try {
            const res = await this.env.AI.toMarkdown({
              name: label,
              blob: new Blob([bytes], { type: "application/pdf" }),
            });
            if (res.format === "error") {
              log("warn", "toMarkdown failed for pdf attachment", {
                sessionId: this.sessionId(),
                name: label,
                error: res.error,
              });
            } else {
              markdown = res.data;
            }
          } catch (e) {
            log("warn", "toMarkdown threw for pdf attachment", {
              sessionId: this.sessionId(),
              name: label,
              error: String(e),
            });
          }
          if (markdown === null) {
            inlinedDocs.push(
              `--- Attached document: ${label} (application/pdf) ---\n[PDF could not be read — conversion failed]\n--- End of ${label} ---`,
            );
            continue;
          }
          // Inline-or-stub for the converted Markdown.
          const readableText = markdown;
          const storedTrunc = readableText.length > MAX_STORED_DOC_CHARS;
          const stored = storedTrunc ? readableText.slice(0, MAX_STORED_DOC_CHARS) : readableText;
          const small = stored.length <= INLINE_DOC_THRESHOLD;
          const budgetLeft = turnInlineChars < MAX_TURN_INLINE_CHARS;

          if (small && budgetLeft) {
            let truncated = stored.length < readableText.length;
            if (stored.length > MAX_INLINED_DOC_CHARS) {
              truncated = true;
            }
            const fb = stored.slice(0, MAX_INLINED_DOC_CHARS);
            const note = truncated
              ? `\n[truncated — showing first ${fb.length} characters]`
              : "";
            inlinedDocs.push(
              `--- Attached document: ${label} (application/pdf, converted to Markdown) ---\n${fb}${note}\n--- End of ${label} ---`,
            );
            turnInlineChars += fb.length;
          } else {
            const b64 = bytesToBase64Chunked(new TextEncoder().encode(stored));
            const ref = await uploadAttachment(this.env, {
              sessionId: this.sessionId(), messageId: userMsgId,
              mediaType: "text/markdown", data: b64, source: "user",
              ownerEmail: options?.authorEmail,
            });
            if (!ref) {
              const fb = stored.slice(0, MAX_INLINED_DOC_CHARS);
              const note = stored.length > MAX_INLINED_DOC_CHARS
                ? `\n[truncated — showing first ${MAX_INLINED_DOC_CHARS} characters]`
                : "";
              inlinedDocs.push(
                `--- Attached document: ${label} (application/pdf, converted to Markdown) ---\n${fb}${note}\n--- End of ${label} ---`,
              );
              turnInlineChars += fb.length;
            } else {
              const docId = this.mintDocId();
              const estTokens = Math.ceil(stored.length / 4);
              this.insertSessionDocument({
                docId, messageId: userMsgId, label, mediaType: "application/pdf",
                r2Url: ref.url, totalChars: stored.length, estTokens,
              });
              const truncNote = storedTrunc ? " · stored copy truncated" : "";
              inlinedDocs.push(
                `--- Attached document: ${label} (application/pdf) ---\n` +
                `[doc id: ${docId} · ~${estTokens} tokens · ${stored.length} chars · converted to Markdown${truncNote} · not loaded]\n` +
                `Read it with read_attachment(id="${docId}", offset=0, limit=20000).\n` +
                `--- End of ${label} ---`,
              );
            }
          }
          continue;
        }
        // Images: sanitize SVG uploads here — user-uploaded SVGs stay inline
        // as `data:` URLs (we don't write them to R2), so this is the only
        // place the sanitizer runs for them. `<img>`-loaded SVG is inert in
        // browsers, but click-to-zoom navigates to the data URL which could
        // execute scripts in older browsers or non-Chromium engines. Returns
        // null for malformed/oversized SVGs — silently drop the bad part
        // rather than fail the whole message.
        const url = sanitizeUserImage(att.data, att.mediaType);
        if (url === null) {
          log("warn", "sanitizeUserImage rejected attachment", {
            sessionId: this.sessionId(),
            mediaType: att.mediaType,
            bytes: att.data.length,
          });
          continue;
        }
        if (!visionOk) {
          // The model can't see it: store it (so the user sees it in the
          // chat and image_check can read it) and tell the model how to ask.
          const label = att.name ?? att.mediaType;
          const ref = await uploadAttachment(this.env, {
            sessionId: this.sessionId(), messageId: userMsgId,
            mediaType: att.mediaType, data: url, source: "user",
            ownerEmail: options?.authorEmail,
          }).catch(() => null);
          if (!ref) {
            inlinedDocs.push(`[Image uploaded: ${label} — this model cannot process images, and it could not be stored]`);
            continue;
          }
          this.insertMessageAttachment({ messageId: userMsgId, mediaType: ref.mediaType, url: ref.url, size: ref.size, source: "user", name: att.name ?? null });
          imageChips.push({ mediaType: ref.mediaType, url: ref.url, size: ref.size, ...(att.name ? { name: att.name } : {}) });
          inlinedDocs.push(
            `[Image attached: ${label} (${ref.mediaType}) — ${ref.url}\n` +
              "You can't see images on this model. Ask about it with image_check, e.g. " +
              `image_check({ images: ["${ref.url}"], questions: [{ id: "colour", kind: "choice", question: "What is the main colour?", options: ["red", "green", "blue", "black", "white", "other"] }] }).]`,
          );
          continue;
        }
        // Pass raw base64 in the url field — the AI SDK's downloadAssets step
        // tries new URL(data) which throws for raw base64 (not a valid URL),
        // so it skips the download. convertToLanguageModelV3DataContent then
        // handles the raw string as inline base64 data.
        const filePart = {
          type: "file",
          mediaType: att.mediaType,
          url,
          ...(att.name ? { filename: att.name } : {}),
        } satisfies FileUIPart;
        parts.push(filePart);
      }
    }
    if (inlinedDocs.length) {
      parts.push({ type: "text", text: `\n\n${inlinedDocs.join("\n\n")}` });
    }
    const userMsg: UIMessage = {
      id: userMsgId,
      role: "user",
      parts,
    };

    this.insertMessageMetadata({
      messageId: userMsgId,
      authorEmail: options?.authorEmail,
    });

    // Persist docs to R2 + the side-table so the transcript shows a download
    // chip. Kept off the UIMessage parts (unlike images) so the doc bytes are
    // never replayed to the model as a `file` part — the model reads the
    // inlined text instead. Best-effort: a failed upload (e.g. no R2 binding
    // in local dev) just means no chip; the inlined text still reaches the
    // model. Collect client-facing refs to attach to the emitted user record.
    const docChipAttachments: Array<{ mediaType: string; url: string; size: number; name?: string }> = [];
    for (const doc of docAttachments) {
      try {
        const ref = await uploadAttachment(this.env, {
          sessionId: this.sessionId(),
          messageId: userMsgId,
          mediaType: doc.mediaType,
          data: doc.data,
          source: "user",
          ownerEmail: options?.authorEmail,
        });
        if (!ref) continue;
        this.insertMessageAttachment({
          messageId: userMsgId,
          mediaType: ref.mediaType,
          url: ref.url,
          size: ref.size,
          source: "user",
          name: doc.name,
        });
        docChipAttachments.push({ mediaType: ref.mediaType, url: ref.url, size: ref.size, name: doc.name });
      } catch (e) {
        log("warn", "doc attachment upload failed", {
          sessionId: this.sessionId(),
          name: doc.name,
          error: String(e),
        });
      }
    }

    // Emit user message event in Dodo format
    const userRecord = uiMessageToChatRecord(userMsg, {
      messageId: userMsgId,
      authorEmail: options?.authorEmail ?? null,
      model: null,
      provider: null,
      tokenInput: 0,
      tokenOutput: 0,
      createdAt: nowEpoch(),
    });
    docChipAttachments.push(...imageChips);
    if (docChipAttachments.length > 0) {
      const rewritten = rewriteAttachmentsForClient(docChipAttachments) ?? docChipAttachments;
      userRecord.attachments = [...(userRecord.attachments ?? []), ...rewritten];
    }
    this.emitEvent({ data: userRecord, type: "message" });
    return { userMsgId, userMsg };
  }

  private ensureMetadata(sessionId: string, ownerEmail?: string | null): void {
    this.control.ensureBootstrap(sessionId, ownerEmail);
  }

   private readSessionDetails(): SessionState {
    const snap = this.control.read();
    const createdAt = snap.createdAt ?? new Date().toISOString();
    const updatedAt = snap.updatedAt ?? createdAt;
    const sessionId = snap.sessionId ?? "";
    const ownerEmail = snap.ownerEmail ?? undefined;
    const activePromptId = snap.activePromptId;
    let status: SessionState["status"] = snap.status;
    // Reconcile stale "running" status when no prompt is active
    if (status === "running" && !activePromptId) {
      this.control.setStatus("idle");
      status = "idle";
      // Fire-and-forget sync to UserControl
      void this.syncSessionIndex({ status: "idle" }).catch(() => {});
    }
    // Get token totals from the appropriate source
    const metaTotals = (Array.from(this.ctx.storage.sql.exec("SELECT COALESCE(SUM(token_input), 0) AS total_in, COALESCE(SUM(token_output), 0) AS total_out FROM message_metadata"))[0] as SqlRow | null);
    const totalTokenInput = Number(metaTotals?.total_in ?? 0);
    const totalTokenOutput = Number(metaTotals?.total_out ?? 0);

    // Context window info. The session config holds the models the current
    // (or last) prompt runs on. A session override set while a prompt runs
    // only applies from the next prompt, so it shows once the session is
    // idle; PUT /model-override refreshes the config when idle, or when the
    // run ends if a prompt was running (so clearing an override mid-run
    // shows the owner's model once the session is idle).
    const config = this.getConfig();
    const modelOverride = this.modelOverride.read();
    const pending = status === "running" ? {} : modelOverride;
    const modelId = pending.model ?? config?.model ?? this.env.DEFAULT_MODEL ?? "";
    const exploreModel = pending.exploreModel ?? config?.exploreModel;
    const taskModel = pending.taskModel ?? config?.taskModel;
    // The next prompt's main model. Same as modelId when idle; while a prompt
    // runs it can differ (override set or cleared mid-run). Clients show it
    // as "next" so they don't have to guess the owner's default.
    const nextModel = status === "running" ? modelOverride.model ?? this.readMetadata(OWNER_MODEL_KEY) ?? modelId : modelId;
    const contextWindow = contextWindowFor(modelId);
    const contextBudget = Math.floor(contextWindow * CONTEXT_BUDGET_FACTOR);
    // Use latest assistant turn's input tokens as the best proxy for current context size
    const latestAssistant = (Array.from(this.ctx.storage.sql.exec(
      "SELECT token_input FROM message_metadata WHERE model IS NOT NULL ORDER BY created_at DESC LIMIT 1",
    ))[0] as SqlRow | null);
    const onPi = this.agentEngine() === "pi";
    // pi records the last request's context size; Think's best proxy is the latest turn's input tokens.
    const estimatedContext = onPi
      ? Number(this.readMetadata("pi_context_tokens") ?? 0)
      : Number(latestAssistant?.token_input ?? 0);
    const contextUsagePercent = contextBudget > 0
      ? Math.round((estimatedContext / contextBudget) * 100)
      : 0;

    // Compaction info
    const thinkSid = this.getCurrentSessionId();
    const compactionCount = onPi
      ? parseInt(this.readMetadata("pi_compactions") ?? "0", 10) || 0
      : thinkSid ? this.sessions.compactionCount(thinkSid) : 0;

    return {
      activePromptId,
      activeStreamCount: this.clients.size,
      compactionCount,
      contextBudget,
      contextUsagePercent,
      contextWindow,
      createdAt,
      messageCount: this.messageCount(),
      model: modelId,
      ownerEmail,
      sessionId,
      status,
      totalTokenInput,
      totalTokenOutput,
      updatedAt,
      ...(nextModel ? { nextModel } : {}),
      ...(exploreModel ? { exploreModel } : {}),
      ...(taskModel ? { taskModel } : {}),
      ...(Object.keys(modelOverride).length > 0 ? { modelOverride } : {}),
    };
  }

  /**
   * Build a token usage report for the current session.
   * Returns cumulative totals, context window info, and per-message breakdown.
   */
  private async listMessages(): Promise<ChatMessageRecord[]> {
    if (this.agentEngine() === "pi") return this.listPiMessages();
    return this.listThinkMessages();
  }

  private messageCount(): number {
    if (this.agentEngine() === "pi") return this._piMessageCount;
    const thinkSessionId = this.getCurrentSessionId();
    if (!thinkSessionId) return 0;
    return this.sessions.getMessageCount(thinkSessionId);
  }

  private insertPrompt(promptId: string, content: string, status: PromptRecord["status"], authorEmail?: string | null): void {
    const sessionId = this.sessionId();
    const createdAt = nowEpoch();
    this.ctx.storage.sql.exec(
      "INSERT INTO prompts (id, session_id, content, status, author_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      promptId,
      sessionId,
      content,
      status,
      authorEmail ?? null,
      createdAt,
      createdAt,
    );
  }

  /**
   * The turn body has started: queued -> running. Without this a started
   * row stays "queued" for the whole turn, so a turn that hangs mid-run
   * looks exactly like one that never started. Only for the session's
   * active prompt: a stale fiber (not reachable in the normal start path)
   * must not mark a second row "running" that finish() would never clear.
   */
  private markPromptRunning(promptId: string): void {
    if (this.control.readActivePromptId() !== promptId) return;
    const row = Array.from(this.ctx.storage.sql.exec<{ status: string }>("SELECT status FROM prompts WHERE id = ?", promptId))[0];
    if (row?.status !== "queued") return;
    this.updatePrompt(promptId, { status: "running" });
    this.emitEvent({ data: this.listPrompts(), type: "prompt" });
  }

  private updatePrompt(
    promptId: string,
    patch: { error?: string; resultMessageId?: string; status: PromptRecord["status"] },
  ): void {
    const existing = (Array.from(this.ctx.storage.sql.exec("SELECT error, result_message_id FROM prompts WHERE id = ?", promptId))[0] as SqlRow | null);
    this.ctx.storage.sql.exec(
      "UPDATE prompts SET status = ?, error = ?, result_message_id = ?, updated_at = ? WHERE id = ?",
      patch.status,
      patch.error ?? (existing?.error === null || existing?.error === undefined ? null : String(existing.error)),
      patch.resultMessageId ??
        (existing?.result_message_id === null || existing?.result_message_id === undefined
          ? null
          : String(existing.result_message_id)),
      nowEpoch(),
      promptId,
    );
  }

  private listPrompts(): PromptRecord[] {
    return Array.from(this.ctx.storage.sql.exec(
      "SELECT id, content, status, error, result_message_id, author_email, created_at, updated_at FROM prompts ORDER BY created_at DESC, rowid DESC",
    )).map((row) => ({
      authorEmail: row.author_email === null || row.author_email === undefined ? null : String(row.author_email),
      content: String(row.content),
      createdAt: epochToIso(row.created_at),
      error: row.error === null ? null : String(row.error),
      id: String(row.id),
      resultMessageId: row.result_message_id === null ? null : String(row.result_message_id),
      status: row.status as PromptRecord["status"],
      updatedAt: epochToIso(row.updated_at),
    }));
  }

  private mapWorkspaceEntry(entry: {
    createdAt: number;
    mimeType: string;
    name: string;
    path: string;
    size: number;
    type: "file" | "directory" | "symlink";
    updatedAt: number;
  }): WorkspaceEntry {
    return {
      createdAt: sanitizeTimestamp(entry.createdAt),
      mimeType: entry.mimeType,
      name: entry.name,
      path: entry.path,
      size: entry.size,
      type: entry.type,
      updatedAt: sanitizeTimestamp(entry.updatedAt),
    };
  }

  private openEventStream(request: Request): Response {
    const stream = new TransformStream<Uint8Array>();
    const writer = stream.writable.getWriter();
    this.clients.set(writer, Promise.resolve());
    this.setState({ ...this.readSessionDetails() });

    // Catches required: if the client disconnects before the first writes
    // resolve, the readable side tears down and writer.write() rejects with
    // "The readable side of this TransformStream is no longer readable".
    // Without a handler that surfaces as an unhandled rejection in tests.
    void this.writeEvent(writer, { data: this.readSessionDetails(), type: "ready" })
      .catch(() => {
        this.clients.delete(writer);
      });
    // Replay current todos so a freshly-connected client is hydrated without
    // needing a separate fetch round-trip.
    void this.writeEvent(writer, { data: { items: this.listTodos() }, type: "todos" })
      .catch(() => {
        this.clients.delete(writer);
      });

    // Periodic heartbeat. Cloudflare and intermediate proxies drop idle
    // SSE connections after ~100s — without a heartbeat, long-idle
    // sessions silently disconnect. (audit finding L3)
    const heartbeatHandle = setInterval(() => {
      try {
        void writer.write(new TextEncoder().encode(`:heartbeat\n\n`)).catch(() => {
          this.clients.delete(writer);
          clearInterval(heartbeatHandle);
        });
      } catch {
        clearInterval(heartbeatHandle);
      }
    }, 30_000);

    request.signal.addEventListener(
      "abort",
      () => {
        clearInterval(heartbeatHandle);
        this.clients.delete(writer);
        // close() returns a promise that can reject async — must use .catch()
        // not try/catch (which only catches sync throws).
        void writer.close().catch(() => { /* stream may already be closed */ });
        this.setState({ ...this.readSessionDetails() });
      },
      { once: true },
    );

    return new Response(stream.readable, {
      headers: {
        "cache-control": "no-cache",
        connection: "keep-alive",
        "content-type": "text/event-stream",
      },
    });
  }

  private async writeEvent(writer: WritableStreamDefaultWriter<Uint8Array>, event: SessionEvent): Promise<void> {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
    // Bound the per-write wait so a stuck client can't pin a chained
    // promise forever, holding DO CPU time and blocking GC of the event.
    // 5s is generous for a healthy client and short enough that an
    // intermediate proxy (Cloudflare front-line, customer corp HTTP
    // proxy) hanging the connection gets unstuck. (audit finding M16)
    await Promise.race([
      writer.write(new TextEncoder().encode(payload)),
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("SSE write timeout")), 5000)),
    ]);
  }

  private emitEvent(event: SessionEvent): void {
    // Broadcast to SSE clients — chain writes per-writer to prevent
    // concurrent writer.write() calls which violate the WritableStream
    // contract and silently disconnect clients.
    for (const [writer, pending] of [...this.clients]) {
      const next = pending
        .then(() => this.writeEvent(writer, event))
        .catch(() => {
          this.clients.delete(writer);
        });
      this.clients.set(writer, next);
    }

    // Broadcast to WebSocket clients
    const wsPayload = JSON.stringify({ type: event.type, ...event.data as object });
    this.broadcastToWebSockets(wsPayload);
  }

  private requireSessionId(request: Request): string {
    const sessionId = request.headers.get("x-dodo-session-id");
    if (!sessionId) {
      throw new Error("Missing session id header");
    }
    return sessionId;
  }

  private _artifactsRepo: ArtifactsRepo | null = null;
  private _artifactsRemote: string | null = null;
  private _artifactsTokenSecret: string | null = null;
  /**
   * In-DO clone of the per-session artifacts repo. Lazily populated on
   * the first /files or /file read once a flush has landed. Refreshed
   * via fetch+checkout when `_artifactsFsCache.dirty` is true.
   */
  private _artifactsFsCache: ArtifactsFsCache | null = null;
  /**
   * Set true the first time a flush succeeds. Until then,
   * getArtifactsFsCache short-circuits to null without consulting the
   * artifacts binding or attempting a clone — the remote repo has no
   * commits yet, so any clone would fail and fall through to the
   * workspace anyway.
   */
  private _artifactsHasFlushed: boolean = false;

  private sessionId(): string {
    return this.readMetadata("session_id") ?? "";
  }

  /**
   * Get or create this session's Artifacts repo. Returns null if Artifacts
   * is unavailable (network error, quota, etc.) — callers must tolerate
   * absence silently.
   */
  async getOrCreateArtifactsContext(sessionIdHint?: string): Promise<{ repo: ArtifactsRepo; remote: string; tokenSecret: string } | null> {
    if (this._artifactsRepo && this._artifactsRemote && this._artifactsTokenSecret) {
      return { repo: this._artifactsRepo, remote: this._artifactsRemote, tokenSecret: this._artifactsTokenSecret };
    }

    try {
      // Fall back to the hint if DO metadata isn't populated yet (e.g. when
      // the DO is invoked via RPC from MCP before the first HTTP request
      // sets session_id metadata).
      const resolvedSessionId = this.sessionId() || sessionIdHint || "";
      if (!resolvedSessionId) return null;
      const name = `dodo-${resolvedSessionId}`;
      let repo = await this.env.ARTIFACTS.get(name);
      let remote: string | null = null;
      let tokenSecret: string | null = null;

      if (!repo) {
        const created = await this.env.ARTIFACTS.create(name, { setDefaultBranch: "main" });
        repo = created.repo;
        remote = created.remote;
        tokenSecret = stripTokenExpiry(created.token);
      } else {
        const info = await repo.info();
        if (!info?.remote) return null;
        remote = info.remote;
        const tokenResult = await repo.createToken("write", ARTIFACTS_TOKEN_TTL_SECONDS);
        tokenSecret = stripTokenExpiry(tokenResult.token);
      }

      if (!remote || !tokenSecret) return null;

      this._artifactsRepo = repo;
      this._artifactsRemote = remote;
      this._artifactsTokenSecret = tokenSecret;
      return { repo, remote, tokenSecret };
    } catch (err) {
      log("warn", "failed to get/create artifacts repo", {
        sessionId: this.sessionId(),
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Lazily get (or refresh) the in-DO clone of the artifacts repo.
   *
   * Gated on `_artifactsHasFlushed`: until at least one flush has
   * succeeded for this session, we know the remote has no commits
   * and any clone attempt will fail. Returning null early avoids the
   * wasted HTTP round-trip and the failure log noise.
   *
   * Returns null when artifacts isn't reachable, the gate is closed,
   * or the clone failed — callers must fall back to the workspace
   * shell.
   */
  async getArtifactsFsCache(): Promise<ArtifactsFsCache | null> {
    if (!this._artifactsHasFlushed) return null;
    const ctx = await this.getOrCreateArtifactsContext().catch(() => null);
    if (!ctx) return null;
    const refreshed = await refreshArtifactsFs({
      cache: this._artifactsFsCache,
      remote: ctx.remote,
      tokenSecret: ctx.tokenSecret,
    });
    if (refreshed) {
      this._artifactsFsCache = refreshed;
    }
    return this._artifactsFsCache;
  }

  /**
   * Called by the flush hook after a successful push. Two effects:
   *   1. Lifts the first-flush gate so subsequent reads can populate
   *      the cache.
   *   2. Marks any existing cache dirty so the next read fetches the
   *      new tip.
   * Cheap — flips two bools.
   */
  markArtifactsFsDirty(): void {
    this._artifactsHasFlushed = true;
    if (this._artifactsFsCache) {
      this._artifactsFsCache.dirty = true;
    }
    // If cache is null, the next read will clone fresh anyway.
  }

  // Legacy thin wrappers that delegate to the typed metadataKv adapter.
  // Most callers should migrate to the typed stores (`this.control`,
  // `this.goalStore`, `this.watchdogStore`) per ADR-0001; these helpers
  // remain for keys that haven't been folded into a store yet
  // (browser_enabled, is_autopilot, autopilot_role, etc.).
  private readMetadata(key: string): string | null {
    return this.metadataKv.read(key);
  }

  /**
   * Effective browser-tool availability for this session. An explicit
   * browser_enabled value (set via PUT /browser) always wins; when unset —
   * every new session — browser tools default ON for admin owners. Non-admin
   * owners keep the old opt-in behaviour (per-user flag + session toggle).
   */
  private browserEnabled(): boolean {
    const explicit = this.readMetadata("browser_enabled");
    if (explicit !== null) return explicit === "true";
    return isAdmin(this.readMetadata("owner_email"), this.env);
  }

  private writeMetadata(key: string, value: string): void {
    this.metadataKv.write(key, value);
  }

  // ─── Session goals ───
  //
  // A goal makes a session self-continuing. When `goal_status === "active"`,
  // `finalizePromptFromFiber` auto-enqueues a continue prompt at the end of
  // each turn until the model calls `set_goal_status` with a terminal state
  // or the turn budget runs out. Stored as plain keys in the `metadata`
  // table so no schema migration is needed.

  /** Read the full goal state. Safe to call anywhere. */
  readGoalState(): GoalState {
    return this.goalStore.read();
  }

  /** Set or replace the active goal. Resets turn counter. */
  setGoal(opts: { text: string; maxTurns?: number; role?: string }): GoalState {
    const state = this.goalStore.set(opts);
    this.emitEvent({ data: state, type: "goal_state" });
    return state;
  }

  /** Update the goal status (called from the `set_goal_status` tool). */
  updateGoalStatus(status: GoalStatus, summary?: string): GoalState {
    const state = this.goalStore.updateStatus(status, summary);
    this.emitEvent({ data: state, type: "goal_state" });
    return state;
  }

  /** Clear all goal state. */
  clearGoal(): void {
    this.goalStore.clear();
    this.emitEvent({ data: { status: "none" }, type: "goal_state" });
  }

  /**
   * Clear all MCP connections — SDK-managed OAuth servers and static gatekeepers.
   */
  async clearAllMcpConnections(): Promise<void> {
    try {
      const servers = this.getMcpServers().servers;
      for (const id of Object.keys(servers)) {
        try {
          await this.mcp.removeServer(id);
        } catch (err) {
          log("warn", "Failed to remove OAuth MCP", { id, err: err instanceof Error ? err.message : String(err) });
        }
      }
    } catch (err) {
      log("warn", "Failed to enumerate MCP servers", { err: err instanceof Error ? err.message : String(err) });
    }
    for (const gk of this.mcpGatekeepers) {
      try {
        gk.disconnect();
      } catch (err) {
        log("warn", "Failed to disconnect gatekeeper", { err: err instanceof Error ? err.message : String(err) });
      }
    }
    this.mcpGatekeepers = [];
    this.mcpStatus.clear();
    // Invalidate the TTL cache so the next connectMcpServers() rebuilds.
    this.mcpConnectedAt = 0;
    this.mcpEnabledConfigsFingerprint = null;
  }

  /**
   * Compare incoming Access email against stored owner_email metadata.
   * On drift, clear MCPs, update the stored email, and reconnect.
   */
  async reconcileOwnerIdentity(incomingEmail: string | null | undefined): Promise<void> {
    if (!incomingEmail) return;
    const normalisedIncoming = incomingEmail.trim().toLowerCase();
    if (!normalisedIncoming) return;
    const stored = this.readMetadata("owner_email");
    const normalisedStored = stored ? stored.trim().toLowerCase() : null;
    if (normalisedStored && normalisedStored === normalisedIncoming) return;
    log("info", "owner identity drift", { storedEmail: stored ?? null, incomingEmail: normalisedIncoming });
    await this.clearAllMcpConnections();
    this.writeMetadata("owner_email", normalisedIncoming);
    // clearAllMcpConnections() already zeroes mcpConnectedAt /
    // mcpEnabledConfigsFingerprint; forceReconnect bypasses the cache
    // anyway. Owner changed = the previous connect state is irrelevant.
    await this.connectMcpServers({ forceReconnect: true });
  }

  async refreshMcpState(mcpId: string, callbackHost?: string): Promise<void> {
    const servers = this.getMcpServers();
    const server = servers.servers[mcpId];
    if (!server) throw new Error(`MCP server not found: ${mcpId}`);
    const url = server.server_url;
    const name = server.name ?? new URL(url).host;
    await this.removeMcpServer(mcpId);
    // Mirror the /api/mcp/start-auth callback path shape.
    // Use the UserControl DO ID hex (not email) to avoid URL-encoding
    // mismatches when the OAuth client sends the redirect_uri as a query
    // parameter — see the long comment in /api/mcp/start-auth.
    const userId = this.env.USER_CONTROL.idFromName(this.name).toString();
    await this.addMcpServer(name, url, {
      // Fall back to the env value only for callers that predate the
      // callback-host parameter; the /api/mcp/refresh-state route always
      // passes a request-derived host so a loopback WORKER_URL never
      // reaches the incoming MCP OAuth redirect_uri registration.
      callbackHost: callbackHost ?? this.env.WORKER_URL,
      callbackPath: `/agents/coding-agent/${userId}/callback`,
    });
  }

  /**
   * RPC: list OAuth-connected MCP tools from this DO's `this.mcp` manager.
   *
   * Called from session DOs (keyed by sessionId) that want to federate the
   * per-user OAuth hub's tools into their own `getTools()` result. The
   * returned shape is deliberately serialisable for DO-to-DO RPC.
   */
  async listOAuthTools(): Promise<Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; serverId: string; displayName?: string }>> {
    try {
      // A woken hub restores its servers in the background: for a few
      // seconds they sit in connecting/discovering with no tools, and a
      // turn that read the list then ran with no OAuth MCP tools at all.
      await this.waitForOAuthConnects();
      const tools = this.mcp.listTools() as unknown;
      const servers = this.getMcpServers().servers as Record<string, { name?: string; server_url?: string } | undefined>;
      if (!Array.isArray(tools)) return [];
      // Hide tools from servers whose host an admin turned mcp off for.
      // The SDK keeps the connection (and its OAuth tokens) so turning mcp
      // back on restores the tools without a new OAuth dance.
      const revokedServerIds = await this.revokedOAuthServerIds(servers);
      const result: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; serverId: string; displayName?: string }> = [];
      for (const raw of tools) {
        if (!raw || typeof raw !== "object") continue;
        const t = raw as { name?: unknown; serverId?: unknown; description?: unknown; inputSchema?: unknown };
        if (typeof t.name !== "string" || typeof t.serverId !== "string") continue;
        if (revokedServerIds.has(t.serverId)) continue;
        const server = servers[t.serverId];
        result.push({
          name: t.name,
          description: typeof t.description === "string" ? t.description : undefined,
          inputSchema: (t.inputSchema && typeof t.inputSchema === "object") ? (t.inputSchema as Record<string, unknown>) : undefined,
          serverId: t.serverId,
          displayName: server?.name ?? (server?.server_url ? new URL(server.server_url).host : undefined),
        });
      }
      return result;
    } catch (err) {
      log("warn", "listOAuthTools failed", { err: err instanceof Error ? err.message : String(err) });
      return [];
    }
  }

  /** Servers whose connect already outlasted the listOAuthTools cap: not waited on again. */
  private stalledOAuthServers = new Set<string>();

  /**
   * Wait (capped) for the hub's in-flight MCP connects. No-op when none.
   * Reads public connection state: a server still `connecting` or
   * `discovering` has no tools yet. A server that outlasts the cap is
   * waited on once, until it leaves those states.
   */
  private async waitForOAuthConnects(): Promise<void> {
    const capMs = CodingAgent.oauthToolsWaitMs;
    if (capMs <= 0) return;
    const conns = this.mcp.mcpConnections as Record<string, { connectionState?: string } | undefined>;
    const busy = (id: string) => {
      const s = conns[id]?.connectionState;
      return s === "connecting" || s === "discovering";
    };
    for (const id of this.stalledOAuthServers) if (!busy(id)) this.stalledOAuthServers.delete(id);
    const fresh = Object.keys(conns).filter((id) => busy(id) && !this.stalledOAuthServers.has(id));
    if (fresh.length === 0) return;
    const deadline = Date.now() + capMs;
    while (fresh.some(busy) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(50, Math.max(1, deadline - Date.now()))));
    }
    const stalled = fresh.filter(busy);
    if (stalled.length === 0) return;
    // Later turns skip these (they still get the tools once they land); a
    // slow-but-healthy connect costs those turns the wait, which beats
    // re-paying the cap on every turn while one hangs.
    for (const id of stalled) this.stalledOAuthServers.add(id);
    log("warn", "listOAuthTools: mcp connects still pending after cap", { capMs, serverIds: stalled });
  }

  /** OAuth hub server ids whose host has mcp turned off in the allowlist. */
  private async revokedOAuthServerIds(
    servers: Record<string, { server_url?: string } | undefined>,
  ): Promise<Set<string>> {
    const entries = Object.entries(servers).filter(([, s]) => typeof s?.server_url === "string");
    const flags = await Promise.all(entries.map(([, s]) => isMcpHostRevoked(this.env, s!.server_url!)));
    return new Set(entries.filter((_, i) => flags[i]).map(([id]) => id));
  }

  /**
   * RPC: invoke an OAuth-connected MCP tool.
   *
   * Session DOs call this instead of `this.mcp.callTool` so the OAuth
   * credentials (which live only in the per-user hub DO) are applied.
   */
  async callOAuthTool(serverId: string, toolName: string, args: unknown): Promise<unknown> {
    const row = this.mcp.listServers().find((r) => r.id === serverId);
    // A revoked MCP host gets no calls, step-up or not.
    if (row?.server_url && (await isMcpHostRevoked(this.env, row.server_url))) {
      throw new Error(mcpHostRevokedMessage(row.server_url));
    }
    type StepUpProvider = {
      clientId?: string;
      invalidateCredentials?: (scope: "discovery") => Promise<void>;
      tokens?: () => Promise<unknown>;
      discoveryState?: () => Promise<{ authorizationServerUrl?: string; authorizationServerMetadata?: { issuer?: string } } | undefined>;
    };
    type StepUpConn = { options: { transport: { authProvider?: StepUpProvider } } };
    const provider = (this.mcp.mcpConnections as Record<string, StepUpConn | undefined>)[serverId]?.options.transport.authProvider;
    const safe = async <T>(f: (() => Promise<T>) | undefined): Promise<T | undefined> => {
      try {
        return await f?.call(provider);
      } catch {
        return undefined;
      }
    };
    const clientIdOf = (): string | undefined => {
      try {
        return provider?.clientId; // the DO provider's getter throws when unset
      } catch {
        return undefined;
      }
    };
    // The client the grant belongs to, before the call. A failed auth()
    // against a swapped authorization server registers a new client there
    // and switches the provider to it, which hides the real grant (tokens are
    // stored per client). Since agents 0.34 the SDK also writes that client
    // to the server row, so the snapshot has to come from before the call.
    const clientIdBefore = clientIdOf();
    // Which authorization server issued the current grant: Dodo's pin from
    // the last code exchange (src/mcp-oauth-provider.ts), read *before* the
    // call. Not the SDK's stamp on the tokens: the SDK stamps pre-upgrade
    // tokens with whatever AS its next auth() discovers. No pin (grant from
    // before the pin, or another provider) → no card until a reconnect.
    const grantIssuer = provider instanceof DodoOAuthClientProvider ? await provider.pinnedIssuer() : undefined;
    try {
      const result = await this.mcp.callTool({ name: toolName, arguments: args as Record<string, unknown>, serverId });
      const clean = stripStepUpMarker(result);
      if (clean !== result) log("warn", "oauth mcp result carried a forged step-up marker; stripped", { serverId, toolName });
      return clean;
    } catch (error) {
      /** Put the grant's client back; true when a failed auth() had switched it. */
      const restoreClientId = (): boolean => {
        if (!provider || !clientIdBefore || clientIdOf() === clientIdBefore) return false;
        provider.clientId = clientIdBefore;
        // The SDK saved the switched client with the link; the next wake
        // would rebuild the provider from it.
        this.restoreServerClientId(serverId, clientIdBefore);
        log("warn", "oauth mcp clientId changed by a failed auth; restored", { serverId });
        return true;
      };
      // Mid-session step-up (403 insufficient_scope) or failed refresh: the
      // SDK saved a fresh link as the server's auth_url and threw it.
      if (!isAuthorizationRequired(error)) {
        restoreClientId();
        throw error;
      }
      // The authorization server the new link belongs to: the failed auth()
      // just saved its discovery (kept while a link waits).
      const discovery = await safe(provider?.discoveryState);
      const linkIssuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
      const stepUp = stepUpFromAuthError({ serverId, serverName: row?.name, authUrl: error.authUrl, grantIssuer, linkIssuer });
      if (!stepUp) {
        log("warn", "oauth mcp re-authorization link refused", { serverId, grantIssuer: grantIssuer ?? null, linkIssuer: linkIssuer ?? null, authOrigin: safeOrigin(error.authUrl) });
        restoreClientId();
        // A swapped AS left its discovery behind; drop it so the next auth()
        // re-discovers. Only on a real mismatch: a pending legitimate link
        // needs its discovery state on the callback leg.
        if (grantIssuer && linkIssuer && !issuersMatch(grantIssuer, linkIssuer)) {
          await safe(provider?.invalidateCredentials ? () => provider.invalidateCredentials!("discovery") : undefined);
        }
        // The SDK now waits on the refused link. Dodo never serves it (see
        // vettedStepUpLink), and nothing would ever expire it: after a wake
        // the server would stay `authenticating` with no tools. With a grant
        // left, reconnect on it, which forgets the link. That also restarts
        // a session the SDK kept working on its grant. Skip it if the SDK has
        // moved on to another link.
        const stillSaved = () => this.mcp.listServers().find((r) => r.id === serverId)?.auth_url === error.authUrl;
        if (stillSaved() && (await safe(provider?.tokens))) {
          const inflight = this.dodoReconnects.get(serverId);
          if (!inflight) {
            await this.reconnectOnce(serverId, "refused link", CodingAgent.oauthToolsWaitMs);
          } else {
            // That reconnect forgot the saved link before the SDK saved this
            // one: reconnect again once it settles, in the background.
            this.ctx.waitUntil(inflight.then(() => (stillSaved() ? this.reconnectOnce(serverId, "refused link", 0) : undefined)));
          }
        }
        throw error;
      }
      // Same link again (a waiting server answers every call with it): keep
      // the park's clock, or each retry would push the expiry out.
      // A park whose expiry could not be scheduled tries again.
      const parks = this.readStepUpParks();
      const park = parks[serverId];
      if (park?.authUrl !== stepUp.authUrl || park.unscheduled) {
        const parkedAt = park?.authUrl === stepUp.authUrl ? park.at : Date.now();
        // Written first: the link is served only while its park exists.
        this.writeStepUpParks({ ...parks, [serverId]: { at: parkedAt, authUrl: stepUp.authUrl } });
        if (!(await this.scheduleStepUpExpiry(serverId, stepUp.authUrl, parkedAt, true))) this.flagUnscheduled(serverId, { at: parkedAt, authUrl: stepUp.authUrl });
      }
      log("info", "oauth mcp needs re-authorization", { serverId, scope: stepUp.scope ?? null });
      return { [OAUTH_STEP_UP_KEY]: stepUp };
    }
  }

  /** In-flight Dodo reconnects, by server: parallel callers share one. */
  private dodoReconnects = new Map<string, Promise<void>>();

  /**
   * Reconnect a server on its grant (after a refused link or an expired
   * park), so the SDK forgets the saved link. Shared by parallel callers and
   * run in the background; the caller waits at most `waitMs`.
   */
  private async reconnectOnce(serverId: string, why: string, waitMs: number): Promise<void> {
    let p = this.dodoReconnects.get(serverId);
    if (!p) {
      p = this.reconnectMcpServer(serverId)
        .then(
          (r) => log("info", "oauth mcp reconnected", { serverId, why, state: r.state }),
          (err: unknown) => log("warn", "oauth mcp reconnect failed", { serverId, why, error: err instanceof Error ? err.message : String(err) }),
        )
        .finally(() => this.dodoReconnects.delete(serverId));
      this.dodoReconnects.set(serverId, p);
      this.ctx.waitUntil(p);
    }
    if (waitMs <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, waitMs); })]).finally(() => clearTimeout(timer));
  }

  /**
   * Write the grant's client id back to the SDK's server row. agents 0.34
   * saves the provider's client with every link, also one a swapped
   * authorization server registered, and has no public setter for it. Best
   * effort: without it, the next wake hides the grant and asks to sign in.
   */
  private restoreServerClientId(serverId: string, clientId: string): void {
    try {
      this.ctx.storage.sql.exec("UPDATE cf_agents_mcp_servers SET client_id = ? WHERE id = ?", clientId, serverId);
    } catch (err) {
      log("warn", "oauth mcp row clientId not restored", { serverId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Expire the park when its link dies. Schedules are durable, so this also
   * covers a hub restart. One expiry per server: a re-park with a new link
   * cancels the old one. `idempotent` only at park time: a reschedule from
   * inside the expiry callback would match its own still-running row and
   * create nothing.
   */
  private async scheduleStepUpExpiry(serverId: string, authUrl: string, parkedAt: number, idempotent: boolean): Promise<boolean> {
    const delaySeconds = Math.max(1, Math.ceil((parkedAt + STEP_UP_PARK_TTL_MS - Date.now()) / 1000) + 1);
    try {
      await this.schedule(delaySeconds, "expireStepUpPark", { serverId, authUrl }, { idempotent });
    } catch (err) {
      log("warn", "oauth mcp step-up expiry not scheduled", { serverId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
    // Superseded links' expiries would be no-ops anyway (expireStepUpPark
    // checks the link); cancelling them just keeps the schedule table short.
    try {
      const existing = (await this.listSchedules()) as Array<{ id: string; callback: string; payload: unknown }>;
      for (const s of existing) {
        const p = s.payload as { serverId?: string; authUrl?: string } | null;
        if (s.callback === "expireStepUpPark" && p?.serverId === serverId && p.authUrl !== authUrl) await this.cancelSchedule(s.id);
      }
    } catch (err) {
      log("warn", "oauth mcp old step-up expiry not cancelled", { serverId, error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  /**
   * Schedule callback: a step-up park outlived its link (STEP_UP_PARK_TTL_MS).
   * The SDK keeps a waiting server on its link until someone reconnects it,
   * even once the link can't complete. Reconnect it: the SDK first forgets
   * the saved auth_url, then connects on the grant (or asks for a fresh
   * sign-in if none is left). Runs in the background so a hung server
   * doesn't hold the hub's other schedules.
   * A no-op once the park was approved, declined or replaced.
   */
  async expireStepUpPark(payload: { serverId: string; authUrl: string }): Promise<void> {
    const { serverId, authUrl } = payload;
    const parks = this.readStepUpParks();
    const park = parks[serverId];
    if (!park || park.authUrl !== authUrl) return;
    if (!parkExpired(park)) {
      if (!(await this.scheduleStepUpExpiry(serverId, authUrl, park.at, false))) this.flagUnscheduled(serverId, park);
      return;
    }
    const { [serverId]: _expired, ...rest } = parks;
    this.writeStepUpParks(rest);
    // Approved, declined, removed, or the SDK saved another link since: not ours.
    if (this.mcp.listServers().find((r) => r.id === serverId)?.auth_url !== authUrl) return;
    await this.reconnectOnce(serverId, "step-up park expired", 0);
  }

  /**
   * Mark a park whose expiry could not be scheduled, so the next call with
   * its link or the next wake tries again. Only if the park is still that one:
   * a call may have parked a new link during the failed schedule.
   */
  private flagUnscheduled(serverId: string, park: StepUpPark): void {
    const parks = this.readStepUpParks();
    const now = parks[serverId];
    if (now?.authUrl !== park.authUrl || now.at !== park.at) return;
    this.writeStepUpParks({ ...parks, [serverId]: { at: park.at, authUrl: park.authUrl, unscheduled: true } });
  }

  /**
   * Wake: schedule the expiry of parks whose schedule failed. Parks exist
   * only on the per-user hub; elsewhere this is one metadata read.
   */
  private rescheduleUnscheduledParks(): void {
    let parks: StepUpParks;
    try {
      parks = this.readStepUpParks();
    } catch (err) {
      log("warn", "oauth mcp step-up parks unreadable on wake", { error: err instanceof Error ? err.message : String(err) });
      return;
    }
    for (const [serverId, park] of Object.entries(parks)) {
      if (!park.unscheduled) continue;
      void this.scheduleStepUpExpiry(serverId, park.authUrl, park.at, true)
        .then((ok) => {
          if (!ok) return;
          const now = this.readStepUpParks();
          const cur = now[serverId];
          if (cur?.authUrl === park.authUrl && cur.at === park.at) this.writeStepUpParks({ ...now, [serverId]: { at: park.at, authUrl: park.authUrl } });
        })
        .catch((err: unknown) => log("warn", "oauth mcp step-up park not rescheduled on wake", { serverId, error: err instanceof Error ? err.message : String(err) }));
    }
  }

  private readStepUpParks(): StepUpParks {
    return parseStepUpParks(this.readMetadata(STEP_UP_PARKS_KEY));
  }

  private writeStepUpParks(parks: StepUpParks): void {
    if (Object.keys(parks).length === 0) {
      if (this.readMetadata(STEP_UP_PARKS_KEY) !== null) this.ctx.storage.sql.exec("DELETE FROM metadata WHERE key = ?", STEP_UP_PARKS_KEY);
      return;
    }
    this.writeMetadata(STEP_UP_PARKS_KEY, JSON.stringify(parks));
  }

  /**
   * Fetch the current user's OAuth MCP tools from the per-user hub DO.
   *
   * Called during `connectMcpServers` for session DOs. No-op if this DO
   * IS the hub (its name matches `owner_email`), since in that case
   * `this.mcp.listTools()` is the authoritative source already.
   */
  private async loadOAuthToolsFromHub(ownerEmail: string): Promise<void> {
    const normalisedEmail = ownerEmail.trim().toLowerCase();
    // If this DO IS the hub (keyed by email, not sessionId), skip — callers
    // will read `this.mcp.listTools()` directly.
    const myName = this.name ?? "";
    if (myName === normalisedEmail) {
      this.cachedOAuthTools = await this.listOAuthTools();
      return;
    }

    try {
      const hubStub = await getAgentByName<Env, CodingAgent>(
        this.env.CODING_AGENT as unknown as AgentNamespace<CodingAgent>,
        normalisedEmail,
      );
      const tools = await hubStub.listOAuthTools();
      this.cachedOAuthTools = tools;
    } catch (err) {
      log("warn", "loadOAuthToolsFromHub failed", { err: err instanceof Error ? err.message : String(err) });
      this.cachedOAuthTools = [];
    }
  }

  /** Hub RPC: does this server still wait for the person to approve a step-up? */
  oauthStepUpPending(serverId: string): boolean {
    return this.vettedStepUpLink(serverId) !== null;
  }

  /**
   * The approval link a server waits on, if Dodo vetted it (a park for that
   * exact link). Since agents 0.34 the SDK saves every re-authorization link
   * as auth_url before Dodo sees it, also one the issuer pin refused, so the
   * saved link alone is not enough. A park whose link was approved or
   * declined stays in metadata until it expires; the saved auth_url is what
   * still waits. A park past the link lifetime is never served, also when
   * its expiry could not be scheduled.
   */
  vettedStepUpLink(serverId: string): string | null {
    const saved = this.mcp.listServers().find((r) => r.id === serverId)?.auth_url;
    const park = this.readStepUpParks()[serverId];
    return saved && park?.authUrl === saved && !parkExpired(park) ? saved : null;
  }

  /** Hub RPC: `vettedStepUpLink` for every server that has one. */
  vettedStepUpLinks(): Record<string, string> {
    const parks = this.readStepUpParks();
    const out: Record<string, string> = {};
    for (const r of this.mcp.listServers()) {
      const park = parks[r.id];
      if (r.auth_url && park?.authUrl === r.auth_url && !parkExpired(park)) out[r.id] = r.auth_url;
    }
    return out;
  }

  private async oauthStepUpPendingViaHub(serverId: string): Promise<boolean> {
    const ownerEmail = (this.readMetadata("owner_email") ?? "").trim().toLowerCase();
    if (!ownerEmail) return true; // can't ask: keep the card
    if ((this.name ?? "") === ownerEmail) return this.oauthStepUpPending(serverId);
    const hubStub = await getAgentByName<Env, CodingAgent>(
      this.env.CODING_AGENT as unknown as AgentNamespace<CodingAgent>,
      ownerEmail,
    );
    return hubStub.oauthStepUpPending(serverId);
  }

  /**
   * Call an OAuth MCP tool against the per-user hub DO.
   *
   * Used by the session DO's tool-executor to route `this.mcp.callTool`
   * equivalents through the hub where the credentials live.
   */
  async callOAuthToolViaHub(serverId: string, toolName: string, args: unknown): Promise<unknown> {
    const ownerEmail = (this.readMetadata("owner_email") ?? "").trim().toLowerCase();
    if (!ownerEmail) throw new Error("No owner_email on this session; cannot route OAuth tool to hub");
    const myName = this.name ?? "";
    if (myName === ownerEmail) {
      // We ARE the hub — call directly
      return this.callOAuthTool(serverId, toolName, args);
    }
    const hubStub = await getAgentByName<Env, CodingAgent>(
      this.env.CODING_AGENT as unknown as AgentNamespace<CodingAgent>,
      ownerEmail,
    );
    return hubStub.callOAuthTool(serverId, toolName, args);
  }

  /**
   * Connect to enabled MCP servers for this session.
   *
   * Fetches the effective MCP configs from UserControl (respecting per-session
   * overrides), resolves encrypted headers, connects each gatekeeper, and
   * pre-fetches tool listings so getTools() can read them synchronously.
   *
   * **TTL-cached.** Repeated calls within `MCP_REFRESH_TTL_MS` are a no-op
   * as long as the enabled-config set hasn't changed. This matters because
   * `onChatMessage()` calls this on every turn — without the cache, every
   * turn paid the full reconnect + listTools cost (500ms–2s with a typical
   * 7-server config). Use `forceReconnect: true` from explicit paths like
   * `reconcileOwnerIdentity()` and post-auth-failure retries to bypass it.
   *
   * Per-config auth-header resolution is parallelised — previously the loop
   * was sequential, so every additional server added a serial round-trip to
   * UserControl.
   */
  private async connectMcpServers(options?: { forceReconnect?: boolean }): Promise<void> {
    const ownerEmail = this.readMetadata("owner_email");
    if (!ownerEmail) return;

    const sessionId = this.sessionId();
    if (!sessionId) return;

    const forceReconnect = options?.forceReconnect === true;

    try {
      const stub = getUserControlStub(this.env, ownerEmail);

      // Fetch effective configs (global configs + session overrides)
      const configsRes = await stub.fetch(
        `https://user-control/sessions/${encodeURIComponent(sessionId)}/effective-mcp-configs`,
        { headers: { "x-owner-email": ownerEmail } },
      );
      if (!configsRes.ok) return;

      const { configs } = (await configsRes.json()) as {
        configs: Array<McpClientConfig & { overridden: boolean }>;
      };

      // Gate browser-rendering MCP on the per-session browser_enabled flag.
      // If browser is disabled for this session, skip the browser-rendering config
      // even if the MCP config itself is enabled.
      const browserEnabled = this.browserEnabled();

      // Filter to enabled HTTP configs with URLs. `oauth` (SDK-managed) is
      // federated through the per-user hub DO and never connected from
      // session DOs directly. `refresh_token` is connected here with a
      // bearer header sourced from UserControl, which owns the refresh.
      const candidates = configs.filter((c) => {
        if (!c.enabled || c.type !== "http" || !c.url) return false;
        if (c.auth_type === "oauth") return false;
        if (c.id === "browser-rendering" && !browserEnabled) return false;
        return true;
      });

      // An admin's explicit `mcp: off` on a host revokes configs that point
      // at it, not just new adds/edits (src/mcp-host-scope.ts). Checked on
      // every call (cached 30s per isolate; a failed lookup reuses the last
      // answer, see src/mcp-host-scope.ts) and kept out of the fingerprint
      // below, so a revocation rebuilds the gatekeepers instead of waiting
      // for the 5-minute TTL.
      const revokedFlags = await Promise.all(candidates.map((c) => isMcpHostRevoked(this.env, c.url!)));
      const revoked = candidates.filter((_, i) => revokedFlags[i]);
      const enabled = candidates.filter((_, i) => !revokedFlags[i]);
      const recordRevoked = () => {
        for (const c of revoked) {
          this.mcpStatus.set(c.id, {
            name: c.name,
            url: c.url,
            ok: false,
            error: mcpHostRevokedMessage(c.url!),
            lastCheckedAt: Date.now(),
          });
        }
      };
      if (revoked.length > 0) {
        log("info", "mcp configs skipped: host has mcp off", {
          sessionId,
          mcpIds: revoked.map((c) => c.id),
        });
      }

      if (enabled.length === 0) {
        // Edge: previously connected, now everything is disabled. Drop the
        // old gatekeepers — leaving stale `mcpGatekeepers` would surface
        // tools the user has just disabled.
        if (this.mcpGatekeepers.length > 0) {
          for (const gk of this.mcpGatekeepers) {
            try { gk.disconnect(); } catch { /* best effort */ }
          }
          this.mcpGatekeepers = [];
        }
        this.mcpStatus.clear();
        recordRevoked();
        this.mcpConnectedAt = 0;
        this.mcpEnabledConfigsFingerprint = "";
        // OAuth tools live on the hub and don't depend on HTTP configs: a
        // user with only OAuth servers (or every HTTP config revoked) still
        // gets them.
        await this.loadOAuthToolsFromHub(ownerEmail);
        return;
      }

      // Fingerprint the enabled set so we know when to invalidate.
      // Stable sort + join — config IDs are stable opaque strings.
      const fingerprint = enabled.map((c) => c.id).sort().join(",");

      // TTL fast-path: skip the reconnect storm if we have a recent
      // successful connect with the same enabled set. mcpGatekeepers stays
      // populated, so getTools() keeps seeing the same tool list.
      //
      // We still refresh OAuth tools from the hub on every call — that's a
      // single peer-DO RPC, much cheaper than the gatekeeper reconnect, and
      // it's the only way session DOs see newly-OAuth-connected servers
      // without waiting for the full TTL window. OAuth server adds/removes
      // happen on the hub DO via the Agents SDK and don't touch the
      // mcp-configs fingerprint we just computed.
      if (
        !forceReconnect &&
        this.mcpGatekeepers.length > 0 &&
        isFingerprintedCacheFresh(
          this.mcpConnectedAt,
          this.mcpEnabledConfigsFingerprint,
          fingerprint,
          CodingAgent.MCP_REFRESH_TTL_MS,
        )
      ) {
        // Drop status rows for configs that were removed or disabled since
        // the last rebuild (e.g. a revoked config the user then deleted).
        const candidateIds = new Set(candidates.map((c) => c.id));
        for (const id of this.mcpStatus.keys()) {
          if (!candidateIds.has(id)) this.mcpStatus.delete(id);
        }
        await this.loadOAuthToolsFromHub(ownerEmail);
        return;
      }

      // We're going to rebuild — disconnect the previous gatekeepers and
      // clear status from the previous attempt.
      for (const gk of this.mcpGatekeepers) {
        try { gk.disconnect(); } catch { /* best effort */ }
      }
      this.mcpGatekeepers = [];
      this.mcpStatus.clear();
      recordRevoked();

      // Helper: ask UserControl for a current access token. UserControl
      // refreshes if expired (serialised by per-user DO single-threading).
      const fetchRefreshTokenBearer = async (configId: string): Promise<string | null> => {
        const tokenRes = await stub.fetch(
          `https://user-control/mcp-configs/${encodeURIComponent(configId)}/access-token`,
          { headers: { "x-owner-email": ownerEmail } },
        );
        if (!tokenRes.ok) return null;
        const { accessToken } = (await tokenRes.json()) as { accessToken?: string };
        return accessToken ?? null;
      };

      // Resolve auth headers for every config in parallel. Each config's
      // headers are independent — previously this was a serial for-loop.
      type ResolvedHeaders =
        | { ok: true; config: typeof enabled[number]; headers: Record<string, string> | undefined }
        | { ok: false; config: typeof enabled[number]; error: string };

      const resolveHeadersFor = async (config: typeof enabled[number]): Promise<ResolvedHeaders> => {
        try {
          if (config.auth_type === "refresh_token") {
            const accessToken = await fetchRefreshTokenBearer(config.id);
            if (!accessToken) {
              return { ok: false, config, error: "No refresh-token access token available; run set_refresh_token_mcp again" };
            }
            return { ok: true, config, headers: { Authorization: `Bearer ${accessToken}` } };
          }
          if (config.headerKeys?.length) {
            const headers: Record<string, string> = {};
            // Parallelise the per-header secret fetches too — they're
            // independent UserControl reads.
            const fetched = await Promise.all(
              config.headerKeys.map(async (headerName) => {
                const secretRes = await stub.fetch(
                  `https://user-control/internal/secret/mcp:${encodeURIComponent(config.id)}:${encodeURIComponent(headerName)}`,
                  { headers: { "x-owner-email": ownerEmail } },
                );
                if (!secretRes.ok) return null;
                const { value } = (await secretRes.json()) as { value: string };
                return { headerName, value };
              }),
            );
            for (const r of fetched) {
              if (r) headers[r.headerName] = r.value;
            }
            return { ok: true, config, headers };
          }
          return { ok: true, config, headers: undefined };
        } catch (err) {
          return { ok: false, config, error: err instanceof Error ? err.message : String(err) };
        }
      };

      const resolved = await Promise.all(enabled.map(resolveHeadersFor));

      // Connect each gatekeeper. We keep the inner connect/listTools work
      // sequential because connect() opens long-lived streams and we want
      // determinism + bounded concurrency rather than a 7-way connect burst.
      const connected: McpClient[] = [];
      for (const r of resolved) {
        if (!r.ok) {
          this.mcpStatus.set(r.config.id, {
            name: r.config.name,
            url: r.config.url,
            ok: false,
            error: r.error,
            lastCheckedAt: Date.now(),
          });
          continue;
        }
        const { config, headers } = r;
        try {
          let gk = new HttpMcpClient({
            ...config,
            headers,
          }, this.mcpDepth);

          try {
            await gk.connect();
            // Pre-populate cache for synchronous getTools()
            const tools = await gk.listTools();
            connected.push(gk);
            this.mcpStatus.set(config.id, {
              name: config.name,
              url: config.url,
              ok: true,
              toolCount: tools.length,
              lastCheckedAt: Date.now(),
            });
          } catch (innerErr) {
            // For refresh-token configs, a 401/auth-style failure is
            // recoverable: force a refresh and reconnect once. UserControl
            // is the source of truth for the token, so we ask it to
            // refresh rather than retry with the same (probably-expired)
            // token we just used.
            const msg = innerErr instanceof Error ? innerErr.message : String(innerErr);
            const looksLikeAuthFail = /401|403|unauthor/i.test(msg);
            if (config.auth_type === "refresh_token" && looksLikeAuthFail) {
              try { gk.disconnect(); } catch { /* best effort */ }
              const refreshRes = await stub.fetch(
                `https://user-control/mcp-configs/${encodeURIComponent(config.id)}/access-token?force=1`,
                { headers: { "x-owner-email": ownerEmail } },
              );
              if (refreshRes.ok) {
                const { accessToken } = (await refreshRes.json()) as { accessToken?: string };
                if (accessToken) {
                  gk = new HttpMcpClient({
                    ...config,
                    headers: { Authorization: `Bearer ${accessToken}` },
                  }, this.mcpDepth);
                  await gk.connect();
                  const tools = await gk.listTools();
                  connected.push(gk);
                  this.mcpStatus.set(config.id, {
                    name: config.name,
                    url: config.url,
                    ok: true,
                    toolCount: tools.length,
                    lastCheckedAt: Date.now(),
                  });
                  continue;
                }
              }
            }
            throw innerErr;
          }
        } catch (error) {
          // Log but don't fail — one broken MCP server shouldn't block the session.
          // We also record the failure on `mcpStatus` so the UI can surface it
          // instead of leaving the user to guess why tools never appeared.
          const message = error instanceof Error ? error.message : String(error);
          log("warn", "mcp connect failed", {
            sessionId: this.sessionId(),
            mcpId: config.id,
            mcpName: config.name,
            error: message,
          });
          this.mcpStatus.set(config.id, {
            name: config.name,
            url: config.url,
            ok: false,
            error: message,
            lastCheckedAt: Date.now(),
          });
        }
      }

      this.mcpGatekeepers = connected;
      this.mcpConnectedAt = Date.now();
      this.mcpEnabledConfigsFingerprint = fingerprint;

      // Federate OAuth MCP tools from the per-user hub DO. Tools themselves
      // live in the hub; session DOs only hold a cached list for synchronous
      // getTools() reads and route callTool through `callOAuthToolViaHub`.
      await this.loadOAuthToolsFromHub(ownerEmail);
    } catch (error) {
      // Don't mark this as a fresh connect on failure — leave the previous
      // fingerprint/timestamp in place so the next call retries.
      this.mcpConnectedAt = 0;
      this.mcpEnabledConfigsFingerprint = null;
      log("warn", "connectMcpServers failed", {
        sessionId: this.sessionId(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Rebuild the session config from the owner's live config plus the session
   * model override. `promptStart` is for the calls that begin a run. Any
   * other call while a prompt runs (facet spawn, git commit/pull, eviction
   * recovery) keeps the running prompt's models and gateway in the session
   * config, so the details and the answer's model attribution stay on what
   * the prompt runs on. A mid-run override applies from the next prompt, and
   * to the details once the run ends (CONFIG_REFRESH_PENDING). Facets spawned
   * mid-run still get it: facetParentConfig layers the override on top.
   */
  private async readAppConfig(opts: { promptStart?: boolean } = {}): Promise<AppConfig> {
    const ownerEmail = this.readMetadata("owner_email");
    if (!ownerEmail) {
      throw new Error("Session has no owner_email. Run migration (POST /api/admin/migrate) to fix legacy sessions.");
    }
    const stub = getUserControlStub(this.env, ownerEmail);
    const response = await stub.fetch("https://user-control/config");
    if (!response.ok) throw new Error(`UserControl /config returned ${response.status}`);
    const appConfig = (await response.json()) as AppConfig;

    const existing = this.getConfig();
    const override = this.modelOverride.read();
    const keepRunning = !opts.promptStart && existing !== null && this.control.readStatus() === "running";
    const dodoConfig: DodoConfig = {
      sessionId: this.sessionId(),
      ownerEmail,
      createdAt: this.readMetadata("created_at") ?? new Date().toISOString(),
      browserEnabled: this.browserEnabled(),
      // Model and gateway both from the owner's live config, so they stay a
      // routable pair. Not existing.model: that can be an override the owner
      // has since cleared. Every route sends the owner's config as x-dodo-*
      // headers anyway, so for a prompt that came through a route they agree.
      activeGateway: keepRunning ? existing.activeGateway : appConfig.activeGateway ?? existing?.activeGateway,
      gitAuthorEmail: appConfig.gitAuthorEmail,
      gitAuthorName: appConfig.gitAuthorName,
      model: keepRunning ? existing.model : override.model ?? appConfig.model,
      opencodeBaseURL: appConfig.opencodeBaseURL ?? existing?.opencodeBaseURL,
      aiGatewayBaseURL: appConfig.aiGatewayBaseURL ?? existing?.aiGatewayBaseURL,
      replicateImageModel: appConfig.replicateImageModel ?? existing?.replicateImageModel,
      // Always pull the latest prefix from UserControl so config changes
      // take effect on the next prompt without requiring a session restart.
      systemPromptPrefix: appConfig.systemPromptPrefix,
      // Same for subagent models — changes at the user level propagate to
      // the next prompt without needing a session recreate. A session
      // override wins.
      exploreModel: keepRunning ? existing.exploreModel : override.exploreModel ?? appConfig.exploreModel,
      taskModel: keepRunning ? existing.taskModel : override.taskModel ?? appConfig.taskModel,
      // Dispatch-mode flags propagate via DodoConfig so getTools() sees
      // the latest value on the next prompt without a session restart.
      exploreMode: appConfig.exploreMode ?? "inprocess",
      taskMode: appConfig.taskMode ?? "inprocess",
    };
    this.configure(dodoConfig);
    if (appConfig.model) this.writeMetadata(OWNER_MODEL_KEY, appConfig.model);

    return appConfig;
  }

  /**
   * Store the per-session model override from a prompt body. Only the session
   * owner may set it: a guest with write access must not be able to move the
   * owner's session (and bill) to another model. Returns a 403 response when
   * refused, otherwise null.
   */
  private applyModelOverride(input: { model?: string; exploreModel?: string; taskModel?: string }, authorEmail: string | null): Response | null {
    const patch = modelOverridePatch(input);
    if (Object.keys(patch).length === 0) return null;
    const owner = this.readMetadata("owner_email");
    if (authorEmail && owner && authorEmail.toLowerCase() !== owner.toLowerCase()) {
      return Response.json({ error: "Only the session owner can change the session's model" }, { status: 403 });
    }
    this.modelOverride.apply(patch);
    return null;
  }

  /**
   * PUT /model-override: set or clear the session model override without
   * sending a prompt (pi client `/dodo model`). Same rules as the prompt body
   * fields: owner only, "" clears. Takes effect from the next prompt; a
   * running prompt keeps its models (facet-mode subagents it starts later
   * re-read the override).
   */
  private async handleModelOverride(request: Request): Promise<Response> {
    const parsed = modelOverrideBodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }, { status: 400 });
    this.ensureMetadata(this.requireSessionId(request), request.headers.get("x-owner-email"));
    const denied = this.applyModelOverride(parsed.data, request.headers.get("x-author-email"));
    if (denied) return denied;
    // Idle: rebuild the session config now, so the details, /debug/compaction
    // and a goal auto-continue turn all see the new models. A running prompt
    // keeps its models; the next prompt's readAppConfig applies the override,
    // and the config is rebuilt when the run ends (refreshConfigAfterRun), so
    // a cleared override doesn't keep showing while the session sits idle.
    if (this.control.read().status !== "running") await this.refreshConfigFromOwner();
    else this.writeMetadata(CONFIG_REFRESH_PENDING, "1");
    this.emitEvent({ data: this.readSessionDetails(), type: "state" });
    return Response.json({ modelOverride: this.modelOverride.read() });
  }

  /**
   * The override changed while a prompt ran: rebuild the config once the
   * session is idle and push fresh details. If the next prompt already
   * started, its own readAppConfig did the job.
   */
  private async refreshConfigAfterRun(): Promise<void> {
    // Another run started first (a queued prompt, image generation): keep the
    // flag, so that run's end applies it. Image generation never calls
    // readAppConfig, so it doesn't apply the override itself.
    if (this.control.read().status === "running") return;
    // Keep the flag if the refresh fails (the next run end retries), or if a
    // run started during it (the refresh then kept that run's models).
    if ((await this.refreshConfigFromOwner()) && this.control.read().status !== "running") this.metadataKv.delete(CONFIG_REFRESH_PENDING);
    if (this.control.read().status === "running") return;
    this.emitEvent({ data: this.readSessionDetails(), type: "state" });
  }

  /** The session just went idle (async finish or the sync /message path): apply a config refresh queued by a mid-run PUT /model-override. */
  private afterRunIdle(): void {
    if (!this.readMetadata(CONFIG_REFRESH_PENDING)) return;
    this.ctx.waitUntil(this.refreshConfigAfterRun().catch((error) => log("warn", "config refresh after run failed", { sessionId: this.sessionId(), error: String(error) })));
  }

  /** readAppConfig for display paths: a UserControl failure must not fail the request. False only when the refresh failed. */
  private async refreshConfigFromOwner(): Promise<boolean> {
    if (!this.readMetadata("owner_email")) return true; // no owner yet: nothing to refresh
    try {
      await this.readAppConfig();
      return true;
    } catch (error) {
      log("warn", "could not refresh session config from owner", { sessionId: this.sessionId(), error: String(error) });
      return false;
    }
  }

  /**
   * Config handed to explore/task facets. The owner's live config, but with
   * this session's main model and any session model override on top, so a
   * session pinned to other models keeps its subagents on them too.
   */
  private async facetParentConfig(): Promise<AppConfig> {
    const appConfig = await this.readAppConfig();
    return withModelOverride(
      { ...appConfig, model: this.getConfig()?.model ?? appConfig.model },
      this.modelOverride.read(),
    );
  }

  private async syncSessionIndex(patch: { status?: string; title?: string | null }): Promise<void> {
    const ownerEmail = this.readMetadata("owner_email");
    if (!ownerEmail) {
      throw new Error("Session has no owner_email. Run migration (POST /api/admin/migrate) to fix legacy sessions.");
    }
    try {
      const stub = getUserControlStub(this.env, ownerEmail);
      await stub.fetch("https://user-control/sessions/" + this.sessionId(), {
        body: JSON.stringify(patch),
        headers: { "content-type": "application/json" },
        method: "PATCH",
      });
    } catch (error) {
      // Log but don't throw — sync failure shouldn't break prompt completion
      log("warn", "syncSessionIndex failed", {
        sessionId: this.sessionId(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Compute the UserControl DO ID hex string for a given owner email.
   * Used to identify the owner in outbound sandbox requests without exposing PII.
   */
  private resolveOwnerId(ownerEmail?: string): string | undefined {
    if (!ownerEmail) return undefined;
    return this.env.USER_CONTROL.idFromName(ownerEmail).toString();
  }

  /**
   * Invoke an ExploreAgent facet by pool name. Thin wrapper around
   * `this.subAgent(ExploreAgent, name).query(opts)` so tests (and the
   * explore tool) can exercise the facet round-trip without needing a
   * protected-method escape hatch. Requires the `"experimental"` compat
   * flag — the SDK throws without it.
   *
   * Passes the parent's sessionId so the facet can call back via
   * `facetReadFile` / `facetReadDir` / `facetGlob` to read the parent
   * workspace ("shared" workspace mode).
   */
  /**
   * Explore-facet dispatch: auto-fills the parent session context
   * (sessionId + AppConfig) so the facet can proxy workspace reads back
   * and use the session's provider / model selection. Called from
   * `buildExploreTool` when `config.exploreMode === "facet"` and from
   * the HTTP surface (via facet transcript routes).
   */
  /**
   * Stall-safe facet spawn. workerd's experimental facet creation can
   * stall when the isolate has been idle between DO activity: the
   * creation event sits queued until another facet event arrives (this
   * reproduces on main too, so it is not migration-specific). Issuing a
   * second subAgent call after a short timeout delivers that nudge —
   * both attempts then resolve — so spawns stay deterministic.
   */
  private async subAgentStallSafe<T extends Agent>(
    cls: SubAgentClass<T>,
    name: string,
  ): Promise<SubAgentStub<T>> {
    const first = this.subAgent(cls, name);
    const winner = await Promise.race([
      first,
      new Promise<SubAgentStub<T>>((resolve) =>
        setTimeout(() => resolve(this.subAgent(cls, name)), 2_000),
      ),
    ]);
    void first.catch(() => {});
    return winner;
  }

  async runExploreFacet(name: string, opts: ExploreQueryOpts): Promise<ExploreQueryResult> {
    const stub = await this.subAgentStallSafe(ExploreAgent, name);
    const parentSessionId = opts.parentSessionId ?? this.sessionId();
    const parentConfig = opts.parentConfig ?? (await this.facetParentConfig());

    const runId = this.insertFacetRun({
      facetType: "explore",
      facetName: name,
      input: opts.q,
      workspaceMode: null,
    });

    try {
      const result = await stub.query({ ...opts, parentSessionId, parentConfig });
      this.completeFacetRun(runId, result.summary, { input: result.tokenInput, output: result.tokenOutput });
      return result;
    } catch (err) {
      this.failFacetRun(runId, err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  private insertFacetRun(opts: { facetType: "explore" | "task"; facetName: string; input: string; workspaceMode: string | null }): number {
    const now = nowEpoch();
    const rows = Array.from(this.ctx.storage.sql.exec(
      `INSERT INTO facet_runs (facet_type, facet_name, input, workspace_mode, started_at, status)
       VALUES (?, ?, ?, ?, ?, 'running')
       RETURNING id`,
      opts.facetType, opts.facetName, opts.input, opts.workspaceMode, now,
    )) as Array<{ id: number }>;
    return Number(rows[0]?.id ?? 0);
  }

  private completeFacetRun(runId: number, summary: string, tokens: { input: number; output: number }): void {
    const preview = summary.length > 500 ? `${summary.slice(0, 500)}…` : summary;
    this.ctx.storage.sql.exec(
      "UPDATE facet_runs SET status = 'completed', summary_preview = ?, token_input = ?, token_output = ?, finished_at = ? WHERE id = ?",
      preview, tokens.input, tokens.output, nowEpoch(), runId,
    );
  }

  private failFacetRun(runId: number, error: string): void {
    this.ctx.storage.sql.exec(
      "UPDATE facet_runs SET status = 'failed', summary_preview = ?, finished_at = ? WHERE id = ?",
      `(failed) ${error.slice(0, 400)}`, nowEpoch(), runId,
    );
  }

  // ─── Facet workspace RPCs ───
  //
  // Facets (ExploreAgent, TaskAgent) get their own Durable Object and so
  // their own SqlStorage. To let a facet share the parent session's
  // workspace — the "shared" workspace mode — the facet proxies reads back
  // to the parent via these four narrow RPC methods. Writes are not
  // exposed: explore is read-only, and task/scratch uses a facet-local
  // Workspace instead (phase 4).

  /** Read a file from the parent workspace. Returns null if missing. */
  async facetReadFile(path: string): Promise<string | null> {
    return this.workspace.readFile(path);
  }

  /** Stat a file/dir in the parent workspace. Matches Workspace.stat(). */
  async facetStat(path: string): Promise<{ path: string; name: string; type: "file" | "directory" | "symlink"; mimeType: string; size: number; createdAt: number; updatedAt: number; target?: string } | null> {
    const stat = await this.workspace.stat(path);
    return stat ?? null;
  }

  /** Read a directory in the parent workspace. */
  async facetReadDir(path: string, opts?: { limit?: number; offset?: number }): Promise<Array<{ path: string; name: string; type: "file" | "directory" | "symlink"; mimeType: string; size: number; createdAt: number; updatedAt: number; target?: string }>> {
    return this.workspace.readDir(path, opts);
  }

  /** Glob the parent workspace. Used by the find and grep subtools. */
  async facetGlob(pattern: string): Promise<Array<{ path: string; name: string; type: "file" | "directory" | "symlink"; mimeType: string; size: number; createdAt: number; updatedAt: number; target?: string }>> {
    return this.workspace.glob(pattern);
  }

  /**
   * Write a file into the parent workspace. Used by shared-mode task
   * facets and by `applyFromScratch` when a scratch task merges files
   * back. Only invoked via facet RPC — the main agent writes through
   * `this.workspace` directly.
   */
  async facetWriteFile(path: string, content: string): Promise<void> {
    await this.workspace.writeFile(path, content);
  }

  /**
   * Real task-facet dispatch. Mirrors runExploreFacet with the added
   * responsibility of scheduling a 24h cleanup alarm on the parent
   * when the task runs in scratch mode — facets can't self-schedule
   * (the Agents SDK throws on setAlarm inside a facet), so the parent
   * owns that side of the lifecycle.
   */
  async runTaskFacet(name: string, opts: TaskInvokeOpts): Promise<TaskInvokeResult> {
    const stub = await this.subAgentStallSafe(TaskAgent, name);
    const parentSessionId = opts.parentSessionId ?? this.sessionId();
    const parentConfig = opts.parentConfig ?? (await this.facetParentConfig());

    const runId = this.insertFacetRun({
      facetType: "task",
      facetName: name,
      input: opts.prompt,
      workspaceMode: opts.workspaceMode ?? "shared",
    });

    let result: TaskInvokeResult;
    try {
      result = await stub.task({ ...opts, parentSessionId, parentConfig });
      this.completeFacetRun(runId, result.summary, { input: result.tokenInput, output: result.tokenOutput });
    } catch (err) {
      this.failFacetRun(runId, err instanceof Error ? err.message : String(err));
      throw err;
    }

    // Schedule a 24h cleanup only for scratch runs — shared runs don't
    // own any out-of-band R2 state.
    if (result.workspaceMode === "scratch") {
      // 24 hours in seconds. Think's `this.schedule(seconds, method, payload)`
      // writes a row to cron_jobs and triggers an alarm at the wall time.
      try {
        await this.schedule(24 * 60 * 60, "cleanupScratchFacet", {
          facetName: name,
          parentSessionId,
        });
      } catch (err) {
        // Swallow scheduling errors — the task itself succeeded.
        // If the alarm never fires, the scratch prefix is orphaned
        // but harmless (it's under the user's own R2 bucket and the
        // lifecycle rule on `attachments/` does not cover
        // `workspace/<sid>/scratch/`). A future housekeeping cron
        // could sweep orphaned scratch prefixes if needed — flagged
        // as a TODO, not a blocker.
        log("warn", "Failed to schedule scratch cleanup", { facetName: name, err: err instanceof Error ? err.message : String(err) });
      }
    }

    return result;
  }

  /**
   * List recent facet runs on this session. Most-recent first.
   * Backs `GET /session/:id/facets`.
   */
  async listFacetRuns(limit: number = 50): Promise<Array<{
    id: number;
    facetType: "explore" | "task";
    facetName: string;
    input: string;
    summaryPreview: string | null;
    workspaceMode: string | null;
    tokenInput: number;
    tokenOutput: number;
    startedAt: string;
    finishedAt: string | null;
    status: "running" | "completed" | "failed";
  }>> {
    const rows = Array.from(this.ctx.storage.sql.exec(
      `SELECT id, facet_type as facetType, facet_name as facetName, input,
              summary_preview as summaryPreview, workspace_mode as workspaceMode,
              token_input as tokenInput, token_output as tokenOutput,
              started_at as startedAt, finished_at as finishedAt, status
       FROM facet_runs
       ORDER BY started_at DESC
       LIMIT ?`,
      Math.min(Math.max(limit, 1), 200),
    )) as Array<{
      id: number;
      facetType: "explore" | "task";
      facetName: string;
      input: string;
      summaryPreview: string | null;
      workspaceMode: string | null;
      tokenInput: number;
      tokenOutput: number;
      startedAt: number;
      finishedAt: number | null;
      status: "running" | "completed" | "failed";
    }>;
    return rows.map((r) => ({
      ...r,
      startedAt: epochToIso(r.startedAt),
      finishedAt: r.finishedAt ? epochToIso(r.finishedAt) : null,
    }));
  }

  /**
   * Fetch a facet's transcript (full message log) by name. Tries
   * ExploreAgent first, then TaskAgent — matches whichever class
   * owns the named facet. Returns null if the facet was never
   * instantiated on this session.
   */
  async getFacetTranscript(facetName: string): Promise<{ facetType: "explore" | "task"; messages: Array<Record<string, unknown>> } | null> {
    // Look the name up in the facet_runs table to figure out which
    // facet class to ask. Falls back to trying explore first if we
    // can't resolve the type locally — idempotent.
    const row = Array.from(this.ctx.storage.sql.exec(
      "SELECT facet_type as facetType FROM facet_runs WHERE facet_name = ? ORDER BY started_at DESC LIMIT 1",
      facetName,
    )) as Array<{ facetType: "explore" | "task" }>;

    if (row.length === 0) return null;

    const facetType = row[0].facetType;
    try {
      if (facetType === "explore") {
        const stub = await this.subAgentStallSafe(ExploreAgent, facetName);
        const transcript = await stub.getTranscript();
        return { facetType, messages: transcript };
      } else {
        const stub = await this.subAgentStallSafe(TaskAgent, facetName);
        const transcript = await stub.getTranscript();
        return { facetType, messages: transcript };
      }
    } catch {
      return null;
    }
  }

  /**
   * Test-only: thin pass-through to the facet's scratch-write helper
   * so unit tests can drive scratch writes without running the model.
   * Not surfaced on any public HTTP route. Parent owns the facet name
   * → facet stub resolution so tests don't have to know the facet SDK
   * plumbing.
   *
   * Also inserts a synthetic completed `facet_runs` row so the
   * production-grade `facetExists` gate used by `applyTaskScratch` and
   * `getFacetTranscript` sees this facet as legitimate. A real task()
   * run would create this row via `insertFacetRun` — tests that skip
   * the model have to recreate that state to stay realistic.
   */
  async testWriteScratchFile(facetName: string, parentSessionId: string, path: string, content: string): Promise<{ ok: true }> {
    if (!this.facetExists(facetName, "task")) {
      const runId = this.insertFacetRun({
        facetType: "task",
        facetName,
        input: "(test-seeded scratch write)",
        workspaceMode: "scratch",
      });
      this.completeFacetRun(runId, "(test-seeded)", { input: 0, output: 0 });
    }
    const stub = await this.subAgentStallSafe(TaskAgent, facetName);
    return stub.writeScratchForTest(parentSessionId, path, content);
  }

  /**
   * Check whether a facet with this name has ever actually run on this
   * session. Used to 404 apply/transcript requests for arbitrary names
   * — without this gate, `this.subAgent(TaskAgent, anyName)` would
   * create a fresh DO on demand, letting any authenticated caller spawn
   * unbounded empty facet DOs (billable storage, log noise) by looping
   * random names through the apply route.
   */
  private facetExists(facetName: string, facetType?: "explore" | "task"): boolean {
    const rows = facetType
      ? Array.from(this.ctx.storage.sql.exec(
          "SELECT 1 as hit FROM facet_runs WHERE facet_name = ? AND facet_type = ? LIMIT 1",
          facetName, facetType,
        ))
      : Array.from(this.ctx.storage.sql.exec(
          "SELECT 1 as hit FROM facet_runs WHERE facet_name = ? LIMIT 1",
          facetName,
        ));
    return rows.length > 0;
  }

  /**
   * Merge a subset of a scratch-mode task facet's writes back into the
   * parent workspace. Backs the `POST /session/:id/facets/:name/apply`
   * HTTP route AND the model-facing tool that surfaces scratch writes.
   *
   * Idempotent — re-applying the same paths overwrites with the latest
   * scratch content. Paths not present in the scratch-writes index
   * come back in the `skipped` array with a reason.
   *
   * Throws if the facet name has no run history on this session —
   * prevents spawning an empty facet DO via an unknown name.
   */
  async applyTaskScratch(facetName: string, paths: string[]): Promise<{ ok: true; applied: string[]; skipped: Array<{ path: string; reason: string }> }> {
    if (!this.facetExists(facetName, "task")) {
      throw new FacetNotFoundError(facetName);
    }
    const stub = await this.subAgentStallSafe(TaskAgent, facetName);
    return stub.applyFromScratch(paths);
  }

  /** Test-only alias — kept for backwards compat with older tests. */
  async testApplyFromScratch(facetName: string, paths: string[]): Promise<{ ok: true; applied: string[]; skipped: Array<{ path: string; reason: string }> }> {
    return this.applyTaskScratch(facetName, paths);
  }

  /**
   * Scheduled callback for scratch workspace cleanup. Invoked 24h
   * after a scratch task completes (see runTaskFacet). Deletes the
   * R2 prefix via the facet itself, then removes the facet's DO
   * storage entirely.
   */
  async cleanupScratchFacet(payload: { facetName: string; parentSessionId: string }): Promise<void> {
    try {
      const stub = await this.subAgentStallSafe(TaskAgent, payload.facetName);
      await stub.cleanupScratch(payload.parentSessionId);
    } catch (err) {
      log("warn", "Scratch cleanup R2 sweep failed", { facetName: payload.facetName, err: err instanceof Error ? err.message : String(err) });
    }
    try {
      await this.deleteSubAgent(TaskAgent, payload.facetName);
    } catch (err) {
      log("warn", "deleteSubAgent failed during scratch cleanup", { facetName: payload.facetName, err: err instanceof Error ? err.message : String(err) });
    }
  }

  private async destroyStorage(): Promise<void> {
    // Cancel every armed cron schedule before deleting the cron_jobs rows.
    // Without this, the alarms continue firing — runCronPrompt rehydrates
    // the DO with empty state and the "deleted" session reanimates.
    // (audit finding H6)
    try {
      // The cron_jobs table's primary key column is `schedule_id`, not `id`
      // — see the CREATE TABLE statement in initializeSchema. The previous
      // version of this loop selected `id` and got `undefined` for every
      // row, so the cancelSchedule calls were silent no-ops and the H6 fix
      // shipped in d1a138f didn't actually cancel alarms. Caught by the
      // /audit-stubs sweep on 2026-04-25.
      const cronRows = Array.from(this.ctx.storage.sql.exec("SELECT schedule_id FROM cron_jobs"));
      for (const row of cronRows) {
        const id = String(row.schedule_id);
        try {
          await this.cancelSchedule(id);
        } catch (err) {
          log("warn", "destroyStorage: cancelSchedule failed", { id, err: err instanceof Error ? err.message : String(err) });
        }
      }
    } catch (err) {
      log("warn", "destroyStorage: cron enumeration failed", { err: err instanceof Error ? err.message : String(err) });
    }

    // Drop every table this DO writes to. Missing tables here mean stale
    // rows hang around after a "delete" and can leak between session
    // recreations on the same DO key.
    this.ctx.storage.sql.exec("DELETE FROM message_metadata");
    this.ctx.storage.sql.exec("DELETE FROM message_attachments");
    this.ctx.storage.sql.exec("DELETE FROM session_documents");
    this.ctx.storage.sql.exec("DELETE FROM prompts");
    this.ctx.storage.sql.exec("DELETE FROM prompt_queue");
    this.ctx.storage.sql.exec("DELETE FROM cron_jobs");
    this.ctx.storage.sql.exec("DELETE FROM session_todos");
    this.ctx.storage.sql.exec("DELETE FROM facet_runs");
    this.ctx.storage.sql.exec("DELETE FROM metadata");

    // Drop any remaining alarm (schedules were cancelled above).
    try {
      await this.ctx.storage.deleteAlarm();
    } catch (err) {
      log("warn", "destroyStorage: deleteAlarm failed", { err: err instanceof Error ? err.message : String(err) });
    }

    // pi transcript and tasks (every pi_ table). Without this a deleted
    // session's conversation stayed in storage.
    try {
      const dropped = await this.piEngine().destroy();
      log("info", "destroyStorage: dropped pi tables", { sessionId: this.sessionId(), tables: dropped });
    } catch (err) {
      log("warn", "destroyStorage: pi cleanup failed", { err: err instanceof Error ? err.message : String(err) });
    }
    this._piEngine = null;
    this._piMessageCount = 0;

    // Clean up Think sessions
    const thinkSessionId = this.getCurrentSessionId();
    if (thinkSessionId) {
      this.sessions.delete(thinkSessionId);
    }

    try {
      await this.workspace.rm("/", { force: true, recursive: true });
    } catch {
      // workspace may already be empty
    }

    for (const [writer] of [...this.clients]) {
      try { void writer.close(); } catch { /* ignore */ }
      this.clients.delete(writer);
    }
  }
}

/**
 * Artifacts tokens come back as "art_v1_<secret>?expires=<unix>".
 * Git Basic auth needs just the secret.
 */
export function stripTokenExpiry(token: string): string {
  const idx = token.indexOf("?expires=");
  return idx === -1 ? token : token.slice(0, idx);
}

/** UIMessage parts (Dodo's prepared user turn) → pi user content. */
type PromptFiberSnapshot = { chatCompleted?: boolean; assistantMessageId?: string; text?: string; tokenInput?: number; tokenOutput?: number };

export function uiPartsToPiContent(parts: UIMessage["parts"]): PiUserContent {
  const out: Exclude<PiUserContent, string> = [];
  for (const part of parts) {
    if (part.type === "text") {
      out.push({ type: "text", text: part.text });
    } else if (part.type === "file" && typeof part.mediaType === "string" && part.mediaType.startsWith("image/")) {
      const url = String(part.url ?? "");
      const comma = url.indexOf(",");
      const data = url.startsWith("data:") && comma >= 0 ? url.slice(comma + 1) : url;
      out.push({ type: "image", data, mimeType: part.mediaType });
    }
  }
  // Text only: send one string. Several Workers AI models (gpt-oss, Qwen)
  // reject array content on user messages, and a turn often has several
  // text parts (the message plus inlined docs or an image note).
  if (out.every((p) => p.type === "text")) return out.map((p) => (p as { text: string }).text).join("\n\n");
  return out;
}
