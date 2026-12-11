import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it, vi } from "vitest";
import { CLEF_ATTEMPT_TIMEOUT_MS, CLEF_TIMEOUT_MS, classifyImageIntent, EDIT_INTENT_THRESHOLD, IMAGE_INTENT_QUESTIONS, runClef } from "../src/clef";
import { createImageCheckTool } from "../src/tools/image-check";
import type { Env } from "../src/types";
import { fakeClef } from "./helpers/fake-clef";

vi.mock("../src/agentic", async () => await import("./helpers/agentic-mock"));
vi.mock("../src/pi/models", async () => await import("./helpers/pi-models-mock"));

const RED = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeUlEQVR4nO3PQQkAMAzAwIqof2UTMxF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFj12qxUDxeFqrFAAAAABJRU5ErkJggg==";
const fakeAi = (answers: Record<string, unknown>) => fakeClef(answers);
const exec = (t: unknown, input: unknown) => (t as { execute: (i: unknown, o: unknown) => Promise<any> }).execute(input, { toolCallId: "t", messages: [] });

describe("image_check", () => {
  it("maps yes_no / choice / score to Clef and summarises answers", async () => {
    const { ai, calls } = fakeAi({
      colour: { type: "choice", choice: "red", probabilities: { red: 0.97, blue: 0.03 }, confidence: 0.92 },
      photo: { type: "noul", noul: 0.0466 },
      sharp: { type: "score", score: 1.6, legend: { "0": "blurry", "1": "ok", "2": "sharp" }, probabilities: { "0": 0.1, "1": 0.2, "2": 0.7 }, confidence: 0.5 },
    });
    const t = createImageCheckTool({ ai, resolveImage: async () => ({ mediaType: "image/png", dataUrl: `data:image/png;base64,${RED}` }) });
    const out = await exec(t, {
      images: ["dodo-attachment://x"],
      questions: [
        { id: "colour", kind: "choice", question: "Main colour?", options: ["red", "blue"] },
        { id: "photo", kind: "yes_no", question: "A photo?" },
        { id: "sharp", kind: "score", question: "How sharp?", levels: ["blurry", "ok", "sharp"] },
      ],
    });
    expect(out.answers).toEqual({
      colour: { answer: "red", confidence: 0.92, top: { red: 0.97, blue: 0.03 } },
      photo: { yes: 0.047 },
      sharp: { score: 1.6, confidence: 0.5, top: { "2": 0.7, "1": 0.2, "0": 0.1 }, legend: { "0": "blurry", "1": "ok", "2": "sharp" } },
    });
    // The wire createAI's decision model sends: clef-flash first, images as base64 + type.
    const { model, inputs: body, options } = calls[0]!;
    expect(model).toBe("@cf/cloudflare/clef-flash");
    expect(options.returnRawResponse).toBe(true);
    expect(body.model).toBe("clef-flash");
    expect(body.images).toEqual([{ base64: RED, content_type: "image/png" }]);
    expect(body.state).toBe("The attached image(s).");
    expect(body.questions.colour).toEqual({ type: "choice", instructions: "Main colour?", criteria: { red: "red", blue: "blue" } });
    expect(body.questions.photo).toEqual({ type: "noul", instructions: "A photo?" });
  });

  it("omits confidence and legend when Clef doesn't send them", async () => {
    const { ai } = fakeAi({
      colour: { type: "choice", choice: "red", probabilities: { red: 0.97, blue: 0.03 } },
      sharp: { type: "score", score: 2, probabilities: { "0": 0, "1": 0, "2": 1 } },
    });
    const t = createImageCheckTool({ ai, resolveImage: async () => ({ mediaType: "image/png", dataUrl: `data:image/png;base64,${RED}` }) });
    const out = await exec(t, {
      images: ["dodo-attachment://x"],
      questions: [
        { id: "colour", kind: "choice", question: "Main colour?", options: ["red", "blue"] },
        { id: "sharp", kind: "score", question: "How sharp?", levels: ["blurry", "ok", "sharp"] },
      ],
    });
    expect(out.answers).toEqual({ colour: { answer: "red", top: { red: 0.97, blue: 0.03 } }, sharp: { score: 2, top: { "2": 1, "0": 0, "1": 0 } } });
  });

  it("falls back to full Clef when clef-flash fails, on the configured gateway", async () => {
    const { ai, calls } = fakeClef((call) =>
      call.model === "@cf/cloudflare/clef-flash"
        ? new Response(JSON.stringify({ errors: [{ message: "capacity" }] }), { status: 503, headers: { "content-type": "application/json" } })
        : { photo: { type: "noul", noul: 0.9 } },
    );
    const t = createImageCheckTool({ ai, gatewayId: "gw-1", resolveImage: async () => ({ mediaType: "image/png", dataUrl: `data:image/png;base64,${RED}` }) });
    const out = await exec(t, { images: ["dodo-attachment://x"], questions: [{ id: "photo", kind: "yes_no", question: "A photo?" }] });
    expect(out.answers).toEqual({ photo: { yes: 0.9 } });
    expect(calls.map((c) => c.model)).toEqual(["@cf/cloudflare/clef-flash", "@cf/cloudflare/clef"]);
    expect(calls[1]!.inputs.model).toBe("clef");
    expect(calls.every((c) => c.options.gateway?.id === "gw-1")).toBe(true);
  });

  it("reports a Clef failure as a tool error", async () => {
    const { ai } = fakeClef(() => new Response("{}", { status: 500, headers: { "content-type": "application/json" } }));
    const t = createImageCheckTool({ ai, resolveImage: async () => ({ mediaType: "image/png", dataUrl: `data:image/png;base64,${RED}` }) });
    const out = await exec(t, { images: ["dodo-attachment://x"], questions: [{ id: "q", kind: "yes_no", question: "?" }] });
    expect(out.error).toMatch(/^Clef failed/);
  });

  it("refuses unresolvable or unsupported images before calling Clef", async () => {
    const { ai, calls } = fakeAi({});
    const t = createImageCheckTool({ ai, resolveImage: async (r) => (r === "gif" ? { mediaType: "image/gif", dataUrl: "data:image/gif;base64,AA" } : { error: "not an attachment of this session" }) });
    expect((await exec(t, { images: ["other"], questions: [{ id: "q", kind: "yes_no", question: "?" }] })).error).toContain("not an attachment");
    expect((await exec(t, { images: ["gif"], questions: [{ id: "q", kind: "yes_no", question: "?" }] })).error).toContain("not supported");
    expect(calls).toHaveLength(0);
  });
});

describe("classifyImageIntent", () => {
  it(`edit at P(edit) >= ${EDIT_INTENT_THRESHOLD}, otherwise ask; Clef failure means ask`, async () => {
    const edit = fakeAi({ intent: { type: "choice", choice: "edit", probabilities: { edit: 0.99, ask: 0.01 }, confidence: 0.95 } });
    expect((await classifyImageIntent(edit.ai, "make the sky purple", "attached")).intent).toBe("edit");
    const thanks = fakeAi({ intent: { type: "choice", choice: "ask", probabilities: { edit: 0.25, ask: 0.75 }, confidence: 0.24 } });
    expect((await classifyImageIntent(thanks.ai, "thanks!", "generated")).intent).toBe("ask");
    const broken = { run: vi.fn(async () => { throw new Error("down"); }) } as unknown as Ai;
    expect(await classifyImageIntent(broken, "make it blue", "attached")).toEqual({ intent: "ask", pEdit: null });
    // Both Clef models tried before giving up.
    expect((broken.run as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => c[0])).toEqual(["@cf/cloudflare/clef-flash", "@cf/cloudflare/clef"]);
    // The state is the JSON the routing question reads.
    expect(edit.calls[0]!.inputs.state).toEqual({ user_message: "make the sky purple", context: "attached" });
    // An answer without probabilities (or without P(edit)) is a failure (logged), not a silent "ask".
    const bare = fakeAi({ intent: { type: "choice", choice: "edit" } });
    expect(await classifyImageIntent(bare.ai, "make it blue", "attached")).toEqual({ intent: "ask", pEdit: null });
  });

  it("a hung attempt moves on to the fallback; a hung call gives up", async () => {
    const never = () => new Promise<never>(() => {});
    // clef-flash hangs, full Clef answers: the attempt timer moves it on.
    const flashHangs = fakeClef((call) => (call.model === "@cf/cloudflare/clef-flash" ? never() : { intent: { type: "choice", choice: "edit", probabilities: { edit: 0.99, ask: 0.01 } } }));
    let started = Date.now();
    expect(await classifyImageIntent(flashHangs.ai, "make it blue", "attached", { attemptTimeoutMs: 200 })).toEqual({ intent: "edit", pEdit: 0.99 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(flashHangs.calls.map((c) => c.model)).toEqual(["@cf/cloudflare/clef-flash", "@cf/cloudflare/clef"]);
    // Headers arrive, then the body stalls: still one attempt's time, and the read is cancelled.
    let cancelled = false;
    const bodyStalls = fakeClef((call) =>
      call.model === "@cf/cloudflare/clef-flash"
        ? new Response(new ReadableStream({ start() {}, cancel() { cancelled = true; } }), { headers: { "content-type": "application/json" } })
        : { intent: { type: "choice", choice: "ask", probabilities: { edit: 0.1, ask: 0.9 } } },
    );
    expect(await classifyImageIntent(bodyStalls.ai, "what is it?", "attached", { attemptTimeoutMs: 200 })).toEqual({ intent: "ask", pEdit: 0.1 });
    expect(bodyStalls.calls).toHaveLength(2);
    expect(cancelled).toBe(true);
    // The response arrives only after the attempt timed out: its body is cancelled, the fallback answers.
    let lateCancelled = false;
    const late = fakeClef((call) =>
      call.model === "@cf/cloudflare/clef-flash"
        ? new Promise<Response>((resolve) =>
            setTimeout(() => resolve(new Response(new ReadableStream({ start() {}, cancel() { lateCancelled = true; } }), { headers: { "content-type": "application/json" } })), 150),
          )
        : { intent: { type: "choice", choice: "ask", probabilities: { edit: 0.2, ask: 0.8 } } },
    );
    expect(await classifyImageIntent(late.ai, "what is it?", "attached", { attemptTimeoutMs: 50 })).toEqual({ intent: "ask", pEdit: 0.2 });
    await new Promise((r) => setTimeout(r, 200));
    expect(lateCancelled).toBe(true);
    // Both hang: the call's own timeout ends it, before both attempts would have.
    const hung = fakeClef(() => never());
    started = Date.now();
    await expect(runClef(hung.ai, { state: "x", questions: IMAGE_INTENT_QUESTIONS }, { attemptTimeoutMs: 5_000, timeoutMs: 100 })).rejects.toThrow("Clef timed out after 0.1s");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(hung.calls).toHaveLength(1);
  });

  it("defaults: 4s per attempt, 9s per call", () => {
    expect(CLEF_ATTEMPT_TIMEOUT_MS).toBe(4_000);
    expect(CLEF_TIMEOUT_MS).toBe(9_000);
  });

  it("classifyImageIntent rethrows the caller's abort", async () => {
    const hung = fakeClef(() => new Promise<never>(() => {}));
    const controller = new AbortController();
    const pending = classifyImageIntent(hung.ai, "make it blue", "attached", { abortSignal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow(/abort/i);
  });

  it("the caller's abort ends the call without trying the fallback", async () => {
    const hung = fakeClef(() => new Promise<never>(() => {}));
    const controller = new AbortController();
    const pending = runClef(hung.ai, { state: "x", questions: IMAGE_INTENT_QUESTIONS }, { abortSignal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow(/abort/i);
    expect(hung.calls).toHaveLength(1);
  });
});

describe("CodingAgent + Clef", () => {
  const typedEnv = env as unknown as Env;
  const inDO = runInDurableObject as unknown as <T>(stub: unknown, fn: (instance: any, state: DurableObjectState) => Promise<T>) => Promise<T>;
  const agent = async (id: string) => (await getAgentByName(typedEnv.CODING_AGENT as never, id)) as unknown;

  it("resolveImageRef only serves this session's attachments and workspace images", async () => {
    const id = crypto.randomUUID();
    await inDO(await agent(id), async (instance, state) => {
      const url = `data:image/png;base64,${RED}`;
      state.storage.sql.exec(
        "INSERT INTO message_attachments (message_id, media_type, url, size, source, name, created_at) VALUES ('m1', 'image/png', ?, 4, 'tool', NULL, 1)",
        url,
      );
      expect(await instance.resolveImageRef(url)).toEqual({ mediaType: "image/png", dataUrl: url });
      expect(await instance.resolveImageRef("dodo-attachment://someone-else/x.png")).toEqual({ error: "not an attachment of this session" });
      const bytes = Uint8Array.from(atob(RED), (ch) => ch.charCodeAt(0));
      await instance.workspace.writeFileBytes("/shots/a.png", bytes);
      expect((await instance.resolveImageRef("/shots/a.png")).mediaType).toBe("image/png");
      expect((await instance.resolveImageRef("/shots/a.gif")).error).toContain(".png");
    });
  });

  it("text-only model: Clef routes edits to Replicate and questions to the model; vision models skip Clef", async () => {
    const id = crypto.randomUUID();
    await inDO(await agent(id), async (instance) => {
      const img = [{ data: RED, mediaType: "image/png" }];
      const setModel = (model: string) => instance.configure({ ...(instance.getConfig() ?? {}), model });
      const edit = fakeAi({ intent: { type: "choice", choice: "edit", probabilities: { edit: 0.99, ask: 0.01 }, confidence: 0.95 } });
      const ask = fakeAi({ intent: { type: "choice", choice: "ask", probabilities: { edit: 0.02, ask: 0.98 }, confidence: 0.94 } });
      const realEnv = instance.env;
      try {
        setModel("@cf/qwen/qwen2.5-coder-32b-instruct");
        instance.env = { ...realEnv, AI: edit.ai };
        expect(await instance.imageEditTarget("make it purple", img)).toEqual(img);
        instance.env = { ...realEnv, AI: ask.ai };
        expect(await instance.imageEditTarget("what colour is this?", img)).toBeNull();
        // No image in play: no Clef call at all.
        expect(await instance.imageEditTarget("hello", undefined)).toBeNull();
        setModel("@cf/zai-org/glm-5.3-flash");
        const calls = ask.calls.length;
        expect(await instance.imageEditTarget("make it purple", img)).toBeNull();
        expect(ask.calls.length).toBe(calls);
      } finally {
        instance.env = realEnv;
      }
    });
  });

  it("text-only model: an uploaded image is stored and the model is told how to image_check it", async () => {
    const id = crypto.randomUUID();
    await inDO(await agent(id), async (instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES ('owner_email', 'dev@dodo.local', 1)");
      state.storage.sql.exec("INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES ('session_id', ?, 1)", id);
      instance.configure({ ...(instance.getConfig() ?? {}), model: "@cf/qwen/qwen2.5-coder-32b-instruct" });
      const { userMsg, userMsgId } = await instance.prepareUserTurn("what colour is it?", { images: [{ data: RED, mediaType: "image/png", name: "red.png" }] });
      const text = userMsg.parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("");
      expect(userMsg.parts.some((p: any) => p.type === "file")).toBe(false);
      expect(text).toContain("image_check");
      const rows = Array.from(state.storage.sql.exec("SELECT url, source, name FROM message_attachments WHERE message_id = ?", userMsgId));
      expect(rows).toHaveLength(1);
      expect(text).toContain(String(rows[0]!.url));
      const resolved = await instance.resolveImageRef(String(rows[0]!.url));
      expect(resolved, JSON.stringify({ url: rows[0]!.url, resolved })).toMatchObject({ mediaType: "image/png" });
    });
  });
});

describe("uiPartsToPiContent", () => {
  it("joins text-only parts into one string (gpt-oss / Qwen reject array content)", async () => {
    const { uiPartsToPiContent } = await import("../src/coding-agent");
    expect(uiPartsToPiContent([{ type: "text", text: "what colour?" }, { type: "text", text: "[Image attached: x]" }] as never)).toBe("what colour?\n\n[Image attached: x]");
    const withImage = uiPartsToPiContent([{ type: "text", text: "hi" }, { type: "file", mediaType: "image/png", url: `data:image/png;base64,${RED}` }] as never);
    expect(Array.isArray(withImage)).toBe(true);
  });
});
