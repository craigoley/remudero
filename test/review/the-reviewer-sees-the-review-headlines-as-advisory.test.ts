import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildReviewPrompt, parseReviewerVerdicts, reviewerVerdictContract } from "#src/lib/review.js";

const promptInput = {
  task: { id: "W1-T13769", acceptance: [{ claim: "advisory headlines appear in the review prompt", proof: "grep: advisory headlines" }] },
  prUrl: "https://github.com/acme/remudero/pull/1",
  owner: "acme",
  repo: "remudero",
  headSha: "a".repeat(40),
  evidencePath: "/input.json",
  proofEvidencePath: "/proofs.json",
};
const heading = "ADVISORY REVIEW CHECKS FROM THE PROJECT RULES:";

test("W1-T13769 criterion 1: the reviewer prompt lists all eight REVIEW headlines under the advisory heading", () => {
  const prompt = buildReviewPrompt(promptInput);
  const section = prompt.split("\n\n").find((paragraph) => paragraph.startsWith(`${heading}\n`));
  assert.ok(section, "the advisory section is present");
  assert.deepEqual(section.split("\n").filter((line) => line.startsWith("- ")), [
    "- A deps object that supplies some fakes leaves every other seam on its real default. Relaxing a guard can then fire a previously-dead default, in a file the diff never touched.",
    "- Never add an advisory ignore, scanner exclusion or gate loosening without the operator's explicit yes. Before you push to another session's PR, read all its comments.",
    "- Make a ledger line carry the reason from the decision that produced its outcome.",
    "- When a gate reads the ledger for a record the same function writes, check the write order before you believe the gate's stated reason.",
    "- A bound that fires on a healthy condition is this repo's recurring defect. Before you tune the number, check the population it is meant to separate has ever been observed.",
    "- (g) Before you remove an access path, prove the replacement from a new session. An existing connection is not evidence.",
    "- Treat a `catch` that returns a success-shaped literal as a claim: name what it collapses. Where remedies differ, return a third value the caller sees.",
    "- Read re-entrancy from `process.env`, not an injected `env` argument — a spawn writes a child's environment and cannot reach a parameter.",
  ]);
});

test("W1-T13769 criterion 2: advisory findings leave the verdict contract and verdicts unchanged", () => {
  // SHA-256 of reviewerVerdictContract(2) on the base before the advisory block.
  const contract = reviewerVerdictContract(2);
  assert.equal(createHash("sha256").update(contract).digest("hex"),
    "ab3cff8c9f6d624fe6ab13b871a7d4f158eed1d4eb8db2e5f4de3a63086a32ae");

  const verdicts = "REVIEW_VERDICT 1: PASS\nREVIEW_VERDICT 2: FAIL (c) a previously working caller now throws";
  const finding = `REVIEW_FINDING ${JSON.stringify({
    criterion: 1,
    category: "correctness",
    severity: "low",
    mechanism: "the ledger records the outcome without the reason",
    remedy: "record the reason from the decision",
    anchor: { path: "src/decision.ts", line: 12, kind: "changed" },
  })}`;
  assert.deepEqual(parseReviewerVerdicts(`${verdicts}\n${finding}`, 2), [true, false]);

  const prompt = buildReviewPrompt(promptInput);
  assert.match(prompt, /Record evidenced issues from these checks only as REVIEW_FINDING records\./);
  assert.match(prompt, /A finding from these checks alone must never change a REVIEW_VERDICT\./);
});
