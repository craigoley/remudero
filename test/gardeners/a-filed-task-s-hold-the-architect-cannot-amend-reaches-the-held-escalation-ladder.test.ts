import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { NEW_FINDINGS_REDESIGN_REASON, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { REDESIGN_AFTER_MS, REDESIGN_JUDGED_STEP, redesignInventory, type RedesignSources } from "#src/lib/redesign-gardener.js";
import { DEFAULT_SWEEP_POLICY, HELD_ESCALATION_SLO_MS, runSweep, type OpenPrView, type StrikeLadderEffects,
  type SweepDeps } from "#src/lib/sweep.js";

// W1-T16375: a task-backed PR held on new findings each round waits for the redesign Architect to amend its record.
// When the Architect cannot (its edit is refused, or it answers GRILL), nothing else releases the hold: on 2026-12-08
// three core PRs sat 3-8 hours with every sweep writing refused-escalate acted=false. Here such an answer takes the
// held-escalation ladder W1-T15489 gave trailerless PRs: one escalation per head, then the SLO ladder.

const PR = 21047;
const KEY = `PR-${PR}`;
const TASK = "W1-T15005";
const PR_URL = `https://github.com/o/r/pull/${PR}`;
const CLAIM = "two concurrent writers of one lease never both commit";
const THREAT = "identity key: the lease id; single writer: the lease holder; lease on the last-read tip; locked re-read before write";
// Stamped from the clock: the view's lastActivityAt is NOW, so a fixed date would age past sweep.staleDays.
const NOW = Date.now();
const SHARD = `plan/tasks.d/${TASK}-lease.yaml`;
const TASK_RECORD = { id: TASK, title: "lease writers", status: "queued", acceptance: [{ claim: CLAIM, proof: "unit test: lease writers" }] };
const SHARD_TEXT = `- id: ${TASK}\n  title: "lease writers"\n  status: queued\n`;
const MIN = 60_000;
type Row = Record<string, unknown>;

/** Three fix rounds head-0 -> head-3, each review raising a lineage key no earlier review raised. */
function newEachRound(taskId: string): Row[] {
  const finding = (head: string, key: string): Row => ({ step: "review.finding", task_id: taskId, pr_url: PR_URL, head_sha: head,
    finding_id: `${key}@${head}`, lineage_key: key, category: "race", severity: "high" });
  const rows: Row[] = [finding("head-0", "race-0")];
  for (let i = 0; i < 3; i++) {
    rows.push(
      { task_id: taskId, step: "fix.dispatch", round_id: `round-${i}`, head_sha: `head-${i}`, unmet_claims: [CLAIM] },
      { task_id: taskId, step: "fix.done", round_id: `round-${i}`, head_sha: `head-${i}`, pushed_head_sha: `head-${i + 1}`,
        fix_outcome: "FIXED", subtype: "success" },
      finding(`head-${i + 1}`, `race-${i + 1}`),
    );
  }
  return rows.map((row, index) => ({ ...row, ts: new Date(NOW - 60 * MIN + index).toISOString() }));
}

const view = (taskId: string | undefined): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId, headSha: "head-3", checksState: "green", reviewState: "failure",
  unmetCriteria: [{ claim: CLAIM, proof: "unit test: lease writers", met: false, reason: "a new race", proof_exec: "executed_fail" }],
  priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
});

const changeApproach: FixProgressJudge = async () =>
  ({ verdict: "change-approach", approach: "redesign the lease around one writer", reason: "every round found a new race" });

function fixture(taskId: string | undefined) {
  let now = NOW;
  const rows = newEachRound(taskId ?? KEY);
  const escalated: Array<{ reason: string; prNumber: number; headSha: string }> = [];
  const dispatched: unknown[] = [];
  const ladderReads: string[] = [];
  const strikeLadder: StrikeLadderEffects = {
    readNotes: () => [], appendNote: () => true, readAuthor: async () => undefined,
    readMergeBase: async () => { ladderReads.push("merge-base"); return undefined; },
    digest: () => ({ outcome: "hold", reason: "fixture digest" }),
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/grill-ledger", runId: "grill-test", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: new Date(now).toISOString(), ...row }); },
    readTaskContractRevision: () => "contract-A",
    fixProgressJudge: changeApproach,
    arm: () => {}, close: () => {},
    escalate: (pr, reason) => { escalated.push({ reason, prNumber: pr.prNumber, headSha: pr.headSha }); },
    dispatchFix: (_pr, evidence) => { dispatched.push(evidence); },
    strikeLadder,
  };
  const pr = view(taskId);
  const sources = (answer: string): RedesignSources => ({
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() },
    plan: () => taskId === undefined ? { open: [], all: [], shards: new Map() }
      : { open: [TASK_RECORD], all: [TASK_RECORD], shards: new Map([[TASK, SHARD]]) },
    readShard: () => SHARD_TEXT,
    ledger: (steps: readonly string[], since: string) => rows.filter(r => steps.includes(String(r.step)) && String(r.ts) >= since),
    settled: () => new Set<string>(),
    judgeText: async () => answer,
  } as unknown as RedesignSources);
  const garden = async (answer: string) => {
    const log = (step: string, fields: Row) => void rows.push({ ts: new Date(now).toISOString(), step, ...fields });
    return redesignInventory(sources(answer), { log } as never);
  };
  return {
    rows, deps, pr, escalated, dispatched, ladderReads, garden, sources,
    advance: (ms: number) => { now += ms; },
    pass: (at: OpenPrView = pr) => runSweep([at], deps, DEFAULT_SWEEP_POLICY),
    disposed: () => rows.filter(r => r.step === "sweep.disposed" && r.pr_number === PR),
  };
}

/** The redesign hold, aged past the gardener's hour: two passes, the second a review-only one as W1-T15384 drives it. */
async function heldPastTheHour(taskId: string | undefined) {
  const f = fixture(taskId);
  await f.pass();
  const hold = f.disposed().at(-1)!;
  assert.equal(hold.disposition, "refused-escalate");
  assert.ok(String(hold.reason).startsWith(NEW_FINDINGS_REDESIGN_REASON), String(hold.reason));
  f.advance(REDESIGN_AFTER_MS + MIN);
  await f.pass();
  assert.equal(f.dispatched.length, 0, "the redesign hold dispatches no fix round");
  return { ...f, hold: String(hold.reason) };
}

const grill = `REDESIGN: ${JSON.stringify({ verdict: "grill", reason: THREAT })}`;

describe("a filed task's hold the redesign Architect cannot amend reaches the held-escalation ladder", () => {
  test("W1-T16375 criterion 1: the gardener records a task-backed verdict against every head it held", async () => {
    const f = await heldPastTheHour(TASK);
    const inventory = await f.garden(grill);
    assert.equal(inventory.outcomes[0]?.outcome, "grill");
    const judged = f.rows.findLast(r => r.step === REDESIGN_JUDGED_STEP)!;
    assert.equal(judged.task_id, TASK);
    assert.deepEqual(judged.held_heads, ["head-3"], JSON.stringify(judged));
  });

  test("W1-T16375 criterion 2: a refused or GRILL verdict at the head escalates once, then the ladder acts past the SLO", async () => {
    for (const outcome of ["refused", "grill"] as const) {
      const f = await heldPastTheHour(TASK);
      assert.equal(f.escalated.length, 0, "the redesign hold alone opens no escalation");
      f.rows.push({ ts: new Date(NOW + REDESIGN_AFTER_MS + 2 * MIN).toISOString(), step: REDESIGN_JUDGED_STEP, task_id: TASK,
        outcome, reason: "criterion 1's proof already resolves at head-3; it is not what held the PR", held_heads: ["head-3"],
        signature: "0123456789abcdef" });
      f.advance(2 * MIN);
      await f.pass();
      assert.equal(f.escalated.length, 1, `${outcome}: the next sweep opens one escalation`);
      assert.match(f.escalated[0]!.reason, new RegExp(`${TASK} for PR #${PR}`));
      assert.match(f.escalated[0]!.reason, /no amendment will release this hold/);
      const row = f.disposed().at(-1)!;
      assert.equal(row.acted, true);
      assert.equal(row.redesign_answer_outcome, outcome);
      assert.equal(row.redesign_grill_escalation, "delivered");

      f.advance(MIN);
      await f.pass();
      assert.equal(f.escalated.length, 1, "once per head");
      assert.equal(f.disposed().at(-1)!.held_escalation_ladder, undefined, "the ladder waits for the SLO");

      f.advance(HELD_ESCALATION_SLO_MS + MIN);
      await f.pass();
      assert.equal(f.escalated.length, 1);
      assert.equal(typeof f.disposed().at(-1)!.held_escalation_ladder, "string", "past the SLO the hold is on the ladder");
      assert.equal(f.dispatched.length, 0);
    }
  });

  test("W1-T16375 criterion 3: an unparseable answer, another head's verdict or one without held heads leaves the hold", async () => {
    for (const extra of [
      { outcome: "unparseable", held_heads: ["head-3"] },
      { outcome: "refused", held_heads: ["head-2"] },
      { outcome: "grill", pr_number: PR, head_sha: "head-3" },
    ]) {
      const control = await heldPastTheHour(TASK);
      control.advance(2 * MIN);
      await control.pass();
      const routed = control.disposed().at(-1)!;
      const f = await heldPastTheHour(TASK);
      f.rows.push({ ts: new Date(NOW + REDESIGN_AFTER_MS + 2 * MIN).toISOString(), step: REDESIGN_JUDGED_STEP, task_id: TASK,
        reason: "no", signature: "0123456789abcdef", ...extra });
      f.advance(2 * MIN);
      await f.pass();
      const kept = f.disposed().at(-1)!;
      assert.equal(f.escalated.length, 0, JSON.stringify(extra));
      assert.equal(kept.reason, routed.reason);
      assert.equal(kept.acted, routed.acted);
      assert.equal(kept.redesign_answer_outcome, undefined);
    }
  });
});
