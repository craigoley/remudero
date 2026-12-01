/**
 * W1-T15530 — the implement prompt names what the reviewer checks: the producer of every new input, preserved
 * behaviour, and the counterexample rule. The text comes from review.ts, the same constants the review prompt renders.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Task } from "#src/lib/plan.js";
import { buildPromptManifest } from "#src/lib/prompt-manifest.js";
import { implementPromptParts, renderImplementPromptWithParts, reviewerRubricPart } from "#src/lib/prompt-render.js";
import { extractContext, lintPrompt } from "#src/lib/provenance.js";
import {
  COUNTEREXAMPLE_PRODUCER_RULE, REVIEW_PRESERVATION_LINES, REVIEW_PRODUCER_TRACE_LINES, buildReviewPrompt,
  reviewerVerdictContract,
} from "#src/lib/review.js";

function task(): Task {
  return { id: "W1-T990530", title: "a fixture task", repo: "remudero", depends_on: [], type: "implement", verify: "auto",
    risk: "medium", status: "queued", attempts: 0, acceptance: [{ claim: "a claim", proof: "grep: x in src/lib/x.ts" }] } as unknown as Task;
}

test("W1-T15530 criterion 1: the implement prompt carries the reviewer's producer, preservation and counterexample rules inside CONTEXT", () => {
  const { prompt } = renderImplementPromptWithParts(task(), "OBSERVED: recon [src: recon#W1-T990530]", "RUN-1");
  const context = extractContext(prompt).join("\n");
  assert.ok(context.includes(COUNTEREXAMPLE_PRODUCER_RULE), "the counterexample rule, verbatim");
  for (const line of REVIEW_PRODUCER_TRACE_LINES) assert.ok(context.includes(line), `producer trace: ${line}`);
  for (const line of REVIEW_PRESERVATION_LINES) assert.ok(context.includes(line), `preservation: ${line}`);
  assert.ok(context.includes(reviewerRubricPart()), "the whole part sits inside CONTEXT");
  assert.ok(prompt.indexOf(reviewerRubricPart()) < prompt.indexOf("# TASK"));
  assert.deepEqual(lintPrompt(prompt).violations, [], "every rubric claim is cited");

  // The same constants are what the reviewer is told: shared, not copied.
  const review = buildReviewPrompt({ task: { id: "W1-T1", acceptance: [{ claim: "c", proof: "unit test: t" }] },
    prUrl: "https://github.com/acme/r/pull/1", owner: "acme", repo: "r", headSha: "a".repeat(40) });
  assert.ok(review.includes(`5. ${REVIEW_PRODUCER_TRACE_LINES[0]}`));
  for (const line of REVIEW_PRODUCER_TRACE_LINES.slice(1)) assert.ok(review.includes(`   ${line}`), line);
  assert.ok(reviewerVerdictContract(1).includes(REVIEW_PRESERVATION_LINES.join("\n")), "the verdict contract's (c) class");
  assert.ok(review.includes(COUNTEREXAMPLE_PRODUCER_RULE));
});

test("W1-T15530 criterion 2: the reviewer_rubric part is in the prompt manifest", () => {
  const parts = implementPromptParts(task(), "recon text", "RUN-1");
  const names = parts.map((p) => p.name);
  assert.equal(names[names.indexOf("rule_headlines") + 1], "reviewer_rubric", "after the stable headline prefix");
  const row = buildPromptManifest(parts).find((r) => r.name === "reviewer_rubric");
  assert.equal(row?.present, true);
  assert.equal(row?.bytes, Buffer.byteLength(reviewerRubricPart(), "utf8"));
  const { parts: rendered } = renderImplementPromptWithParts(task(), "recon text", "RUN-1");
  assert.deepEqual(rendered.find((p) => p.name === "reviewer_rubric"), { name: "reviewer_rubric", value: reviewerRubricPart() });
});
