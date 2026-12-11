/**
 * Clef: Cloudflare's decision models on Workers AI. Not LLMs. They score a
 * schema of typed questions (yes/no, choice, score) against a state of
 * text, JSON or images in ~150-350 ms, for ~$0.04 per M input tokens
 * (clef-flash). Dodo uses Clef for:
 *
 *  - image_check: cheap answers about images (uploads, screenshots,
 *    workspace files) for any model, including ones that can't see images.
 *  - routing: is an image message asking for an edit (Replicate) or for an
 *    answer (the session model)?
 *  - browser_markdown: does a page answer the query, and URL triage
 *    (src/browser/web-fetch.ts).
 *
 * Calls go through the AI SDK's `experimental_decide` with the Agents SDK's
 * `createAI(...).decision()` model (agents 0.35.1). That brings: a fallback
 * model when the first one fails, AI Gateway logs for every call (the raw
 * `env.AI.run` calls had none), and input checks before any request (empty
 * instructions, GIFs, more than 4 images). Both APIs are experimental and
 * may change in a minor release: pin agents/ai and re-run
 * test/clef-image-unit.test.ts on every bump. ADR 0003.
 *
 * https://blog.cloudflare.com/clef-faster-cheaper-multimodal/
 */
import { experimental_decide as decide, type Experimental_DecisionStatePart } from "ai";
import { createAI } from "agents/models/ai-sdk";
import { adaptBindingForCreateAI } from "./cloudflare-ai";
import { log } from "./logger";

export const CLEF_FLASH = "@cf/cloudflare/clef-flash";
export const CLEF_FULL = "@cf/cloudflare/clef";
/** The default decision model: clef-flash, with full Clef as its fallback. */
export const CLEF_MODEL = CLEF_FLASH;
export type ClefModelId = typeof CLEF_FLASH | typeof CLEF_FULL;

export type ClefQuestion =
  | { type: "boolean"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> }
  | { type: "score"; instructions: string; criteria: string[] };

/**
 * One answer. `probability` (boolean) is P(true). `confidence` and `legend`
 * are Clef extras the AI SDK doesn't model: they come from
 * `providerMetadata.cloudflare.answers` and may be missing.
 */
export type ClefAnswer =
  | { type: "boolean"; probability: number }
  | { type: "choice"; choice: string; probabilities?: Record<string, number>; confidence?: number }
  | { type: "score"; score: number; probabilities?: Record<string, number>; confidence?: number; legend?: Record<string, unknown> };

export interface ClefRequest {
  /** Text or JSON the questions are judged against. */
  state: string | Record<string, unknown>;
  questions: Record<string, ClefQuestion>;
  /** PNG, JPEG or WebP, max 4. `data` is base64 or a `data:` URL. */
  images?: Array<{ mediaType: string; data: string }>;
}

export interface ClefResult {
  answers: Record<string, ClefAnswer>;
  inputTokens: number;
  /** The model that answered (the fallback, if the first one failed). */
  modelId: string;
  /** AI Gateway log id, when the gateway sent one. */
  logId?: string;
}

export interface ClefOptions {
  /** Defaults to clef-flash. */
  model?: ClefModelId;
  /** AI Gateway id. Defaults to createAI's ("default"). */
  gatewayId?: string;
  /** Cancels the call (both models). The timeouts below apply either way. */
  abortSignal?: AbortSignal;
  /** Per model attempt; a timed-out attempt moves on to the fallback. Default CLEF_ATTEMPT_TIMEOUT_MS. */
  attemptTimeoutMs?: number;
  /** Whole call, fallback included; then it aborts. Default CLEF_TIMEOUT_MS. */
  timeoutMs?: number;
}

/**
 * Clef answers in 200-700 ms. A stalled call would otherwise hold up the
 * turn the routing check sits in front of. Each model attempt gets
 * CLEF_ATTEMPT_TIMEOUT_MS, so a hung clef-flash still leaves time for full
 * Clef; CLEF_TIMEOUT_MS caps the whole call. Both waits end on this side of
 * the RPC stub (adaptBindingForCreateAI); the binding call itself can't be
 * cancelled, so a late answer is dropped.
 */
export const CLEF_ATTEMPT_TIMEOUT_MS = 4_000;
/** Clef answers are a few hundred bytes of JSON. */
const CLEF_MAX_RESPONSE_BYTES = 1_000_000;
export const CLEF_TIMEOUT_MS = 9_000;

/**
 * One attempt, body included (Clef answers are small JSON, so it is read
 * here, inside the timer). A timed-out attempt cancels its body read and
 * rejects with a plain Error, not an AbortError, so createAI tries the
 * fallback model.
 */
function withAttemptTimeout(send: () => Promise<Response>, ms: number): Promise<Response> {
  const deadline = Date.now() + ms;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timedOut = false;
  const pending = send();
  const buffered = pending.then(async (res) => {
    if (!res.body) return res;
    reader = res.body.getReader();
    if (timedOut) {
      reader.cancel().catch(() => {});
      throw new Error("timed out");
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
      // A body that never ends must not outlive the attempt, even if it keeps the timer from running.
      if (bytes > CLEF_MAX_RESPONSE_BYTES || Date.now() > deadline) {
        reader.cancel().catch(() => {});
        throw new Error(bytes > CLEF_MAX_RESPONSE_BYTES ? "Clef answer too large" : `Clef attempt timed out after ${ms / 1000}s`);
      }
    }
    return new Response(new Blob(chunks as BlobPart[]), res);
  });
  buffered.catch(() => {}); // a late failure after the timeout is nobody's
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reader?.cancel().catch(() => {});
      reject(new Error(`Clef attempt timed out after ${ms / 1000}s`));
    }, ms);
  });
  return Promise.race([buffered, timeout]).finally(() => clearTimeout(timer));
}

export const CLEF_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
export const CLEF_MAX_IMAGES = 4;

/** The decision model for `model`, with the other Clef model as its fallback. */
export function clefDecisionModel(ai: Ai, opts: ClefOptions = {}) {
  const model = opts.model ?? CLEF_MODEL;
  const fallback = model === CLEF_FLASH ? CLEF_FULL : CLEF_FLASH;
  // adaptBindingForCreateAI: env.AI is an RPC stub; an AbortSignal can't
  // cross it and method lookups on it are remote calls.
  const attemptMs = opts.attemptTimeoutMs ?? CLEF_ATTEMPT_TIMEOUT_MS;
  const binding = adaptBindingForCreateAI(ai, (send) => withAttemptTimeout(send, attemptMs));
  const provider = createAI({ binding, ...(opts.gatewayId ? { id: opts.gatewayId } : {}) });
  return provider.decision(model, { fallback: [fallback] });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Strip a `data:<type>;base64,` prefix; the AI SDK wants the bare base64. */
function base64Of(data: string): string {
  const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
  return comma >= 0 ? data.slice(comma + 1) : data;
}

export async function runClef(ai: Ai, req: ClefRequest, opts: ClefOptions = {}): Promise<ClefResult> {
  const images: Experimental_DecisionStatePart[] = (req.images ?? []).map((img) => ({ type: "file", mediaType: img.mediaType, data: base64Of(img.data) }));
  const statePart: Experimental_DecisionStatePart = typeof req.state === "string" ? { type: "text", text: req.state } : { type: "json", value: req.state as never };
  const timeoutMs = opts.timeoutMs ?? CLEF_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const result = await decide({
    model: clefDecisionModel(ai, opts),
    state: images.length ? [...images, statePart] : [statePart],
    questions: req.questions,
    // The fallback model is the retry. AI SDK retries (with backoff) would
    // add seconds to the image routing check, which sits in front of a turn.
    maxRetries: 0,
    abortSignal: opts.abortSignal ? AbortSignal.any([opts.abortSignal, timeout]) : timeout,
  }).catch((error: unknown) => {
    // The whole-call timeout, not the caller: say so instead of "Request aborted".
    if (timeout.aborted && !opts.abortSignal?.aborted) throw new Error(`Clef timed out after ${timeoutMs / 1000}s`, { cause: error });
    throw error;
  });
  // The AI SDK validates the answers; the Clef extras are provider metadata, so check them here.
  const meta = asRecord(result.providerMetadata?.cloudflare);
  const extras = asRecord(meta.answers);
  const answers: Record<string, ClefAnswer> = {};
  for (const [id, a] of Object.entries(result.answers as Record<string, ClefAnswer>)) {
    const extra = asRecord(extras[id]);
    const confidence = typeof extra.confidence === "number" && Number.isFinite(extra.confidence) ? { confidence: extra.confidence } : {};
    const legend = typeof extra.legend === "object" && extra.legend !== null && !Array.isArray(extra.legend) ? { legend: extra.legend as Record<string, unknown> } : {};
    if (a.type === "boolean") answers[id] = { type: "boolean", probability: a.probability };
    else if (a.type === "choice") answers[id] = { ...a, ...confidence };
    else answers[id] = { ...a, ...confidence, ...legend };
  }
  return {
    answers,
    inputTokens: result.usage?.inputTokens ?? 0,
    modelId: result.response.modelId,
    ...(typeof meta.logId === "string" ? { logId: meta.logId } : {}),
  };
}

/** Minimum P(edit) to send an image message to Replicate instead of the model. */
export const EDIT_INTENT_THRESHOLD = 0.6;

/**
 * Does this message ask to edit / make an image (Replicate), or for an
 * answer (the session model)? Text-only check: ~190 tokens, ~150 ms.
 * `context` says which image is in play. Falls back to "ask" if both Clef
 * models fail: a text answer is the safer miss than an unwanted image edit.
 * The caller's abort (`opts.abortSignal`) is rethrown, not swallowed: a
 * caller that passes one must catch it.
 */
export async function classifyImageIntent(
  ai: Ai | undefined,
  message: string,
  context: string,
  opts: Omit<ClefOptions, "model"> = {},
): Promise<{ intent: "edit" | "ask"; pEdit: number | null }> {
  if (!ai) return { intent: "ask", pEdit: null };
  try {
    const { answers } = await runClef(ai, { state: { user_message: message, context }, questions: IMAGE_INTENT_QUESTIONS }, opts);
    const a = answers.intent;
    if (a?.type !== "choice" || !a.probabilities) throw new Error("Clef answered the intent question without probabilities");
    const pEdit = a.probabilities.edit;
    if (typeof pEdit !== "number" || !Number.isFinite(pEdit)) throw new Error("Clef answered the intent question without P(edit)");
    return { intent: pEdit >= EDIT_INTENT_THRESHOLD ? "edit" : "ask", pEdit };
  } catch (err) {
    if (opts.abortSignal?.aborted) throw err; // stopped by the caller, not a Clef failure
    log("warn", "clef intent check failed; answering in text", { error: err instanceof Error ? err.message : String(err) });
    return { intent: "ask", pEdit: null };
  }
}

/** The routing question. ADR 0003 has the threshold check behind EDIT_INTENT_THRESHOLD. */
export const IMAGE_INTENT_QUESTIONS: Record<string, ClefQuestion> = {
  intent: {
    type: "choice",
    instructions: "What does the user want done with the image?",
    criteria: {
      edit: "Change, edit, restyle, extend or make a new version of the image: the answer is an image.",
      ask: "A question about the image, a description, analysis, or anything else answered in text.",
    },
  },
};
