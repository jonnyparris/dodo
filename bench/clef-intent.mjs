// Re-check EDIT_INTENT_THRESHOLD (src/clef.ts) through createAI(...).decision()
// on the REST leg, with both Clef models. ADR 0003 has the 2026-12-10 result.
//
//   CF_ACCOUNT_ID=<id> CF_API_TOKEN=$(npx wrangler auth token | tail -1) node bench/clef-intent.mjs
//
// QUESTIONS is a copy of IMAGE_INTENT_QUESTIONS in src/clef.ts (that module
// needs workerd types): keep them in step.
import { experimental_decide as decide } from "ai";
import { createAI } from "agents/models/ai-sdk";

const QUESTIONS = {
  intent: {
    type: "choice",
    instructions: "What does the user want done with the image?",
    criteria: {
      edit: "Change, edit, restyle, extend or make a new version of the image: the answer is an image.",
      ask: "A question about the image, a description, analysis, or anything else answered in text.",
    },
  },
};
const ATTACHED = "The user attached 1 image(s) to this message.";
const GENERATED = "The assistant's previous message was an image it generated.";
// [label, message, context]
const CASES = [
  ["edit", "make the sky purple", ATTACHED],
  ["edit", "remove the person on the left", ATTACHED],
  ["edit", "turn this into a watercolour painting", ATTACHED],
  ["edit", "add a hat to the dog", ATTACHED],
  ["edit", "make it look like it was taken at night", ATTACHED],
  ["edit", "crop it to a square and brighten it", ATTACHED],
  ["edit", "can you make the background transparent?", ATTACHED],
  ["edit", "now make it blue", GENERATED],
  ["edit", "same but with a cat instead", GENERATED],
  ["edit", "try again, more realistic", GENERATED],
  ["edit", "zoom out a bit and show the whole building", GENERATED],
  ["edit", "make 3 variations of this", ATTACHED],
  ["ask", "what colour is the car?", ATTACHED],
  ["ask", "what does this error message say?", ATTACHED],
  ["ask", "is this a good photo for my LinkedIn?", ATTACHED],
  ["ask", "describe this image", ATTACHED],
  ["ask", "how many people are in this?", ATTACHED],
  ["ask", "can you read the text in this screenshot and fix the bug?", ATTACHED],
  ["ask", "what font is this?", ATTACHED],
  ["ask", "thanks!", GENERATED],
  ["ask", "perfect, that's great", GENERATED],
  ["ask", "what model made this?", GENERATED],
  ["ask", "now write me a caption for it", GENERATED],
  ["ask", "ok, back to the code: run the tests", GENERATED],
];

const ai = createAI({ accountId: process.env.CF_ACCOUNT_ID, apiToken: process.env.CF_API_TOKEN });
const out = [];
for (const model of ["@cf/cloudflare/clef-flash", "@cf/cloudflare/clef"]) {
  for (const [label, message, context] of CASES) {
    const t = Date.now();
    const row = { model: model.split("/").pop(), label, message, ctx: context === ATTACHED ? "attached" : "generated" };
    try {
      // One model at a time (no fallback): this measures each model's calibration.
      const r = await decide({ model: ai.decision(model), state: { user_message: message, context }, questions: QUESTIONS, maxRetries: 1, abortSignal: AbortSignal.timeout(15_000) });
      const p = r.answers.intent?.probabilities;
      if (typeof p?.edit !== "number") throw new Error("intent answered without P(edit)");
      out.push({ ...row, pEdit: p.edit, ms: Date.now() - t, gateway: r.providerMetadata?.cloudflare?.gateway });
    } catch (error) {
      out.push({ ...row, pEdit: null, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
for (const model of ["clef-flash", "clef"]) {
  const failed = out.filter((r) => r.model === model && r.pEdit === null);
  for (const r of failed) console.error(`${model} "${r.message}": ${r.error}`);
  if (failed.length) process.exitCode = 1;
  const rows = out.filter((r) => r.model === model && r.pEdit !== null);
  if (!rows.length) { console.log(`${model}: every case failed`); continue; }
  const edits = rows.filter((r) => r.label === "edit").map((r) => r.pEdit);
  const asks = rows.filter((r) => r.label === "ask").map((r) => r.pEdit);
  const errors = (th) => rows.filter((r) => (r.pEdit >= th) !== (r.label === "edit")).length;
  const fmt = (xs, f) => (xs.length ? f(...xs).toFixed(4) : "n/a");
  console.log(`${model}: min edit ${fmt(edits, Math.min)}, max ask ${fmt(asks, Math.max)}, errors at 0.6: ${errors(0.6)}/${rows.length + failed.length}, failed: ${failed.length}`);
}
if (process.argv.includes("--json")) console.log(JSON.stringify(out));
