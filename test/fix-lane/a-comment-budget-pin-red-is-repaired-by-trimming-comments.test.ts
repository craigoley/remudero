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
    "✖ test at test/fix-lane/compress-src-lib-main-health-rung-ts.test.ts:45:3",
    "AssertionError [ERR_ASSERTION]: comment bytes must decrease; rewrapping alone is insufficient",
  ].join("\n"));

  assert.match(prompt, /COMMENT COMPRESSION PIN: shorten or remove comments in src\/lib\/main-health-rung\.ts; never change executable tokens\./);
  assert.match(prompt, /executable tokens/);
});

test("W1-T16036 criterion 1 class: spec-reporter CLI pin names its source and unknown encodings name no invented path", () => {
  const cliPrompt = render([
    "✖ test at test/review/compress-src-cli-commands-review-ts.test.ts:49:3",
    "AssertionError [ERR_ASSERTION]: comment bytes must decrease; rewrapping alone is insufficient",
  ].join("\n"));
  assert.match(cliPrompt, /COMMENT COMPRESSION PIN: shorten or remove comments in src\/cli\/commands\/review\.ts; never change executable tokens\./);

  const unknownPrompt = render([
    "✖ test at test/review/compress-generated-review-ts.test.ts:49:3",
    "AssertionError [ERR_ASSERTION]: comment bytes must decrease; rewrapping alone is insufficient",
  ].join("\n"));
  assert.doesNotMatch(unknownPrompt, /COMMENT COMPRESSION PIN/);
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
