import { describe, expect, it } from "vitest";
import { fakeClef } from "./helpers/fake-clef";
import {
  quickActionBlockReason,
  triageUrls,
  type JevAi,
} from "../src/browser/web-fetch";

describe("triageUrls", () => {
  const failingAi = {
    run: () => {
      throw new Error("jev down");
    },
  } as unknown as JevAi;

  it("returns null (caller falls back) when Clef is unavailable", async () => {
    const result = await triageUrls(failingAi, "query", [
      { url: "https://a.com", title: "A" },
      { url: "https://b.com", title: "B" },
    ]);
    expect(result).toBeNull();
  });

  it("maps indexed probabilities back to URLs, sorted best-first", async () => {
    const { ai, calls } = fakeClef({
      best_source: {
        type: "choice",
        choice: "1",
        confidence: 0.9,
        probabilities: { "0": 0.25, "1": 0.75 },
      },
    });

    const result = await triageUrls(ai as unknown as JevAi, "what is X", [
      { url: "https://a.com", title: "A" },
      { url: "https://b.com", title: "B", snippet: "about X" },
    ], { gatewayId: "gw-1" });
    expect(result).not.toBeNull();
    expect(result?.picked).toBe("https://b.com");
    expect(result?.ranking[0].probability).toBe(0.75);
    expect(result?.ranking[1].url).toBe("https://a.com");
    // Full Clef for triage (clef-flash is its fallback), on the session's gateway.
    expect(calls[0]!.model).toBe("@cf/cloudflare/clef");
    expect(calls[0]!.inputs.model).toBe("clef");
    expect(calls[0]!.options.gateway?.id).toBe("gw-1");
    expect(calls[0]!.inputs.state.candidates[0]).toEqual({ url: "https://a.com", title: "A" });
  });

  it("a stopped tool call ends as an abort, not a Clef outage", async () => {
    const { ai } = fakeClef(() => new Promise<never>(() => {}));
    const controller = new AbortController();
    const pending = triageUrls(ai as unknown as JevAi, "q", [{ url: "https://a.com" }, { url: "https://b.com" }], { abortSignal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toThrow(/abort/i);
  });

  it("returns null when Clef answers without probabilities", async () => {
    const { ai } = fakeClef({ best_source: { type: "choice", choice: "1" } });
    expect(await triageUrls(ai as unknown as JevAi, "q", [{ url: "https://a.com" }, { url: "https://b.com" }])).toBeNull();
  });
});

describe("quickActionBlockReason", () => {
  it("flags a 4xx/5xx target status", () => {
    expect(quickActionBlockReason({ status: 403, headers: {} })).toBe("site answered HTTP 403");
    expect(quickActionBlockReason({ status: 503 })).toBe("site answered HTTP 503");
  });

  it("flags cf-mitigated in any case, ahead of the status", () => {
    expect(quickActionBlockReason({ status: 403, headers: { "cf-mitigated": "challenge" } })).toBe("cf-mitigated: challenge");
    expect(quickActionBlockReason({ status: 200, headers: { "CF-Mitigated": "challenge" } })).toBe("cf-mitigated: challenge");
  });

  it("passes a 2xx/3xx status and missing or malformed meta", () => {
    expect(quickActionBlockReason({ status: 200, headers: { server: "cloudflare" } })).toBeNull();
    expect(quickActionBlockReason({ status: 304 })).toBeNull();
    expect(quickActionBlockReason(undefined)).toBeNull();
    expect(quickActionBlockReason("nope")).toBeNull();
    expect(quickActionBlockReason({ status: "403", headers: null })).toBeNull();
  });
});
