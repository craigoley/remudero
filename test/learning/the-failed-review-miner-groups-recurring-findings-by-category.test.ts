/**
 * W1-T15531 — the failed-review miner groups recurring findings by their review.finding category. Posted reasons are
 * free prose and rarely share a classifier key, so before this only "prefix: text" reasons could recur.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildGather, failedReviewFeedbackForRuns, gatherRuns, mineFailedReviewReasonCandidates,
  mineFailedReviewReasonCandidatesFromFeedback, parseLedger, renderFailedReviewFeedback, reviewFindingCategoryKey,
  reviewReasonClassifierKey,
} from "#src/lib/retro.js";

const PR = (n: number) => `https://github.com/acme/r/pull/${n}`;
const row = (o: Record<string, unknown>) => JSON.stringify(o);
function posted(run: string, task: string, pr: number, head: string, reasons: string[], ts: string) {
  return [
    row({ ts, run_id: run, task_id: task, step: "run.start", type: "implement" }),
    row({ ts, run_id: run, task_id: task, step: "review.posted", state: "failure", pr_url: PR(pr), head_sha: head,
      unmet_criteria: ["a claim"], reasons, proof_exec: ["executed_fail"] }),
  ];
}
function finding(task: string, pr: number, head: string, category: string, mechanism: string) {
  return row({ ts: "2026-12-01T00:00:00.000Z", step: "review.finding", task_id: task, pr_url: PR(pr), head_sha: head,
    category, severity: "high", mechanism });
}

const LEDGER = [
  ...posted("R1", "W1-T901", 1, "aaa1", ["the new option is only set by the test"], "2026-12-01T00:01:00.000Z"),
  finding("W1-T901", 1, "aaa1", "unwired-input", "the option is read but no production caller sets it"),
  finding("W1-T901", 1, "aaa1", "unwired-input", "the flag defaults off in the CLI"),
  // A finding on an OLDER head of the same PR is not this review's finding.
  finding("W1-T901", 1, "old0", "edge-case", "a stale head's finding"),
  ...posted("R2", "W1-T902", 2, "bbb2", ["the field never reaches the writer"], "2026-12-01T00:02:00.000Z"),
  finding("W1-T902", 2, "bbb2", "unwired-input", "the field is populated only by the fixture"),
  // One task alone never earns a candidate.
  ...posted("R3", "W1-T903", 3, "ccc3", ["an edge"], "2026-12-01T00:03:00.000Z"),
  finding("W1-T903", 3, "ccc3", "edge-case", "a contrived input"),
].join("\n");

test("W1-T15531 criterion 1: a finding category seen on two independent tasks becomes one candidate naming its tasks and mechanisms", () => {
  const records = parseLedger(LEDGER);
  const feedback = failedReviewFeedbackForRuns(gatherRuns(records), records);
  assert.deepEqual(feedback.find((f) => f.taskId === "W1-T901")?.findings, [
    { category: "unwired-input", mechanism: "the option is read but no production caller sets it" },
    { category: "unwired-input", mechanism: "the flag defaults off in the CLI" },
  ], "only the findings recorded for the failed review's own PR head");

  const candidates = mineFailedReviewReasonCandidates(gatherRuns(records), records);
  assert.equal(candidates.length, 1, "free-prose reasons and the one-task category earn nothing");
  const c = candidates[0]!;
  assert.equal(c.reasonKey, reviewFindingCategoryKey("unwired-input"));
  assert.equal(c.reason, "review finding category: unwired-input");
  assert.deepEqual(c.taskIds, ["W1-T901", "W1-T902"]);
  assert.equal(c.supportingTasks, 2);
  assert.equal(c.occurrences, 3);
  assert.deepEqual(c.runIds, ["R1", "R2"]);
  assert.deepEqual(c.mechanisms, ["the field is populated only by the fixture", "the flag defaults off in the CLI",
    "the option is read but no production caller sets it"]);
  const rendered = renderFailedReviewFeedback(candidates);
  assert.match(rendered, /review finding category: unwired-input — 2 task\(s\), 3 occurrence\(s\): W1-T901, W1-T902; mechanisms: the field is populated only by the fixture \/ /);

  // The retro's own gather carries the same candidate.
  assert.deepEqual(buildGather({ ledgerNdjson: LEDGER, learningsMd: "# Learnings\n" }).failedReviewCandidates, candidates);

  // A failed review with no reason and no unmet criterion still reaches the miner through its findings.
  const bare = parseLedger([
    row({ ts: "2026-12-01T00:00:00.000Z", run_id: "B1", task_id: "W1-T904", step: "run.start", type: "implement" }),
    row({ ts: "2026-12-01T00:00:01.000Z", run_id: "B1", task_id: "W1-T904", step: "review.posted", state: "failure", pr_url: PR(4), head_sha: "d4", proof_exec: [] }),
    finding("W1-T904", 4, "d4", "unwired-input", ""),
    row({ ts: "2026-12-01T00:00:02.000Z", step: "review.finding", pr_url: PR(4), head_sha: "d4", category: "  ", mechanism: "blank category" }),
  ].join("\n"));
  assert.deepEqual(failedReviewFeedbackForRuns(gatherRuns(bare), bare).map((f) => f.findings),
    [[{ category: "unwired-input", mechanism: "" }]], "a blank category is no finding");
  const noMechanism = mineFailedReviewReasonCandidatesFromFeedback([
    { runId: "X1", taskId: "W1-T1", unmetCriteria: [], reasons: [], findings: [{ category: "Dead-Code", mechanism: "" }] },
    { runId: "X2", taskId: "W1-T2", unmetCriteria: [], reasons: [], findings: [{ category: "dead-code", mechanism: "" }] },
  ]);
  assert.deepEqual(noMechanism.map((c) => [c.reasonKey, c.mechanisms]), [["finding-category:dead-code", []]]);
  assert.doesNotMatch(renderFailedReviewFeedback(noMechanism), /mechanisms:/);
});

test("W1-T15531 criterion 2: a classifier-prefix reason still groups as before, and feedback with no findings yields no category candidate", () => {
  const prefixed = [
    ...posted("P1", "W1-T911", 11, "e1", ["test theater: added tests assert nothing"], "2026-12-01T00:01:00.000Z"),
    ...posted("P2", "W1-T912", 12, "e2", ["test theater: added tests assert nothing"], "2026-12-01T00:02:00.000Z"),
  ].join("\n");
  const records = parseLedger(prefixed);
  const feedback = failedReviewFeedbackForRuns(gatherRuns(records), records);
  assert.ok(feedback.every((f) => !("findings" in f)), "no finding rows: the feedback shape is unchanged");
  const candidates = mineFailedReviewReasonCandidates(gatherRuns(records), records);
  assert.deepEqual(candidates.map((c) => [c.reasonKey, c.supportingTasks, "mechanisms" in c]),
    [["test theater: added tests assert nothing", 2, false]]);
  assert.equal(candidates[0]!.reasonKey, reviewReasonClassifierKey("test theater: added tests assert nothing"));
  assert.doesNotMatch(renderFailedReviewFeedback(candidates), /mechanisms:/);
  // A category key can never equal a classifier key: the classifier's always has whitespace after its colon.
  assert.equal(reviewReasonClassifierKey(reviewFindingCategoryKey("x")), undefined);
  assert.deepEqual(mineFailedReviewReasonCandidatesFromFeedback([]), []);
});
