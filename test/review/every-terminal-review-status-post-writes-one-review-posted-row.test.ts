/**
 * W1-T13947 — every terminal remudero-review status a review posts writes exactly one review.posted row for that PR, head
 * and input. drainReviewOutbox wrote the row only for an entry with a decision digest and a criteria array; the rest
 * posted their status and left only review.outbox_posted.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { drainReviewOutbox, reviewOutboxEntryPath, type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SHA = "1435a0c0de0000000000000000000000000000ab";
const PR_URL = "https://github.com/acme/remudero/pull/13947";
const DIGEST = "v2:t13947";
const CODE_SHA = "c".repeat(40);
const DECISION = "d".repeat(64);
const CRITERIA = [{ claim: "the change ships", proof: "grep: ships in src/x.ts", met: true, floorMet: true,
  reason: "proof passed", proof_exec: "executed_pass" }] as ReviewVerdict["criteria"];
const PASS: ReviewVerdict = { state: "success", criteria: CRITERIA, testTheater: false, floorDegraded: false, capped: false,
  keywordOnly: false, planOnly: false, summary: "remudero-review: PASS — 1/1 criteria met" };
const DESCRIPTION = PASS.summary;
const PROVENANCE = { reviewer: "fixture" };

function stateFileIn(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t13947-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "state", "ledger.ndjson");
}

function fileEntry(ledgerPath: string, over: Record<string, unknown> = {}): string {
  const entryPath = reviewOutboxEntryPath(ledgerPath, PR_URL, DIGEST);
  mkdirSync(dirname(entryPath), { recursive: true });
  writeFileSync(entryPath, JSON.stringify({
    version: 1, input_key: DIGEST, head_sha: SHA, state: "success", description: DESCRIPTION, owner: "acme", repo: "remudero",
    task_id: "W1-T13947", pr_url: PR_URL, run_id: "outbox-run", evidence: "executed", reviewer_code_sha: CODE_SHA,
    reviewer_outcome: "success", evaluator_provenance: PROVENANCE, review_engine_revision: "rev-1",
    written_at: "2026-11-21T02:52:00.000Z", ...over,
  }));
  return entryPath;
}

async function drain(ledgerPath: string, runId: string, liveStatus?: { state: string; description: string }) {
  const posts: string[] = [];
  const drained = await drainReviewOutbox({
    owner: "acme", repo: "remudero", sha: SHA, taskId: "W1-T13947", runId, ledgerPath, prUrl: PR_URL,
    reviewInputDigest: DIGEST, fetchLifecycle: () => ({ merged: false, closed: false }),
    post: (status) => { posts.push(status.state); },
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
    judgeReviewerCode: async () => ({ status: "fresh", codeSha: CODE_SHA, originMainSha: CODE_SHA, advance: "none" }),
    ...(liveStatus === undefined ? {} : { liveStatus }),
  });
  const rows = readLedgerLines(ledgerPath);
  return { drained, posts, rows, postedRows: rows.filter((row) => row.step === "review.posted") };
}

test("W1-T13947 criterion 1: a drained verdict with no decision digest or no criteria writes one review.posted row", async (t) => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["no digest, criteria present", { decision_verdict: PASS }],
    ["no digest, no verdict", { decision_verdict: undefined, state: "failure", description: "remudero-review: FAIL" }],
    ["digest, no criteria", { review_decision_digest: DECISION, decision_verdict: { ...PASS, criteria: undefined } }],
  ];
  for (const [label, over] of cases) {
    const ledgerPath = stateFileIn(t);
    fileEntry(ledgerPath, over);
    const { drained, posts, rows, postedRows } = await drain(ledgerPath, "drain-run");
    assert.equal(drained.outcome, "posted", label);
    assert.deepEqual(posts, [over.state ?? "success"], `${label}: the status was posted`);
    assert.equal(postedRows.length, 1, `${label}: exactly one review.posted row`);
    const row = postedRows[0]!;
    assert.equal(row.state, over.state ?? "success", label);
    assert.equal(row.head_sha, SHA, label);
    assert.equal(row.pr_url, PR_URL, label);
    assert.equal(row.review_input_digest, DIGEST, label);
    assert.equal(row.outbox_run_id, "outbox-run", label);
    assert.equal(row.reviewer_code_sha, CODE_SHA, label);
    assert.equal(row.review_engine_revision, "rev-1", label);
    assert.deepEqual(row.evaluator_provenance, PROVENANCE, label);
    assert.equal(row.run_id, "drain-run", label);
    assert.equal(row.task_id, "W1-T13947", label);
    assert.equal(rows.filter((r) => r.step === "review.outbox_posted").length, 1, `${label}: the outbox row stays beside it`);
    // Fields the entry cannot supply are left out, never invented.
    assert.equal("decision_verdict" in row, false, label);
    if (over.review_decision_digest === undefined) assert.equal("review_decision_digest" in row, false, label);
    else assert.equal(row.review_decision_digest, DECISION, label);
  }
  const ledgerPath = stateFileIn(t);
  fileEntry(ledgerPath, { decision_verdict: PASS });
  const row = (await drain(ledgerPath, "drain-run")).postedRows[0]!;
  assert.deepEqual(row.unmet_criteria, [], "the stored criteria give the row its unmet list");
  assert.deepEqual(row.proof_exec, ["executed_pass"]);
});

test("W1-T13947 criterion 2: a second drain, a rotation, or an on-GitHub settle writes no second row", async (t) => {
  // A second drain of the same PR, head and input.
  const ledgerPath = stateFileIn(t);
  const entryPath = fileEntry(ledgerPath, { decision_verdict: PASS });
  assert.equal((await drain(ledgerPath, "drain-1")).postedRows.length, 1);
  assert.equal(existsSync(entryPath), false, "the drained entry is gone");
  fileEntry(ledgerPath, { decision_verdict: PASS });
  const again = await drain(ledgerPath, "drain-2");
  assert.equal(again.drained.outcome, "posted");
  assert.equal(again.postedRows.length, 1, "the second drain of the same input wrote no second row");

  // The first row rotated out of the live file: the union still sees it.
  const rotated = stateFileIn(t);
  fileEntry(rotated, { decision_verdict: PASS });
  assert.equal((await drain(rotated, "drain-1")).postedRows.length, 1);
  renameSync(rotated, join(dirname(rotated), "ledger.2026-11-20T08-00-00-000Z.ndjson"));
  fileEntry(rotated, { decision_verdict: PASS });
  const afterRotation = await drain(rotated, "drain-2");
  assert.equal(afterRotation.rows.filter((row) => row.step === "review.outbox_posted").length, 1, "the live file holds only the new drain");
  assert.equal(afterRotation.postedRows.length, 0, "a drain after a rotation wrote no second row");

  // The verdict is already on GitHub: the settle writes the row once when none exists, and not again.
  const settled = stateFileIn(t);
  fileEntry(settled, { decision_verdict: PASS, posting: true });
  const live = { state: "success", description: DESCRIPTION };
  const first = await drain(settled, "settle-1", live);
  assert.deepEqual(first.posts, [], "nothing is posted: the status already stands");
  assert.equal(first.postedRows.length, 1, "the settle wrote the row it was missing");
  fileEntry(settled, { decision_verdict: PASS, posting: true });
  const second = await drain(settled, "settle-2", live);
  assert.equal(second.postedRows.length, 1, "the second settle wrote no second row");
});

test("W1-T13947 criterion 3: an entry with a decision digest and criteria writes the row it always wrote", async (t) => {
  const ledgerPath = stateFileIn(t);
  fileEntry(ledgerPath, { decision_verdict: PASS, review_decision_digest: DECISION });
  const { postedRows, rows } = await drain(ledgerPath, "drain-run");
  assert.equal(postedRows.length, 1);
  // The writer's own stamps (time, host, actor) are not part of the row the drain composes.
  const { ts: _ts, host: _host, actor: _actor, actor_pid: _pid, ...row } = postedRows[0]! as Record<string, unknown>;
  assert.deepEqual(row, {
    run_id: "drain-run", task_id: "W1-T13947", step: "review.posted", context: "remudero-review", state: "success",
    head_sha: SHA, pr_url: PR_URL, review_input_digest: DIGEST, review_engine_revision: "rev-1", review_decision_digest: DECISION,
    decision_verdict: PASS, evaluator_provenance: PROVENANCE, test_theater: false, unmet_criteria: [],
    reasons: [], proof_exec: ["executed_pass"], floor_degraded: false, capped: false, keyword_only: false, plan_only: false,
    unexecutable_count: 0, unexecutable_proofs: [], partially_executed: false, instrument_entangled: false,
    outbox_run_id: "outbox-run", reviewer_code_sha: CODE_SHA, reviewer_outcome: "success",
  });
  assert.equal(rows.filter((r) => r.step === "review.outbox_posted").length, 1);
});
