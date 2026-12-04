import assert from "node:assert/strict";
import { test } from "node:test";
import { renderFixPrompt } from "#src/lib/prompt-render.js";

const task = { id: "W1-T16036", title: "comment compression", files: ["src/lib/prompt-render.ts"] };
const render = (logTail: string) => renderFixPrompt({
  task,
  round: 1,
  branch: "run-W1-T16036-1796405286714",
  evidence: { ciFailures: [{ name: "ci-shard (1/8)", logTail }] },
});

// W1-T16036 criterion 1 in test/fix-lane/a-comment-budget-pin-red-is-repaired-by-trimming-comments.test.ts
test("W1-T16036 criterion 1: a comment compression pin tells the worker to shorten comments in its source", () => {
  const prompt = render([
    "not ok 1 - compress-src-lib-main-health-rung-ts.test.ts",
    "AssertionError: comment bytes must decrease; rewrapping alone is insufficient",
    "at compressionPinBase(\"src/lib/main-health-rung.ts\", import.meta.url)",
  ].join("\n"));

  assert.match(prompt, /COMMENT COMPRESSION PIN: shorten or remove comments in src\/lib\/main-health-rung\.ts; never change executable tokens\./);
  assert.match(prompt, /executable tokens/);
});

// W1-T16036 criterion 2 in test/fix-lane/a-comment-budget-pin-red-is-repaired-by-trimming-comments.test.ts
test("W1-T16036 criterion 2: other reds keep the origin/main prompt bytes", () => {
  const ordinaryRed = render("AssertionError: expected selector result to match");
  const baselinePrompt = renderFixPrompt({
    task,
    round: 1,
    branch: "run-W1-T16036-1796405286714",
    evidence: { ciFailures: [{ name: "ci-shard (1/8)", logTail: "AssertionError: expected selector result to match" }] },
  });

  // Each CI fence gets a fresh random boundary token, so compare the rendered
  // prompt after removing only that transport nonce.
  const withoutFenceNonce = (prompt: string) => prompt.replace(/boundary="[^"]+"/g, 'boundary="<nonce>"');
  assert.equal(withoutFenceNonce(ordinaryRed), withoutFenceNonce(baselinePrompt));
  assert.doesNotMatch(ordinaryRed, /COMMENT COMPRESSION PIN/);
});
