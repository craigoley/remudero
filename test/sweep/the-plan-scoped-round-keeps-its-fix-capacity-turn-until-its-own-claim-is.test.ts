import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  drainDetachedSweepActions, runSweepLightPass, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
type Judgment = Awaited<ReturnType<NonNullable<SweepDeps["fixProgressJudge"]>>>;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}

function red(prNumber: number, minutesAgo: number, fields: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/acme/fixture/pull/${prNumber}`,
    taskId: `W1-T${prNumber}`, headRefName: `run-W1-T${prNumber}-1798545600000`,
    headSha: String(prNumber).padStart(40, "a"), checksState: "red", reviewState: "none",
    mergeState: "clean", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    createdAt: at(minutesAgo), lastActivityAt: at(minutesAgo),
    redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "AssertionError: expected 1 to equal 2" }],
    ...fields,
  };
}

function fixture(rows: Record<string, unknown>[]) {
  const claims: number[] = [];
  const codeRounds: number[] = [];
  const planRounds: number[] = [];
  const merges: number[] = [];
  const finishWorkers = deferred();
  let occupied = false;
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t19656", runId: "W1-T19656", now: () => NOW,
    readLedger: () => rows,
    appendLine: (_path, row) => { rows.push({ ts: at(0), ...row }); },
    readActiveWorkerCount: () => 0,
    readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
    readMainTip: () => "b".repeat(40),
    readLiveState: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    arm: (pr) => { merges.push(pr.prNumber); return "direct-merged"; },
    close: () => assert.fail("unexpected close"),
    escalate: () => assert.fail("unexpected escalation"),
    claimFixAdmission: (pr) => {
      claims.push(pr.prNumber);
      if (occupied) return { admitted: false, reason: "the only slot is occupied" };
      occupied = true;
      return { admitted: true, release: () => { occupied = false; } };
    },
    dispatchFix: async (pr) => {
      codeRounds.push(pr.prNumber);
      await finishWorkers.promise;
    },
    dispatchPlanGateRound: async (pr) => {
      planRounds.push(pr.prNumber);
      await finishWorkers.promise;
      return { outcome: "not-started" };
    },
  };
  return { deps, claims, codeRounds, planRounds, merges, finishWorkers };
}

async function planRace(outcome: "claim" | "refuse" | "throw") {
  const plan = red(19651, 50, {
    taskId: undefined, headRefName: "run-PLAN-expand-1798545600000",
    isPlanFiling: true, planFilingSource: "github-files",
    redRequiredChecks: ["proof-discrimination"],
    ciFailures: [{ name: "proof-discrimination", logTail:
      "proof-discrimination: FAIL — 1 proof(s) pass at both PR head and merge base (abc123):\n  proof: grep: W1-T19651 in plan/tasks.d\n" }],
  });
  const newer = red(19652, 10);
  const parkedReason = "refused-twice: plan round proof unchanged";
  const rows = [
    ...[40, 30].map(minutes => ({ step: "sweep.plan_round.refused", pr_number: plan.prNumber,
      head_sha: plan.headSha, reason: "proof unchanged", ts: at(minutes) })),
    { step: "sweep.disposed", pr_number: plan.prNumber, head_sha: plan.headSha, reason: parkedReason, ts: at(20) },
  ];
  const f = fixture(rows);
  const judged = deferred();
  const planWalkSettled = deferred();
  const judgment = deferred<Judgment>();
  let receiptFailed = false;
  const deps: SweepDeps = {
    ...f.deps,
    readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]" }),
    repairPlanPr: () => ({ outcome: "unwired" }),
    fixProgressJudge: async () => {
      judged.resolve();
      return judgment.promise;
    },
    lightPassProgress: (event) => {
      if (event.prNumber === plan.prNumber && event.step === "settled") planWalkSettled.resolve();
    },
    appendLine: (path, row) => {
      if (outcome === "throw" && row.pr_number === plan.prNumber && row.site === "refused-twice") {
        receiptFailed = true;
        throw new Error("cannot append the progress receipt");
      }
      f.deps.appendLine!(path, row);
    },
  };
  const pass = runSweepLightPass([newer, plan], deps);
  try {
    await Promise.race([Promise.all([judged.promise, planWalkSettled.promise]),
      pass.then(() => assert.fail("the pass settled before the paused plan judgment"))]);
    await setImmediate();
    assert.deepEqual([...f.claims], [], "the plan walk has settled while its round still owns the turn");
    judgment.resolve(outcome === "refuse" ? undefined
      : { verdict: "continue", reason: "the round can still converge" });
    await pass;
    assert.deepEqual(f.claims, outcome === "claim" ? [plan.prNumber, newer.prNumber] : [newer.prNumber]);
    assert.deepEqual(f.planRounds, outcome === "claim" ? [plan.prNumber] : []);
    assert.deepEqual(f.codeRounds, outcome === "claim" ? [] : [newer.prNumber]);
    assert.equal(receiptFailed, outcome === "throw");
  } finally {
    judgment.resolve({ verdict: "continue", reason: "finish the fixture" });
    f.finishWorkers.resolve();
    await pass;
    await drainDetachedSweepActions();
  }
}

test("W1-T19656 criterion 1: a plan-scoped round awaiting its capacity claim keeps its turn ahead of a newer red head",
  { timeout: 5000 }, () => planRace("claim"));

test("W1-T19656 criterion 2: a plan-scoped round refused before its capacity claim releases its turn to the head behind it",
  { timeout: 5000 }, () => planRace("refuse"));

test("W1-T19656 criterion 3: a plan-scoped round whose body throws before its capacity claim releases its turn",
  { timeout: 5000 }, () => planRace("throw"));

test("W1-T19656 criterion 4: non-plan red and conflicting heads keep their claim order and a plan-merge head takes no turn",
  { timeout: 5000 }, async () => {
    const conflict = red(19653, 40, {
      checksState: "none", redRequiredChecks: undefined, ciFailures: undefined, mergeState: "dirty", mergeableState: "dirty",
      mergeConflict: { files: [{ path: "a.ts", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "head", theirsLog: "main" },
    });
    const newer = red(19654, 20);
    const plan = red(19655, 60, {
      checksState: "green", reviewState: "success", isPlanFiling: true,
      redRequiredChecks: undefined, ciFailures: undefined,
    });
    const f = fixture([{ ts: at(5), step: "review.posted", task_id: plan.taskId, pr_url: plan.prUrl,
      head_sha: plan.headSha, state: "success", capped: false, plan_only: true }]);
    const finishMerge = deferred();
    const newerSettled = deferred();
    const pass = runSweepLightPass([newer, plan, conflict], {
      ...f.deps,
      arm: async (pr) => {
        await finishMerge.promise;
        return f.deps.arm(pr);
      },
      lightPassProgress: (event) => {
        if (event.prNumber === newer.prNumber && event.step === "settled") newerSettled.resolve();
      },
    });
    try {
      await newerSettled.promise;
      assert.deepEqual(f.claims, [conflict.prNumber, newer.prNumber]);
      assert.deepEqual(f.codeRounds, [conflict.prNumber]);
      assert.deepEqual(f.merges, []);
    } finally {
      finishMerge.resolve();
      f.finishWorkers.resolve();
      await pass;
      await drainDetachedSweepActions();
    }
    assert.deepEqual(f.merges, [plan.prNumber]);
  });
