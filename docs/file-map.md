# File Map

Source layout. `src/index.ts` is the entry point; everything else hangs off the DOs it routes to.

## Entry & routing

- `src/index.ts` — Worker router (Hono), all HTTP routes, auth middleware, session fork, admin routes
- `src/auth.ts` — Cloudflare Access JWT verification, user allowlist check, admin guard
- `src/rpc.ts` — JSON-RPC API surface
- `src/share.ts` — session sharing (tokens, permissions, cookies)
- `src/onboarding.ts` — guided passkey and secrets setup

## Agent core

- `src/coding-agent.ts` — per-session agent DO: prompts + queue, workspace, git, cron, goals, watchdog, attachments, snapshots, SSE/WS. **Contains the system prompt.**
- `src/agent-base.ts` — `DodoAgentBase extends Agent` (agents SDK): SDK fibers (`startFiber` / `onFiberRecovered`), `_think_config` table, `migrateLegacyFiberTable` for pre-0.28 sessions
- `src/session-lifecycle.ts` — prompt lifecycle (start, queue, abort, busy handling) driven by fibers
- `src/pi/engine.ts` — PiEngine: the agent loop on `@earendil-works/pi-durable` (Harness on DO SQLite, `pi_` tables), prompt ↔ submission map, transcript view, `piUnansweredMessage`. See `docs/adr/0002-pi-durable-foundation.md`
- `src/pi/live-bridge.ts` — LiveBridge: renders the turn's `Conversation.watch()` view (entries + `pi.live`) as Dodo SSE events, and `PiTurnProgress` snapshots for the turn stall guard
- `src/pi/models.ts` — Dodo gateways as a pi-ai `openai-completions` provider; Anthropic on AI Gateway (and `@cf/` with `WORKERS_AI_VIA_BINDING`, run path) as a createAI provider (`cloudflare`)
- `src/cloudflare-ai.ts` — when the `AI` binding can stand in for the configured AI Gateway URL (`bindingGatewayId`), gateway log metadata, 429 wait on binding calls (main session only; subagents rely on the AI SDK's own 429 retries). Used by the createAI leg in `src/pi/models.ts` and `src/subagent-runner.ts`, and by `src/clef.ts` (Clef decision calls)
- `src/pi/tools.ts` — adapts AI SDK `tool()` objects to durable pi tools; `REPLAY_SAFE_TOOLS`
- `src/pi/loop-guard.ts` — repeated-tool-call detection as a pi hook
- `src/think-history.ts` / `src/transcript.ts` — read-only reader for pre-pi (Think-era) history, migrated lazily on the next prompt
- `src/agentic.ts` — LLM provider construction (`buildProvider`), tool composition (`buildToolsForThink`, name kept for history), git tools, `set_goal_status`
- `src/tools/workspace-tools.ts` — read / write / edit / grep / find tools on the session workspace
- `src/tools/execute-tool.ts` — codemode `execute` (sandboxed JS in a Dynamic Worker; `withJsonSafeBytes` for binary data)
- `src/tools/shell.ts` / `src/tools/shell-patch.ts` — busybox-style shell (just-bash on `@cloudflare/computer`), patched so redirects write raw bytes
- `src/tools/image-check.ts` / `src/clef.ts` — Clef decision models: `image_check`, image edit-vs-answer routing (ADR 0003)
- `src/browser/session-browser.ts` — one SDK `Browser` per session + `browser_execute`; Live View
- `src/browser/web-fetch.ts` — `browser_markdown` / `browser_triage` (SDK `web_fetch` tool from `agents/webfetch/ai-sdk`, Clef page checks)
- `src/browser/page-source.ts` — the `browser_markdown` page source: SDK direct fetch, page cache, Browser Run fallback when blocked or JS-rendered
- `src/tools/kitebuild.ts` — `ci_run`: verify a pushed branch in Kitebuild (enabled by `KITEBUILD_*` config)
- `src/explore-agent.ts` / `src/task-agent.ts` / `src/subagent-runner.ts` — `explore` and `task` subagents (in-process or facet DOs)
- `src/typecheck.ts` — in-isolate `tsc --noEmit` tool
- `src/session-model-override.ts` — per-session `model` / `exploreModel` / `taskModel` override (prompt body or `PUT /session/:id/model-override` → metadata → session + facet config)
- `src/session-goal.ts` — goal helpers + types. See `docs/session-goals.md`
- `src/watchdog.ts` — stall detection for long prompts. See `docs/session-watchdog.md`
- `src/turn-stall-guard.ts` — built-in: fails a turn with no progress for 15 min (30 min while a tool runs), setup steps included. `TURN_STALL_SECONDS` / `TURN_STALL_TOOL_SECONDS`. See `docs/session-watchdog.md`
- `src/chat-monitor-agent.ts` — polls a Google Chat space and forwards messages into a session
- `src/presence.ts` — WebSocket presence tracking
- `src/autopilot.ts` — self-diagnose loop: `buildDiagnoseGoal`, `buildSupervisorGoal`, owner resolution
- `src/cloudflare-logs.ts` — Workers Observability wrapper for admin self-introspection

## Per-user / global state

- `src/user-control.ts` — per-user DO (config, sessions, memory, tasks, skills, key envelope, encrypted secrets, fork snapshots)
- `src/shared-index.ts` — global singleton DO (user allowlist, host allowlist, models cache, session shares/permissions)
- `src/crypto.ts` — hybrid envelope encryption (PBKDF2 + HKDF + AES-GCM) for per-user secrets
- `src/rate-limit.ts` — per-user rate limiting
- `src/model-deprecations.ts` — Workers AI models removed on 2026-11-15 and their replacements. Saved config, session overrides, persisted session configs and per-call subagent `model` args are remapped on read; the picker hides them (`pickerModels` in shared-index)
- `src/model-budget.ts` / `src/model-budget-fetch.ts` — shared per-model Workers AI request budget (book lives in the SharedIndex DO). Main turns and explore/task subagents take a slot before each model request; subagents leave a 25% reserve for main turns and back off after a 429. Override caps with `MODEL_RPM_LIMITS`; inspect with `GET /api/admin/model-budget`

## Skills

- `src/skill-registry.ts` — Claude/OpenCode-compatible SKILL.md loader (parser, manifest renderer, workspace scanner, R2 asset helpers)
- `src/builtin-skills.ts` — built-in SKILL.md content shipped with Dodo

## Git, MCP, outbound

- `src/git.ts` — git helpers via @cloudflare/shell, multi-host token injection (GitHub + GitLab)
- `src/repos.ts` — known repository registry for orchestration
- `src/tools/session-tools.ts` — agent tools on its own session: `schedule_prompt` / `list_schedules` / `cancel_schedule` (cron jobs) and `request_user_input` (needs-input handoff)
- `src/completion-webhook.ts` — `callbackUrl` doorbell POSTed when a prompt finishes
- `src/mcp.ts` — MCP server exposing Dodo as 75 tools
- `src/mcp-codemode.ts` — code-mode MCP endpoint (2 tools, minimal context)
- `src/mcp-catalog.ts` — curated catalog of recommended MCP servers
- `src/mcp-oauth-provider.ts` — hub DO OAuth provider (`createMcpOAuthProvider`): agents' `DurableObjectOAuthClientProvider` plus an issuer pin written only on a code exchange. Step-up trusts the pin, not the SDK's token stamp (the SDK stamps pre-upgrade tokens with whatever AS its next auth() finds). No pin → no card until reconnect; the pin goes with the server's storage on removal
- `src/mcp-step-up.ts` — mid-session OAuth re-authorization for OAuth MCP servers (403 `insufficient_scope` step-up, failed refresh): the agents SDK (0.34+) parks the connection in `authenticating` and throws `MCPAuthorizationRequiredError`; the hub turns it into a marker; session raises a needs-input card with an **Approve access** button (card holds only server ids, `oauth: [{serverId, reason}]`, one entry per server, deduped with one notification per card; it survives cron/watchdog/goal prompts and drops a server when a later call to it, or a new `request_user_input`, finds the hub has no link waiting for it; the owner's browser fetches the link from `/api/mcp/oauth-servers`, so share viewers never see it). Link must be https (http only for a loopback link with a loopback grant issuer) and come from the same authorization server that issued the grant (Dodo's issuer pin from the last code exchange, `src/mcp-oauth-provider.ts`; grants without a pin, i.e. every grant from before it shipped, get no card until the server is reconnected). A park lives 10 min (link lifetime): an `expireStepUpPark` schedule (durable, so it also covers a hub restart) then calls `reconnectMcpServer` if the server still waits on that link. After a hub restart the waiting server has no tools until then (the SDK restores it as `authenticating`); a refused link is reconnected on the grant when one is left (after putting back a client a swapped authorization server switched), and only a parked (vetted) link is served by `/api/mcp/oauth-servers` or keeps a card up
- `src/outbound.ts` — AllowlistOutbound WorkerEntrypoint for gated sandbox fetch
- `src/notify.ts` — push notifications via ntfy.sh (per-user topic from encrypted secrets)

## Plumbing

- `src/sql-helpers.ts` — lightweight SQLite query helpers
- `src/health-check.ts` — health endpoint handler
- `src/logger.ts` — structured logging helpers
- `src/types.ts` — shared TypeScript types

## Tests & UI

- `test/` — ~100 test files on vitest-pool-workers (real workerd + Durable Objects); models mocked via `test/helpers/pi-models-mock.ts`
- `public/index.html` — three-panel web UI (mobile-responsive)
- `public/docs.html` — architecture documentation page
- `public/howto.html` — task-oriented how-to guides
- `clients/pi/` — pi extension: attach a terminal pi to a Dodo session over SSE + the HTTP API (`/dodo`)
