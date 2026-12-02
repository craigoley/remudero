/**
 * W1-T15005: the Console's PR queue says when the sweep is holding a fix round for a review of the exact head, naming the
 * review run, while that head's review is pending.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeBoardSnapshot, type BoardDeps } from "#src/lib/board.js";
import type { GitHub, PrRef } from "#src/lib/status.js";

const URL = "https://github.com/craigoley/remudero/pull/15005";
const HEAD = "a".repeat(40);
const open: PrRef = { number: 15005, url: URL, state: "OPEN", title: "PR 15005", headRefName: "run-W1-T15005-1", headRefOid: HEAD, body: "" };

function snapshot(lines: Array<Record<string, unknown>>, review = "pending") {
  const github = {
    prByRef: () => open, findMergedByTrailer: () => null, headRefName: () => open.headRefName, prBody: () => "",
    listOpenHeadBranches: () => [open], reviewState: () => review, readFailed: () => false,
    readFailureReason: () => undefined, readTruncated: () => false,
  } as unknown as GitHub;
  const deps: BoardDeps = { plan: { tasks: [], byId: new Map() }, ledgerPath: "/not-read/ledger.ndjson", github, readLedger: () => lines };
  return computeBoardSnapshot(deps).prQueue.rows.find((row) => row.prNumber === 15005)!;
}

const disposed = { step: "sweep.disposed", pr_number: 15005, pr_url: URL, head_sha: HEAD, disposition: "blocked-fixable", reason: "CI red", ts: "2026-11-26T16:00:00.000Z" };
const deferred = (head = HEAD) => ({ step: "sweep.fix_deferred_review_in_flight", pr_number: 15005, head, review_run: "review-PR15005-1", ts: "2026-11-26T16:01:00.000Z" });

test("W1-T15005: the Console PR queue names the review a deferred fix round waits on", () => {
  assert.equal(snapshot([disposed]).reason, "CI red", "positive control: no deferral, the sweep's reason alone");
  assert.equal(snapshot([disposed, deferred()]).reason, "CI red; fix waiting on review review-PR15005-1", "THE CLAIM: the wait is shown");
  assert.equal(snapshot([disposed, deferred("b".repeat(40))]).reason, "CI red", "a deferral at another head says nothing about this one");
  assert.equal(snapshot([disposed, deferred()], "failure").reason, "CI red", "the wait ends once the head's review has a verdict");
});

test("W1-T15005: the Console drops the wait once that review ends or a fix round dispatches on the head", () => {
  const run = "review-PR15005-1";
  const ended = (step: string, extra: Record<string, unknown> = {}) =>
    ({ step, run_id: run, task_id: "W1-T15005", head_sha: HEAD, ts: "2026-11-26T16:30:00.000Z", ...extra });
  for (const step of ["review.capped_pass_held", "review.semantic_pass_refused", "review.dispatch_hold_held", "review.posted",
    "review.stood_down", "review.lane_aborted"]) {
    assert.equal(snapshot([disposed, deferred(), ended(step)]).reason, "CI red", `THE CLAIM: ${step} by that run ends the wait`);
  }
  const fixed = { step: "fix.dispatch", task_id: "W1-T15005", head_sha: HEAD, mode: "ci", ts: "2026-11-26T16:31:00.000Z" };
  assert.equal(snapshot([disposed, deferred(), fixed]).reason, "CI red", "THE CLAIM: a later fix dispatch on the head ends the wait");
  assert.equal(snapshot([disposed, deferred(), { ...fixed, pr_number: 15005 }]).reason, "CI red", "one naming this PR ends it too");
  // Positive controls: rows of another run, another head or another PR end nothing; a deferral after the end shows again.
  const waiting = "CI red; fix waiting on review review-PR15005-1";
  assert.equal(snapshot([disposed, deferred(), ended("review.capped_pass_held", { run_id: "review-PR15005-0" })]).reason, waiting);
  assert.equal(snapshot([disposed, deferred(), ended("review.capped_pass_held", { head_sha: "b".repeat(40) })]).reason, waiting);
  assert.equal(snapshot([disposed, deferred(), { ...fixed, head_sha: "b".repeat(40) }]).reason, waiting);
  assert.equal(snapshot([disposed, deferred(), { ...fixed, pr_number: 1 }]).reason, waiting);
  assert.equal(snapshot([disposed, ended("review.capped_pass_held"), deferred()]).reason, waiting, "an earlier ending row ends nothing later");
});

test("W1-T15111: a wait named by the daemon's review attempt id ends on the review's rows under its own run id", () => {
  // The daemon holds a head under the attempt id it hands the review; the review writes rows under its own run id and
  // carries the attempt id as review_attempt_id.
  const run = "review-PR15005-1";
  const ended = (step: string, extra: Record<string, unknown> = {}) =>
    ({ step, run_id: "review-PR15005-1796100000000", review_attempt_id: run, task_id: "W1-T15005", head_sha: HEAD,
      ts: "2026-11-26T16:30:00.000Z", ...extra });
  for (const step of ["review.capped_pass_held", "review.posted"]) {
    assert.equal(snapshot([disposed, deferred(), ended(step)]).reason, "CI red", `THE CLAIM: ${step} carrying the attempt id ends the wait`);
  }
  assert.equal(snapshot([disposed, deferred(), ended("review.capped_pass_held", { review_attempt_id: "review-PR15005-0" })]).reason,
    "CI red; fix waiting on review review-PR15005-1", "positive control: another attempt's row ends nothing");
});
