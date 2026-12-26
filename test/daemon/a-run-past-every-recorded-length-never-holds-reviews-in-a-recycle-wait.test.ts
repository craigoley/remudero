/**
 * W1-T17794: a recycle waits for the runs in flight and admits only reviews that end before the first of them. OBSERVED
 * 2026-12-22: one build had run longer than every recorded build, so it had no predicted end, and every review was refused
 * until it stepped aside. These tests read real lock files and ledger lines through the daemon's own admission.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { recycleWaitAdmission } from "#src/lib/daemon.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-22T00:36:00.000Z");
const RECYCLE = "PAUSE requested: container recycle (deploy/recycle-container.sh)";
const REVIEW_MS = 1_500_000;
type Row = { step: string; extra: Record<string, unknown> };

/** Recorded builds took 1800 s, 2400 s and 3000 s. `ages` names each build in flight and its age in seconds. */
function admission(t: TestContext, ages: Record<string, number>, builds = [1800, 2400, 3000]) {
  const { dir } = ownedFixtureDir(t, "recycle-wait-past-history-");
  const inflight = join(dir, "inflight");
  mkdirSync(inflight);
  for (const [task, ageS] of Object.entries(ages)) {
    writeFileSync(join(inflight, `${task}.lock`), JSON.stringify({ run_id: `run-${task}`, startedAt: fixedClock(NOW - ageS * 1000).iso() }));
  }
  const rows: Row[] = [];
  const admit = recycleWaitAdmission({
    ledgerLines: builds.map((s, i) => JSON.stringify({ ts: fixedClock(NOW - 86_400_000).iso(), run_id: `old-${i}`, step: "implement.done", worker_duration_ms: s * 1000 })),
    stateDir: dir, lengthsMs: { review: REVIEW_MS, "plan-review": REVIEW_MS }, nowMs: (() => { let n = NOW; return () => (n += 1000); })(), paused: () => RECYCLE,
  }, (step, extra = {}) => rows.push({ step, extra }));
  return { admit, rows, end: (task: string) => rmSync(join(inflight, `${task}.lock`)) };
}

test("W1-T17794: a build that has outlived every recorded length does not hold the reviews of a recycle wait", (t) => {
  const { admit, rows, end } = admission(t, { "W1-T1": 24_489 });
  assert.equal(admit("review", "light"), true);
  assert.equal(admit("plan-review", "light"), true);
  assert.deepEqual(rows.map((r) => [r.step, r.extra.runs_in_flight, r.extra.runs_beyond_history]),
    [["daemon.recycle_wait.review_admitted", 1, 1], ["daemon.recycle_wait.review_admitted", 1, 1]]);
  assert.equal(admit("fix-dispatch", "light"), false, "only reviews are let in");
  assert.equal(admit("dispatch-refill", "light"), false);
  end("W1-T1");
  assert.equal(admit("review", "light"), false, "once that build ends no further review extends the wait");
});

test("W1-T17794: a review still has to end before the first build whose end is predicted", (t) => {
  assert.equal(admission(t, { "W1-T1": 24_489, "W1-T2": 600 }).admit("review"), true, "it ends before W1-T2 does");
  assert.equal(admission(t, { "W1-T1": 24_489, "W1-T2": 2_350 }).admit("review"), false, "it would outlast W1-T2");
});

test("W1-T17794: with no recorded build length a recycle wait still refuses every review", (t) => {
  const { admit, rows } = admission(t, { "W1-T1": 24_489 }, []);
  assert.equal(admit("review", "light"), false);
  assert.equal(rows[0]?.extra.runs_beyond_history, 0, "nothing measured is not the same as outliving the record");
});
