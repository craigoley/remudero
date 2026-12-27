import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fixedClock, systemClock } from "#src/lib/clock.js";
import { PR_TERMINAL_STEP } from "#src/lib/ledger-carry.js";
import { readLedgerUnionRecords } from "#src/lib/ledger-union.js";
import { blockerClearedRow, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { BLOCKER_CLEARED_STEP, blockerDwellFromLedger } from "#src/lib/pr-blocker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { sweepPrTerminalRung } from "#src/run-task.js";
import { writeLedger, type LedgerFixture } from "#test/helpers/ledger-fixture.js";

const MINUTE = 60_000;
const prUrl = (pr: number) => `https://github.com/acme/remudero/pull/${pr}`;
const iso = (at: number) => fixedClock(at).iso();
const record = (ts: string, step: string, fields: Record<string, unknown> = {}) =>
  ({ ts, run_id: "sweep-test", task_id: "SWEEP", step, ...fields });

test("W1-T15382 follow-up: run-task supplies blocker history to ledger carry", t => {
  const end = systemClock.now() - MINUTE;
  const start = end - 3 * MINUTE;
  const observed = record(iso(start + MINUTE), "sweep.disposed", {
    pr_number: 41, pr_url: prUrl(41), head_sha: "a".repeat(40),
    disposition: "conflicted", acted: false, blocker: "conflict", blocker_since: iso(start),
  });
  const { path } = writeLedger([observed], { scope: t });
  const github = { prByRef: () => assert.fail("the daemon already observed the closed PR") };
  const tickRead = { closedPrs: [{ prNumber: 41, prUrl: prUrl(41), state: "merged" as const, at: iso(end) }] };
  assert.equal(sweepPrTerminalRung(github, path, "sweep-close", tickRead).appended, 1);
  assert.equal(sweepPrTerminalRung(github, path, "sweep-next", tickRead).appended, 0);

  const rows = readLedgerLines(path); // ledger-read-intent: live
  const history = rows.filter(row => row.step === BLOCKER_CLEARED_STEP);
  assert.deepEqual(history.map(row => [row.run_id, row.pr_number, row.blocker, row.blocker_since, row.cleared_at, row.dwell_ms]),
    [["sweep-close", 41, "conflict", iso(start), iso(end), 3 * MINUTE]]);
  assert.equal(rows.filter(row => row.step === PR_TERMINAL_STEP).length, 1);
});

function commonHistory(now: number, firstPr: number) {
  return Array.from({ length: MAX_RETAINED_LINES_PER_STEP }, (_, index) => ({
    ...record(iso(now - MINUTE + index), BLOCKER_CLEARED_STEP),
    ...blockerClearedRow({ pr: firstPr + index, blocker: "awaiting-ci", startMs: now - 2 * MINUTE + index, endMs: now - MINUTE + index }),
  }));
}

function rotate(fixture: LedgerFixture, now: number) {
  fixture.append([record(iso(now), "cli.invoked", { verb: "status", args: ["x".repeat(120_000)] })]);
  assert.equal(rotateLedger(fixture.path, { ceilingBytes: 100_000, smoothingWindowMs: 0, now: () => fixedClock(now).date() }).rotated, true);
  const live = readLedgerLines(fixture.path); // ledger-read-intent: live
  assert.equal(live.some(row => row.step === "ledger.rotation_shed"), false);
  return live;
}

function crowdedHistory(t: TestContext, retained: Record<string, unknown>[] = []) {
  const now = systemClock.now();
  const rare = {
    ...record(iso(now - 10 * MINUTE), BLOCKER_CLEARED_STEP),
    ...blockerClearedRow({ pr: 41, blocker: "conflict", startMs: now - 70 * MINUTE, endMs: now - 10 * MINUTE }),
  };
  return { now, fixture: writeLedger([rare, ...retained, ...commonHistory(now, 1000)], { scope: t }) };
}

test("W1-T15382 follow-up: blocker history survives ledger rotation and restart", t => {
  const { now, fixture } = crowdedHistory(t);
  rotate(fixture, now);
  fixture.append(commonHistory(now + MINUTE, 2000));
  const restarted = rotate(fixture, now + MINUTE);
  const dwell = blockerDwellFromLedger(restarted);
  assert.deepEqual(dwell.get("conflict"), [60 * MINUTE]);
  assert.equal(dwell.get("awaiting-ci")?.length, MAX_RETAINED_LINES_PER_STEP - 1);
  assert.ok(dwell.get("awaiting-ci")?.every(sample => sample === MINUTE));
});

test("W1-T15382 follow-up: existing retained ledger rows remain available across rotation", async t => {
  const ts = iso(systemClock.now() - 5 * MINUTE);
  const retained = [
    record(ts, "verdict", { task_id: "W1-T41", verdict: "refused" }),
    record(ts, "fix.done", { pr_number: 52, pr_url: prUrl(52), outcome: "pushed" }),
    record(ts, "review.posted", { pr_url: prUrl(52), head_sha: "b".repeat(40), state: "success" }),
    record(ts, "sweep.disposed", { pr_number: 52, pr_url: prUrl(52), head_sha: "b".repeat(40), disposition: "awaiting-ci" }),
  ];
  const { now, fixture } = crowdedHistory(t, retained);
  const live = rotate(fixture, now);
  const retainedSteps = new Set(retained.map(row => row.step));
  assert.deepEqual(live.filter(row => typeof row.step === "string" && retainedSteps.has(row.step)), retained);
  const archived = await readLedgerUnionRecords(fixture.dir, { includeLive: false, step: BLOCKER_CLEARED_STEP });
  assert.equal(archived.filter(row => row.blocker === "awaiting-ci").length, MAX_RETAINED_LINES_PER_STEP);
  assert.ok(live.some(row => row.step === BLOCKER_CLEARED_STEP && row.pr_number === 41));
});
