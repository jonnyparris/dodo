# ADR 0003: Clef decision models for cheap checks

Status: accepted (2026-10). Amended 2026-12: calls go through `createAI(...).decision()`.

## Context

Clef (`@cf/cloudflare/clef`, `clef-omni`, `clef-flash`) are Cloudflare's
decision models on Workers AI
([blog](https://blog.cloudflare.com/clef-faster-cheaper-multimodal/)). They
don't write text. They take a state (text, JSON, images) and a schema of typed
questions (yes/no, choice, score) and return a calibrated probability for
every answer, in ~150-350 ms. Clef-flash costs $0.038 per M input tokens.
They speak the same API as `typesafe/jev`, plus a required `model` field.

Before this, Dodo had three gaps:

- A model without vision got `[Image uploaded: x — this model cannot process images]`, and nothing else.
- On a model without vision, every image message became a Replicate edit, even "what colour is this?". So did every message after a generated image, even "thanks!".
- `browser_markdown` used `typesafe/jev` for page checks and URL triage.

## Decision

| Use | Model | Why |
|---|---|---|
| `image_check` tool: yes/no, choice, score questions about this session's attachments, screenshots, or workspace images | clef-flash | Cheapest. A 64 px check is ~350 tokens. |
| Edit vs ask routing for image messages on text-only models | clef-flash, text only (~190 tokens) | Edit when P(edit) ≥ 0.6. Clef errors fall back to ask, because a text answer is a safer miss than an unwanted edit. |
| `browser_markdown` "does this page answer the query" | clef-flash | Pages are capped at 18k chars, which fits its 24k context. |
| `browser_markdown` URL triage | clef | Retrieval-style pick, where flash trails (BRIGHT 39 vs 46). The state is tiny, so the price gap doesn't matter. |

Each call falls back to the other Clef model (clef-flash → clef, clef → clef-flash) before it gives up.

- A model without vision now has uploaded images stored like any attachment (shown in the chat). It is told the URL and how to call `image_check`.
- Vision models skip the routing check and still get `image_check`, which keeps screenshot checks out of their context.
- `image_check` only resolves URLs present in this session's `message_attachments`, or workspace files.

## Client: `experimental_decide` + `createAI(...).decision()` (2026-12)

Since agents 0.35.1, `src/clef.ts` calls Clef through the AI SDK's
`experimental_decide` with `createAI({ binding }).decision(model, { fallback })`
(the binding wrapped by `adaptBindingForCreateAI`, because `env.AI` is an RPC
stub). It replaced a hand-built `env.AI.run` body. What changed:

- **Fallback.** A failed clef-flash call (error, 429, unreadable answer, or
  no answer within 4 s: `CLEF_ATTEMPT_TIMEOUT_MS`, set through
  `adaptBindingForCreateAI`'s retry hook) is retried once on full Clef, and
  the other way round. The whole call is capped at 9 s (`CLEF_TIMEOUT_MS`),
  and the caller's abort signal ends it at once. Before, the routing
  check answered "ask" at the first failure. `maxRetries: 0`: the fallback is
  the retry, and AI SDK backoff would delay the turn the routing check sits
  in front of.
- **AI Gateway logs.** Every call goes through the session's AI Gateway (the
  one `bindingGatewayId` finds for the config), or createAI's `default`
  gateway when there is none. Each call gets a log id. The raw calls had no
  gateway and no log.
- **Checks before the request.** Empty instructions, a GIF, more than 4
  images or an image URL now throw instead of being sent. `image_check`
  still refuses non-PNG/JPEG/WebP itself, with a clearer error.
- **Answer shape.** A yes/no answer is `{ type: "boolean", probability }`
  (Clef's `noul`). `confidence` (choice, score) and `legend` (score) come from
  `providerMetadata.cloudflare.answers` and may be missing.
  `image_check` output: yes_no `{ yes }`; choice `{ answer, confidence?, top }`;
  score `{ score, confidence?, top, legend? }`, where `top` is the five most likely
  options (score: level indices). `browser_markdown`'s verdict is unchanged
  (`hasAnswer`).

Both APIs are experimental and may change in a minor release. Read the agents
and ai changelogs on every bump; `test/clef-image-unit.test.ts` checks the wire.

**Threshold re-check (2026-12-10).** 24 labelled messages (12 edit, 12 ask,
both contexts, `bench/clef-intent.mjs`) through `createAI(...).decision()` on the REST leg. clef-flash:
every edit ≥ 0.979, every ask ≤ 0.193 (highest: "perfect, that's great"
after a generated image). Full Clef: edits ≥ 0.982, asks ≤ 0.228. No errors
at any threshold from 0.3 to 0.9 on either model, so 0.6 stays: it sits in the
middle of the gap, and full Clef (the fallback) is calibrated the same way.
Latency 200-670 ms per call, including the laptop round trip.

## Not done

- clef-omni (audio, video): nothing in Dodo takes audio or video yet.
- Clef as a cheap "is the goal met?" judge for the goal loop. That is worth trying next, but it needs eval data first.
