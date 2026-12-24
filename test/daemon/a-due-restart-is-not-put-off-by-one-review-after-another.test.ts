import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { runDaemon, type DaemonDeps, type DaemonFreshness, type RestartAdmission } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD, FRESHNESS_COALESCE_WINDOW_MS, FRESHNESS_MIN_LIFETIME_MS } from "#src/lib/deploy-judge.js";
import { OVERDUE_RESTART_LIMIT_MS, OVERDUE_RESTART_SILENCE_MS, overdueRestartHold, type RunningReview } from "#src/lib/overdue-restart-hold.js";
import { loadPlan } from "#src/lib/plan.js";
import { trackInFlightReview } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// W1-T18594 — MEASURED 2026-12-23: a daemon with no standby put off a due restart at 226 of 227 decisions in 5.5 hours,
// because each time one review ended another had been admitted.

const MINUTE = 60_000;
const HEAD = "c".repeat(40);
const NEW_SHA = "b".repeat(40);
const beat = (atMs: number, head = HEAD, run = "R1"): string =>
  JSON.stringify({ ts: new Date(atMs).toISOString(), step: "review.heartbeat", run_id: run, head_sha: head, pr_number: 7, phase: "judge" });

/** The hold alone, on a clock and a set of running reviews the test moves. */
function fixture() {
  const state = { nowMs: Date.parse("2026-12-24T00:00:00Z"), reviews: [] as RunningReview[], lines: [] as string[], unread: false };
  const rows: Array<Record<string, unknown>> = [];
  const hold = overdueRestartHold({
    nowMs: () => state.nowMs, reviews: () => state.reviews,
    ledgerLines: () => { if (state.unread) throw new Error("the ledger is gone"); return state.lines; },
    log: (step, extra) => rows.push({ step, ...extra }),
  });
  const pass = (ms: number): void => { state.nowMs += ms; };
  const start = (): void => { state.reviews = [{ prNumber: 7, heads: [HEAD], admittedAtMs: state.nowMs }]; };
  const live = (): void => { state.lines.push(beat(state.nowMs)); };
  return { state, rows, hold, pass, start, live, steps: () => rows.map((row) => row.step) };
}

test("W1-T18594: a due restart holds new reviews after its limit, and one row says since when and for what", () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  const dueSince = new Date(f.state.nowMs).toISOString();
  f.pass(OVERDUE_RESTART_LIMIT_MS - 1); f.live();
  assert.equal(f.hold.holds(), false, "inside the limit reviews start as before");
  f.pass(1);
  assert.equal(f.hold.holds(), true);
  f.pass(5 * MINUTE); f.live();
  f.hold.due("d".repeat(40), 1);
  assert.equal(f.hold.holds(), true, "a newer commit joins the same wait");
  assert.deepEqual(f.steps(), ["daemon.overdue_restart.hold_started"]);
  assert.equal(f.rows[0]!.new_sha, NEW_SHA);
  assert.equal(f.rows[0]!.due_since, dueSince);
  assert.deepEqual(f.rows[0]!.waits_for, [{ pr_number: 7, head_sha: HEAD, age_ms: OVERDUE_RESTART_LIMIT_MS, silent_ms: 1 }]);
});

test("W1-T18594: a daemon whose code is current never holds a review", () => {
  const f = fixture();
  f.start();
  f.pass(10 * OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(f.hold.holds(), false, "no commit was ever reported as waiting");
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(f.hold.holds(), true);
  f.hold.clear("no newer commit waits: up_to_date");
  assert.equal(f.hold.holds(), false);
  assert.equal(f.rows.at(-1)!.reason, "no newer commit waits: up_to_date");
});

test("W1-T18594: a running review that shows no progress ends the hold, and the next one waits twice as long", () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(f.hold.holds(), true);
  for (let waited = 0; waited < 3 * OVERDUE_RESTART_SILENCE_MS; waited += 10 * MINUTE) {
    f.pass(10 * MINUTE); f.live();
    assert.equal(f.hold.holds(), true, "a review that beats is waited for, however long it runs");
  }
  f.pass(OVERDUE_RESTART_SILENCE_MS);
  assert.equal(f.hold.holds(), false);
  assert.equal(f.rows.at(-1)!.reason, "a running review shows no progress");
  f.live();
  f.pass(2 * OVERDUE_RESTART_LIMIT_MS - MINUTE); f.live();
  assert.equal(f.hold.holds(), false);
  f.pass(MINUTE);
  assert.equal(f.hold.holds(), true);
});

test("W1-T18594: a review that already hangs when the limit is reached holds nothing", () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  for (let n = 0; n < 5; n++) { f.pass(OVERDUE_RESTART_LIMIT_MS); assert.equal(f.hold.holds(), false); }
  assert.deepEqual(f.steps(), []);
});

test("W1-T18594: the silence that ends a hold is measured from the heartbeats on record", () => {
  const f = fixture();
  const from = f.state.nowMs - 60 * MINUTE;
  for (let n = 0; n <= 20; n++) f.state.lines.push(beat(from + n * MINUTE, "e".repeat(40), "R0"));
  f.state.lines.push(JSON.stringify({ ts: new Date(from).toISOString(), step: "review.stood_down", run_id: "R0", head_sha: "e".repeat(40) }), '{"step":"review.');
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(f.hold.holds(), true);
  f.pass(5 * MINUTE);
  assert.equal(f.hold.holds(), false, "with gaps of a minute on record, five silent minutes are enough");
});

test("W1-T18594: reviews start again when other work still holds the restart after the last review", () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 1);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(f.hold.holds(), true);
  f.state.reviews = [];
  f.pass(MINUTE);
  assert.equal(f.hold.holds(), true, "the restart gets its moment");
  f.pass(OVERDUE_RESTART_SILENCE_MS);
  assert.equal(f.hold.holds(), false);
  assert.equal(f.rows.at(-1)!.reason, "the reviews ended, and other work still holds the restart");
});

test("W1-T18594: two builds in flight hold no review back, because the restart would not follow", () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 2);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(f.hold.holds(), false);
  f.hold.due(NEW_SHA, 1);
  assert.equal(f.hold.holds(), true);
  f.hold.due(NEW_SHA, 2);
  assert.equal(f.hold.holds(), false);
  assert.equal(f.rows.at(-1)!.reason, "more than one build holds the restart");
});

test("W1-T18594: an unread ledger holds nothing and ends a hold with its reason", () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(f.hold.holds(), true);
  f.state.unread = true;
  f.pass(MINUTE);
  assert.equal(f.hold.holds(), false);
  assert.match(String(f.rows.at(-1)!.reason), /unread: the ledger is gone/);
});

/** A daemon with one light pass open, whose clock and freshness the test moves; `standby` turns the hand-over switch on. */
async function daemon(standby: boolean) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}overdue-restart-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: T0\n  title: T0\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/a.ts]\n");
  const rows: Array<Record<string, unknown>> = [];
  const lines: string[] = [];
  const admits: RestartAdmission[] = [];
  const sleeps: Array<() => void> = [];
  let freshness: DaemonFreshness = { stale: false };
  let stop = false;
  let nowMs = Date.now();
  let handOff: (() => void) | undefined;
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => (stop ? "the test is over" : undefined),
    checkFreshness: () => freshness,
    now: () => new Date(nowMs),
    sleep: () => (stop ? Promise.resolve() : new Promise<void>((wake) => sleeps.push(wake))),
    handoff: { enabled: () => standby, headroom: () => ({ ok: false, reason: "no standby here" }) } as unknown as DaemonDeps["handoff"],
    runInstall: () => {},
    readLedgerLines: () => lines,
    sweepLight: async (scope) => { if (scope?.admit) admits.push(scope.admit); },
    log: (step, extra) => { rows.push({ step, ...extra }); },
    runOne: (id) => new Promise((done) => {
      handOff = () => done({ taskId: id, runId: id, merged: false, verdict: "handed_off", costUsd: 0 });
    }),
  };
  const run = runDaemon(loadPlan(path), deps, { laneCount: 1, pollIntervalMs: 10 });
  let ended = false;
  void run.then(() => { ended = true; });
  const settle = async () => { for (let n = 0; n < 20; n++) await flush(); };
  const tick = async (elapsedMs = 0) => { nowMs += elapsedMs; lines.push(beat(nowMs)); await settle(); for (const wake of sleeps.splice(0)) wake(); await settle(); };
  await settle();
  return {
    rows, run, tick, admits, now: () => nowMs, handOff: () => handOff!(),
    advance: async () => {
      freshness = { stale: true, oldSha: "a".repeat(40), newSha: NEW_SHA, changes: Array.from({ length: DEPLOY_RESTART_SCORE_THRESHOLD.value },
        (_, n) => ({ sha: n.toString(16).padStart(40, "b"), subject: "advance", files: [`src/lib/module-${n}.ts`] })) };
      await tick(FRESHNESS_MIN_LIFETIME_MS);
      await tick(FRESHNESS_COALESCE_WINDOW_MS.value);
    },
    cleanup: async () => {
      stop = true;
      for (let n = 0; n < 50 && !ended; n++) { handOff?.(); for (const wake of sleeps.splice(0)) wake(); await settle(); }
      await run;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("W1-T18594: the daemon admits no new review once its due restart is overdue, and restarts when the last one ends", async () => {
  const d = await daemon(false);
  let endReview = (): void => {};
  try {
    void trackInFlightReview(new Promise<void>((done) => { endReview = done; }), { prNumber: 7, headSha: HEAD, admittedAtMs: d.now() });
    await d.advance();
    await d.tick();
    const admit = d.admits.at(-1)!;
    assert.equal(admit("review", "light"), true, "a restart that just became due still admits reviews");
    await d.tick(OVERDUE_RESTART_LIMIT_MS);
    assert.equal(admit("review", "light-refill"), false, "also in a pass that was admitted before the limit");
    assert.equal(admit("plan-review", "light"), false);
    assert.match(String(admit.heldBy), /waited too long/);
    assert.equal(d.rows.filter((row) => row.step === "daemon.overdue_restart.hold_started").length, 1);
    endReview();
    await d.tick(MINUTE);
    d.handOff();
    assert.equal((await d.run).stopReason, "stale");
  } finally { endReview(); await d.cleanup(); }
});

test("W1-T18594: a daemon that can hand over to a standby holds no review", async () => {
  const d = await daemon(true);
  let endReview = (): void => {};
  try {
    void trackInFlightReview(new Promise<void>((done) => { endReview = done; }), { prNumber: 7, headSha: HEAD, admittedAtMs: d.now() });
    await d.advance();
    await d.tick(OVERDUE_RESTART_LIMIT_MS);
    await d.tick();
    assert.equal(d.admits.at(-1)?.("review", "light"), true);
    assert.equal(d.rows.some((row) => row.step === "daemon.overdue_restart.hold_started"), false);
  } finally { endReview(); await d.cleanup(); }
});
