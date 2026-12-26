/**
 * W1-T15620: the Console's PR queue drops "fix waiting on review" once the ledger shows the review lane ended for the
 * open PR's current head. The sweep's reclaim of a stuck review lane names the PR and head, never the review run.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computeBoardSnapshot, createBoardSnapshotCache, type BoardDeps } from "#src/lib/board.js";
import type { GitHub, PrRef } from "#src/lib/status.js";

const NUMBER = 15620;
const URL = `https://github.com/craigoley/remudero/pull/${NUMBER}`;
const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const RUN = "review-PR15620-1";
const WAITING = `CI red; fix waiting on review ${RUN}`;

function deps(head: string, ledgerPath: string, lines?: Array<Record<string, unknown>>): BoardDeps {
  const open: PrRef = { number: NUMBER, url: URL, state: "OPEN", title: "PR", headRefName: "run-W1-T15620-1", headRefOid: head, body: "" };
  const github = {
    prByRef: () => open, findMergedByTrailer: () => null, headRefName: () => open.headRefName, prBody: () => "",
    listOpenHeadBranches: () => [open], reviewState: () => "pending", readFailed: () => false,
    readFailureReason: () => undefined, readTruncated: () => false,
  } as unknown as GitHub;
  return { plan: { tasks: [], byId: new Map() }, ledgerPath, github, ...(lines ? { readLedger: () => lines } : {}) };
}

function reason(lines: Array<Record<string, unknown>>, head = HEAD): string {
  return computeBoardSnapshot(deps(head, "/not-read/ledger.ndjson", lines)).prQueue.rows[0]!.reason;
}

const disposed = (head = HEAD) => ({ step: "sweep.disposed", pr_number: NUMBER, pr_url: URL, head_sha: head,
  disposition: "blocked-fixable", reason: "CI red", ts: "2026-12-24T16:00:00.000Z" });
const deferred = (head = HEAD) => ({ step: "sweep.fix_deferred_review_in_flight", pr_number: NUMBER, head, head_sha: head,
  review_run: RUN, ts: "2026-12-24T16:01:00.000Z" });
/** The sweep's reclaim row, under the sweep's own run id. */
const reclaimed = (outcome: string, extra: Record<string, unknown> = {}) => ({ run_id: "sweep-1", task_id: "SWEEP",
  step: "review.in_process_reclaimed", pr_number: NUMBER, head_sha: HEAD, ceiling_minutes: 60, outcome,
  ts: "2026-12-24T16:30:00.000Z", ...extra });
/** A row the review run writes about itself. */
const byReview = (step: string, extra: Record<string, unknown> = {}) => ({ run_id: RUN, task_id: "PR-15620", step,
  pr_url: URL, head_sha: HEAD, ts: "2026-12-24T16:30:00.000Z", ...extra });

test("W1-T15620: an aborted review lane clears the Console waiting label for the unchanged head and review state", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t15620-"));
  try {
    for (const abort of [reclaimed("aborted", { run_age_ms: 1 }), byReview("review.lane_aborted", { phase: "reviewer" })]) {
      const ledger = join(dir, `${String(abort.step)}.ndjson`);
      writeFileSync(ledger, [disposed(), deferred()].map((row) => `${JSON.stringify(row)}\n`).join(""));
      // The served Console: one cache over the live ledger file, with the abort appended after its first answer.
      const cache = createBoardSnapshotCache();
      const served = () => cache.get(deps(HEAD, ledger)).prQueue.rows[0]!;
      assert.equal(served().reason, WAITING, "positive control: waiting before the abort");
      appendFileSync(ledger, `${JSON.stringify(abort)}\n`);
      const row = served();
      assert.equal(row.reason, "CI red", `THE CLAIM: ${String(abort.step)} clears the label`);
      assert.deepEqual([row.headSha, row.reviewState], [HEAD, "pending"], "neither the head nor the review state moved");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15620: other review end rows clear waiting only for their own head", () => {
  const ends = [
    reclaimed("released-unsettled"),
    ...["review.posted", "review.stood_down", "review.post_refused", "review.replay_input", "review.skipped_closed_lifecycle",
      "review.run_threw", "review.capped_pass_held", "review.semantic_pass_refused", "review.dispatch_hold_held"]
      .map((step) => byReview(step)),
  ];
  for (const end of ends) {
    const name = String(end.step);
    assert.equal(reason([disposed(), deferred(), end]), "CI red", `THE CLAIM: ${name} ends the wait`);
    assert.equal(reason([disposed(), deferred(), { ...end, head_sha: OTHER_HEAD }]), WAITING, `${name} of another head`);
  }
  // A review that is still live keeps the label: it only beats, or the sweep's stop of it failed.
  assert.equal(reason([disposed(), deferred(), byReview("review.heartbeat", { phase: "judge" })]), WAITING);
  assert.equal(reason([disposed(), deferred(), reclaimed("abort-failed", { child_run_id: RUN, error: "EPERM" })]), WAITING);
});

test("W1-T15620: review end evidence clears waiting only for its own current head", () => {
  const current = [disposed(OTHER_HEAD), deferred(OTHER_HEAD)];
  assert.equal(reason([...current, reclaimed("aborted")], OTHER_HEAD), WAITING, "the earlier head's abort");
  assert.equal(reason([...current, reclaimed("aborted", { head_sha: OTHER_HEAD, pr_number: 1 })], OTHER_HEAD), WAITING,
    "another PR's abort at the same head");
  const { head_sha: _head, ...headless } = reclaimed("aborted");
  assert.equal(reason([...current, headless], OTHER_HEAD), WAITING, "a reclaim that could not name its head");
  assert.equal(reason([...current, reclaimed("aborted", { head_sha: OTHER_HEAD })], OTHER_HEAD), "CI red",
    "THE CLAIM: the current head's abort ends its wait");
  assert.equal(reason([...current, reclaimed("aborted", { head_sha: OTHER_HEAD }), deferred(OTHER_HEAD)], OTHER_HEAD), WAITING,
    "a later deferral is a live wait again");
});
