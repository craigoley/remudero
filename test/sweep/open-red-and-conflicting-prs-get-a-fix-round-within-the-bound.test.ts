/**
 * W1-T15998. A light pass runs one `runSweep` per pull request, so the shared fix capacity went to whichever walk
 * reached its claim first: a PR that had waited an hour lost to one opened a minute ago, pass after pass. Red and
 * conflicting heads now claim in the order they have waited. Capacity and strike refusals are the claim's own.
 *
 * Every pass below uses the production fix admission controller on an injected memory reading with room for exactly
 * one fix, and the longest-waiting heads get the slowest live read, so a first-come claim would hand the slot away.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { FLOW_OPEN_REPAIR_WAIT_BOUND_MS, openRepairAges } from "#src/lib/flow-gardener.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import * as sweep from "#src/lib/sweep.js";

const MINUTE = 60_000;
const T0 = Date.parse("2026-11-04T12:00:00.000Z");
const MAIN = "m".repeat(40);
const FLOOR_MIB = 1024;
const ONE_FIX_MIB = FLOOR_MIB + 2048;

type Row = Record<string, unknown>;

function view(prNumber: number, openedAt: number, fields: Partial<sweep.OpenPrView> = {}): sweep.OpenPrView {
  const taskId = `W1-T${90_000 + prNumber}`;
  return {
    prNumber, prUrl: `https://github.com/example/fixture/pull/${prNumber}`, taskId,
    headRefName: `run-${taskId}-1793666131000`, headSha: String(prNumber).padStart(40, "a"),
    checksState: "green", reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    createdAt: new Date(openedAt).toISOString(), lastActivityAt: new Date(openedAt).toISOString(), ...fields,
  };
}

const red = (prNumber: number, openedAt: number, fields: Partial<sweep.OpenPrView> = {}): sweep.OpenPrView =>
  view(prNumber, openedAt, { checksState: "red", redRequiredChecks: ["ci"],
    ciFailures: [{ name: "ci", conclusion: "FAILURE", logTail: "AssertionError: expected 1 to equal 2" }], ...fields });

const conflicting = (prNumber: number, openedAt: number): sweep.OpenPrView =>
  view(prNumber, openedAt, { checksState: "none", mergeState: "dirty", mergeableState: "dirty",
    mergeConflict: { files: [{ path: "a.ts", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "head", theirsLog: "main" } });

/** `slow` names the PRs whose live read answers late, so their walks reach the claim after every other one. */
function fixture(slow: readonly number[] = [], rows: Row[] = []) {
  const ledger: Row[] = [...rows];
  const state = { now: T0, availableMib: ONE_FIX_MIB };
  const dispatched: number[] = [];
  const armed: number[] = [];
  const running: Array<() => void> = [];
  const deps: sweep.SweepDeps = {
    ledgerPath: "/nonexistent-for-this-fixture/ledger.ndjson", runId: "fix-claim-order-test", now: () => state.now,
    readLedger: () => ledger,
    appendLine: (_path, row) => { ledger.push({ ts: new Date(state.now).toISOString(), ...row }); },
    arm: (pr) => { armed.push(pr.prNumber); }, close: () => assert.fail("cannot close"), escalate: () => {},
    readMainTip: () => MAIN, readActiveWorkerCount: () => 0,
    readFixPressure: () => ({ availableMib: state.availableMib, floorMib: FLOOR_MIB }),
    readLiveState: async (pr) => {
      if (slow.includes(pr.prNumber)) await sleep(40);
      return { ok: true, state: "OPEN" };
    },
    // The worker keeps its slot until the pass is over, as a running fix child does.
    dispatchFix: (pr) => {
      dispatched.push(pr.prNumber);
      ledger.push({ ts: new Date(state.now).toISOString(), step: "fix.dispatch", task_id: pr.taskId, pr_number: pr.prNumber,
        head_sha: pr.headSha });
      return new Promise<void>((resolve) => { running.push(resolve); });
    },
  };
  const pass = async (prs: sweep.OpenPrView[]) => {
    await withLiveWritesAllowed(async () => {
      await sweep.runSweepLightPass(prs, deps);
      for (const finish of running.splice(0)) finish();
      await sweep.drainDetachedSweepActions();
    });
  };
  const disposed = (prNumber: number) => ledger.findLast((row) => row.step === "sweep.disposed" && row.pr_number === prNumber);
  return { ledger, state, deps, dispatched, armed, pass, disposed };
}

test("open red and conflicting prs get a fix round within the bound", async () => {
  const oldRed = red(15101, T0 - 55 * MINUTE);
  const oldConflict = conflicting(15102, T0 - 50 * MINUTE);
  const young = [15103, 15104, 15105].map((n) => red(n, T0 - MINUTE));
  // Listed newest first, as GitHub lists open pull requests.
  const open = [...young, oldConflict, oldRed];
  const f = fixture([oldRed.prNumber, oldConflict.prNumber]);
  const waitedMs = new Map<number, number>();

  for (let passIndex = 0; passIndex < open.length; passIndex++) {
    f.state.now = T0 + passIndex * 4 * MINUTE;
    const before = f.dispatched.length;
    await f.pass(open);
    assert.equal(f.dispatched.length, before + 1, "one slot admits one round per pass");
    const prNumber = f.dispatched.at(-1)!;
    waitedMs.set(prNumber, f.state.now - Date.parse(open.find((pr) => pr.prNumber === prNumber)!.createdAt!));
  }

  assert.deepEqual(f.dispatched.slice(0, 2), [oldRed.prNumber, oldConflict.prNumber], "the longest waits go first");
  for (const pr of open) {
    const waited = waitedMs.get(pr.prNumber);
    assert.ok(waited !== undefined && waited <= FLOW_OPEN_REPAIR_WAIT_BOUND_MS, `#${pr.prNumber} waited ${waited}ms`);
  }
});

test("open red and conflicting prs get a fix round within the bound: a latest round restarts the wait", async () => {
  const recentlyFixed = red(15111, T0 - 300 * MINUTE);
  const waiting = red(15112, T0 - 40 * MINUTE);
  const f = fixture([waiting.prNumber], [{ ts: new Date(T0 - 5 * MINUTE).toISOString(), step: "fix.done",
    task_id: recentlyFixed.taskId, pr_number: recentlyFixed.prNumber, head_sha: "b".repeat(40) }]);

  await f.pass([recentlyFixed, waiting]);

  assert.deepEqual(f.dispatched, [waiting.prNumber]);
});

// The fix rung's own rows name their PR by URL (`repair_pr_url`, `pr_url`) or by task alone, never `pr_number`.
for (const [shape, naming] of [
  ["repair_pr_url", (pr: sweep.OpenPrView) => ({ repair_pr_url: pr.prUrl })],
  ["task_id alone", () => ({})],
] as const) {
  test(`open red and conflicting prs get a fix round within the bound: a round row naming ${shape} restarts the wait`, async () => {
    const recentlyFixed = red(15121, T0 - 300 * MINUTE);
    const waiting = red(15122, T0 - 40 * MINUTE);
    const f = fixture([waiting.prNumber], [{ ts: new Date(T0 - 5 * MINUTE).toISOString(), step: "fix.dispatch",
      task_id: recentlyFixed.taskId, head_sha: "b".repeat(40), ...naming(recentlyFixed) }]);

    await f.pass([recentlyFixed, waiting]);

    assert.deepEqual(f.dispatched, [waiting.prNumber]);
  });
}

test("open green prs are handled as before", async () => {
  const oldRed = red(15201, T0 - 55 * MINUTE);
  const oldConflict = conflicting(15202, T0 - 50 * MINUTE);
  const green = view(15203, T0 - MINUTE, { reviewState: "success" });

  const turns = sweep.fixClaimTurns([green, oldConflict, oldRed], []);
  assert.deepEqual([...turns.keys()], [oldRed.prNumber, oldConflict.prNumber], "only red and conflicting heads take turns");

  const verdict: Row = { ts: new Date(T0 - MINUTE).toISOString(), step: "review.posted", task_id: green.taskId,
    pr_number: green.prNumber, pr_url: green.prUrl, head_sha: green.headSha, state: "success", capped: false };
  const alone = fixture([], [verdict]);
  await alone.pass([green]);
  const mixed = fixture([oldRed.prNumber, oldConflict.prNumber], [verdict]);
  await mixed.pass([green, oldConflict, oldRed]);

  assert.deepEqual(alone.armed, [green.prNumber]);
  assert.deepEqual(mixed.armed, alone.armed);
  for (const key of ["disposition", "acted", "stand_down_reason", "arm_outcome"]) {
    assert.equal(mixed.disposed(green.prNumber)?.[key], alone.disposed(green.prNumber)?.[key], key);
  }
});

test("a fix round refused by budget or host memory admission still waits and names its refusal", async () => {
  const spent = red(15301, T0 - 90 * MINUTE, { priorStrikes: 99 });
  const older = red(15302, T0 - 55 * MINUTE);
  const younger = red(15303, T0 - MINUTE);
  const f = fixture([spent.prNumber, older.prNumber]);

  await f.pass([younger, older, spent]);

  // The head out of strikes is refused however long it has waited, and it holds nobody else's turn.
  assert.deepEqual(f.dispatched, [older.prNumber]);
  assert.equal(f.disposed(spent.prNumber)?.blocker, "strikes-exhausted");
  assert.match(String(f.disposed(spent.prNumber)?.reason), /^fix strikes exhausted/);
  assert.equal(f.disposed(younger.prNumber)?.acted, false);
  assert.match(String(f.disposed(younger.prNumber)?.stand_down_reason), /^live host capacity exhausted for this light pass/);

  // With no room at all, the longest wait does not dispatch past the refusal either.
  const full = fixture();
  full.state.availableMib = FLOOR_MIB - 1;
  await full.pass([older, younger]);
  assert.deepEqual(full.dispatched, []);
  for (const pr of [older, younger]) {
    assert.match(String(full.disposed(pr.prNumber)?.stand_down_reason), /^live host capacity exhausted for this light pass/);
  }
});

test("the open repair wait bound stays at sixty minutes", async () => {
  assert.equal(FLOW_OPEN_REPAIR_WAIT_BOUND_MS, 60 * MINUTE);
  const older = red(15401, T0 - 59 * MINUTE);
  const younger = red(15402, T0 - MINUTE);
  const census = (nowMs: number) => ({ ok: true, complete: true, observedAtMs: nowMs, window: [],
    open: [older, younger].map((pr) => ({ number: pr.prNumber, createdAtMs: Date.parse(pr.createdAt!),
      headRefName: pr.headRefName!, checksState: "FAILURE", mergeable: "MERGEABLE" })) });
  const overBound = (rows: Row[], nowMs: number) =>
    openRepairAges(census(nowMs) as never, rows, nowMs, T0 - 120 * MINUTE).prs.filter((pr) => pr.over_bound).map((pr) => pr.pr);
  // The measure itself: a 59 minute wait is inside the bound, a 61 minute wait is over it.
  assert.deepEqual(overBound([], T0), []);
  assert.deepEqual(overBound([], T0 + 2 * MINUTE), [older.prNumber]);

  const f = fixture([older.prNumber]);
  await f.pass([younger, older]);

  assert.deepEqual(overBound(f.ledger, T0 + 2 * MINUTE), []);
});
