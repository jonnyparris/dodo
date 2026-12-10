// A fake Workers AI binding for Clef calls made through createAI's decision
// model (src/clef.ts): `run(model, inputs, options)` with
// `returnRawResponse`, answered with Clef's raw JSON as a Response. Like
// workerd, it refuses an AbortSignal in the options (env.AI is an RPC stub).

export interface FakeClefCall {
  model: string;
  inputs: Record<string, any>;
  options: Record<string, any>;
}

type Answers = Record<string, unknown>;

/** `answers` per call: a map, or a function of the call (throw or return a Response to fail). */
export function fakeClef(answers: Answers | ((call: FakeClefCall) => Answers | Response | Promise<Answers | Response>)) {
  const calls: FakeClefCall[] = [];
  const run = async (model: string, inputs: Record<string, any>, options: Record<string, any> = {}) => {
    if (Object.values(options).some((v) => v instanceof AbortSignal)) throw new Error("AbortSignal serialization is not enabled.");
    const call = { model, inputs, options };
    calls.push(call);
    const out = typeof answers === "function" ? await answers(call) : answers;
    if (out instanceof Response) return out;
    return new Response(JSON.stringify({ model: inputs.model, answers: out, usage: { input_tokens: 300, output_tokens: 0 } }), {
      headers: { "content-type": "application/json", "cf-aig-log-id": "log-1" },
    });
  };
  return { ai: { run } as unknown as Ai, calls };
}
