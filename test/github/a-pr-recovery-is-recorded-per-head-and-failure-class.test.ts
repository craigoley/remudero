import assert from "node:assert/strict";
import { appendFileSync, rmSync } from "node:fs";
import { test } from "node:test";

import { escalateAsync } from "#src/lib/escalate.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLiveLedgerRows } from "#src/lib/live-ledger-tail.js";
import { reconcilePrRecoveries, type RecoveryObservation } from "#src/lib/pr-recovery-record.js";
import { runPrTerminalReconcile, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const PR = { repo: "craigoley/remudero", pr_number: 17211 };
const PR_URL = `https://github.com/${PR.repo}/pull/${PR.pr_number}`;
const HEADS = ["20c7969", "073855a", "75e6799"].map(prefix => prefix.padEnd(40, "a"));
const MINUTE = 60_000;
const START = Date.parse("2026-11-20T10:00:00Z");
const PROOF = "test/sweep/a-pr-recovery-is-recorded-per-head-and-failure-class.test.ts";

function failedHead(head_sha: string, failureClass: "stage-stall" | "ci", evidence: string): RecoveryObservation {
  return { ...PR, state: "open", head_sha, evidence, failures: [{
    failureClass, sinceMs: START, sloMs: 45 * MINUTE, action: "inspect failure", evidence,
  }] };
}

test(`${PROOF}: three heads have independent records and one terminal receipt each`, () => {
  const priorRows: Record<string, unknown>[] = [];
  const receipts = [
    failedHead(HEADS[0], "stage-stall", "own-red stalled past backstop"),
    failedHead(HEADS[1], "ci", "proof-discrimination"),
    failedHead(HEADS[2], "ci", "acceptance-author-gate"),
    { ...PR, state: "merged", atMs: START + 3 * MINUTE, evidence: "GitHub recorded merged" },
  ] satisfies RecoveryObservation[];
  for (const [index, observation] of receipts.entries()) {
    const input = { priorRows, observed: [observation], nowMs: START + index * MINUTE };
    const planned = reconcilePrRecoveries(input).transitions;
    assert.deepEqual(reconcilePrRecoveries(input).transitions, planned);
    priorRows.push(...planned);
    assert.deepEqual(reconcilePrRecoveries(input).transitions, []);
  }

  const opened = priorRows.filter(row => row.step === "pr.recovery.opened");
  assert.deepEqual(opened.map(row => row.key), HEADS.map((head_sha, index) => ({
    ...PR, head_sha, failure_class: index === 0 ? "stage-stall" : "ci",
  })));
  for (const row of opened) {
    assert.equal(row.owner, "operator");
    assert.equal(row.action, "inspect failure");
    assert.equal(row.wake_at, "2026-11-20T10:45:00.000Z");
    assert.equal(row.deadline_at, row.wake_at);
  }
  const ended = priorRows.filter(row => row.step === "pr.recovery.terminal");
  assert.deepEqual(ended.map(row => [row.key, row.outcome, row.evidence]), [
    [opened[0].key, "superseded_by_head", `observed head ${HEADS[1]}`],
    [opened[1].key, "superseded_by_head", `observed head ${HEADS[2]}`],
    [opened[2].key, "merged", "GitHub recorded merged"],
  ]);
  assert.equal(new Set(priorRows.map(row => row.transition_id)).size, priorRows.length);
});

test(`${PROOF}: missing and malformed recovery history fail closed`, () => {
  const observed = [failedHead(HEADS[0], "ci", "proof-discrimination")];
  for (const priorRows of [undefined, [{ step: "pr.recovery.opened", key: PR }]]) {
    assert.deepEqual(reconcilePrRecoveries({ priorRows, observed, nowMs: START }),
      { reason: "reconcile_unreadable", transitions: [] });
  }
  const shortHead = failedHead("20c7969", "ci", "proof-discrimination");
  assert.deepEqual(reconcilePrRecoveries({ priorRows: [], observed: [shortHead], nowMs: START }).transitions, []);
});

test(`${PROOF}: a record wakes and logs an action once, then resolves without reopening`, () => {
  const evidence = "waiting on own red";
  const open: Extract<RecoveryObservation, { state: "open" }> = { ...PR, head_sha: HEADS[0], evidence, state: "open", failures: [
    { failureClass: "own-red", action: "repair", sinceMs: START, sloMs: MINUTE, evidence },
    { failureClass: "awaiting-ci", action: "wait", sinceMs: START, evidence },
  ] };
  const observed = [open];
  const priorRows: Record<string, unknown>[] = reconcilePrRecoveries({ priorRows: [], observed, nowMs: START }).transitions;
  assert.equal(priorRows[0].owner, "fix-lane");
  assert.equal(priorRows[1].wake_at, null);
  open.failures![0].acted = { id: "sweep-1", outcome: "repair started" };
  const input = { priorRows, observed, nowMs: START + MINUTE };
  const due = reconcilePrRecoveries(input).transitions;
  assert.deepEqual(due.map(row => row.step), ["pr.recovery.acted", "pr.recovery.woke"]);
  priorRows.push(...due);
  assert.deepEqual(reconcilePrRecoveries({ ...input, nowMs: input.nowMs + 1 }).transitions, []);
  assert.deepEqual(reconcilePrRecoveries({ ...input, observed: [] }).transitions, []);
  const unreadView = { ...open, failures: undefined };
  assert.deepEqual(reconcilePrRecoveries({ ...input, observed: [unreadView] }).transitions, []);
  const settled = reconcilePrRecoveries({ ...input, observed: [{ ...open, evidence: "checks green", failures: [] }] }).transitions;
  assert.deepEqual(settled.map(row => [row.key.failure_class, row.step === "pr.recovery.terminal" && row.outcome]),
    [["own-red", "resolved"], ["awaiting-ci", "resolved"]]);
  priorRows.push(...settled);
  assert.deepEqual(reconcilePrRecoveries(input).transitions, []);
  const otherRepo = { ...open, repo: "another/remudero" };
  assert.equal(reconcilePrRecoveries({ ...input, observed: [otherRepo] }).transitions[0].key.repo, otherRepo.repo);
});

test("runSweep records shadow recoveries from dispositions, an issue birth and rotated ledger history", async t => {
  const ledger = writeLedger();
  t.after(() => rmSync(ledger.dir, { recursive: true, force: true }));
  const start = Date.now() - MINUTE;
  const pr: OpenPrView = {
    prNumber: PR.pr_number, prUrl: PR_URL, headSha: HEADS[0],
    reviewState: "none", checksState: "pending", checksPendingSince: new Date(start).toISOString(),
    lastActivityAt: new Date(start).toISOString(), autoMergeArmed: false, unmetCriteria: [], priorStrikes: 0,
  };
  const logged: Record<string, unknown>[] = [];
  const unexpected = () => assert.fail("the shadow record cannot take a sweep action");
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "SWEEP-recovery-test", now: () => start,
    arm: unexpected, close: unexpected, postReview: unexpected, dispatchFix: unexpected, escalate: unexpected,
    actionable: () => false, log: (step, fields) => {
      if (step === "sweep.summary" && fields?.pr_recovery) logged.push(fields.pr_recovery as Record<string, unknown>);
    },
  };
  const rows = () => readLiveLedgerRows(ledger.path).filter(row => String(row.step).startsWith("pr.recovery."));
  const preview = await runSweep([pr], { ...deps, dryRun: true });
  assert.equal((logged[0].transitions as Record<string, unknown>[])[0].step, "pr.recovery.opened");
  assert.deepEqual(rows(), []);
  const [live] = await Promise.all([runSweep([pr], deps), runSweep([pr], deps)]);
  assert.deepEqual(live, preview);
  assert.deepEqual(rows().map(row => [row.step, row.owner, row.key]), [
    ["pr.recovery.opened", "ci", { ...PR, head_sha: HEADS[0], failure_class: "awaiting-ci" }],
  ]);
  assert.equal(rows()[0].action, "recheck the blocker");

  const issueUrl = `https://github.com/${PR.repo}/issues/17212`;
  await escalateAsync({ class: "BLOCKED", taskId: "PR-17211", cause: "ci", headSha: pr.headSha,
    summary: `PR ${PR_URL} needs a clarification`, detail: "proof-discrimination",
    options: [{ label: "inspect", detail: "Inspect the red check." }], recommendation: "inspect",
  }, { ledgerPath: ledger.path, runId: deps.runId, issues: { listOpen: async () => [], create: async () => issueUrl } });
  await runSweep([pr], deps);
  assert.deepEqual(rows().map(row => [row.step, row.outcome]), [
    ["pr.recovery.opened", undefined], ["pr.recovery.opened", undefined],
    ["pr.recovery.terminal", "escalated_to_human"],
  ]);
  assert.equal(rows().at(-1)?.evidence, issueUrl);

  assert.equal(rotateLedger(ledger.path, { ceilingBytes: 1, retainedSteps: new Set() }).rotated, true);
  assert.deepEqual(rows(), []);
  await runSweep([pr], deps);
  assert.deepEqual(rows(), []);

  const closeAt = start + MINUTE;
  const closed = runPrTerminalReconcile(() => ({
    prUrl: PR_URL, prNumber: PR.pr_number, state: "closed", at: new Date(closeAt).toISOString(),
  }), deps);
  assert.equal(closed.appended, 1);
  await runSweep([], { ...deps, now: () => closeAt });
  assert.deepEqual(rows().map(row => [row.step, row.outcome, row.key]), [
    ["pr.recovery.terminal", "closed", { ...PR, head_sha: HEADS[0], failure_class: "awaiting-ci" }],
  ]);
  await runSweep([], { ...deps, now: () => closeAt });
  assert.equal(rows().length, 1);

  appendFileSync(ledger.path, '{"step":"pr.recovery.opened",');
  await runSweep([{ ...pr, headSha: HEADS[1] }], { ...deps, now: () => closeAt + 1 });
  assert.equal(logged.at(-1)?.reason, "reconcile_unreadable");
  assert.equal(rows().length, 1);
});
