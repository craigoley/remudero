import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { runDaemon, type DaemonDeps, type DaemonFreshness, type RestartAdmission } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD, FRESHNESS_COALESCE_WINDOW_MS, FRESHNESS_MIN_LIFETIME_MS } from "#src/lib/deploy-judge.js";
import {
  OVERDUE_RESTART_LIMIT_MS, OVERDUE_RESTART_SILENCE_MS, overdueRestartHold, readRunningReviewHeartbeats, type RunningReview,
} from "#src/lib/overdue-restart-hold.js";
import { loadPlan } from "#src/lib/plan.js";
import { reviewClaimHeartbeats } from "#src/lib/review.js";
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
  const state = { nowMs: Date.parse("2026-12-24T00:00:00Z"), reviews: [] as RunningReview[], lines: [] as string[], unread: false, standby: false };
  const rows: Array<Record<string, unknown>> = [];
  const hold = overdueRestartHold({
    nowMs: () => state.nowMs, reviews: () => state.reviews,
    standby: () => state.standby,
    heartbeats: async () => {
      if (state.unread) throw new Error("the ledger is gone");
      return reviewClaimHeartbeats(state.lines.map((line) => JSON.parse(line) as Record<string, unknown>), state.nowMs);
    },
    log: (step, extra) => rows.push({ step, ...extra }),
  });
  const pass = (ms: number): void => { state.nowMs += ms; };
  const start = (): void => { state.reviews = [{ prNumber: 7, heads: [HEAD], admittedAtMs: state.nowMs }]; };
  const live = (): void => { state.lines.push(beat(state.nowMs)); };
  /** Asks, lets the look at the heartbeats finish, and asks again. */
  const held = async (): Promise<boolean> => { hold.holds(); await flush(); return hold.holds(); };
  return { state, rows, hold, held, pass, start, live, steps: () => rows.map((row) => row.step) };
}

test("W1-T18594: a due restart holds new reviews after its limit, and one row says since when and for what", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  const dueSince = new Date(f.state.nowMs).toISOString();
  f.pass(OVERDUE_RESTART_LIMIT_MS - 1); f.live();
  assert.equal(await f.held(), false, "inside the limit reviews start as before");
  f.pass(1);
  assert.equal(await f.held(), true);
  f.pass(5 * MINUTE); f.live();
  f.hold.due("d".repeat(40), 1);
  assert.equal(await f.held(), true, "a newer commit joins the same wait");
  assert.deepEqual(f.steps(), ["daemon.overdue_restart.hold_started"]);
  assert.equal(f.rows[0]!.new_sha, NEW_SHA);
  assert.equal(f.rows[0]!.due_since, dueSince);
  assert.deepEqual(f.rows[0]!.waits_for, [{ pr_number: 7, head_sha: HEAD, age_ms: OVERDUE_RESTART_LIMIT_MS, silent_ms: 1 }]);
});

test("W1-T18594: a daemon whose code is current never holds a review", async () => {
  const f = fixture();
  f.start();
  f.pass(10 * OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), false, "no commit was ever reported as waiting");
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), true);
  f.hold.clear("no newer commit waits: up_to_date");
  assert.equal(await f.held(), false);
  assert.equal(f.rows.at(-1)!.reason, "no newer commit waits: up_to_date");
});

test("W1-T18594: a running review that shows no progress ends the hold, and the next one waits twice as long", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), true);
  for (let waited = 0; waited < 3 * OVERDUE_RESTART_SILENCE_MS; waited += 10 * MINUTE) {
    f.pass(10 * MINUTE); f.live();
    assert.equal(await f.held(), true, "a review that beats is waited for, however long it runs");
  }
  f.pass(OVERDUE_RESTART_SILENCE_MS);
  assert.equal(await f.held(), false);
  assert.equal(f.rows.at(-1)!.reason, "a running review shows no progress");
  f.live();
  f.pass(2 * OVERDUE_RESTART_LIMIT_MS - MINUTE); f.live();
  assert.equal(await f.held(), false);
  f.pass(MINUTE);
  assert.equal(await f.held(), true);
});

test("W1-T18594: a review that already hangs when the limit is reached holds nothing", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  for (let n = 0; n < 5; n++) { f.pass(OVERDUE_RESTART_LIMIT_MS); assert.equal(await f.held(), false); }
  assert.deepEqual(f.steps(), []);
});

test("W1-T18594: the silence that ends a hold is measured from the heartbeats on record", async () => {
  const f = fixture();
  const from = f.state.nowMs - 60 * MINUTE;
  for (let n = 0; n <= 20; n++) f.state.lines.push(beat(from + n * MINUTE, "e".repeat(40), "R0"));
  f.state.lines.push(JSON.stringify({ ts: new Date(from).toISOString(), step: "review.stood_down", run_id: "R0", head_sha: "e".repeat(40) }));
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), true);
  f.pass(5 * MINUTE);
  assert.equal(await f.held(), false, "with gaps of a minute on record, five silent minutes are enough");
});

test("W1-T18807 criterion 4: a review that beats keeps the hold, and one that then only waits for memory ends it", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), true);
  f.pass(OVERDUE_RESTART_SILENCE_MS - MINUTE); f.live();
  assert.equal(await f.held(), true, "the review works, so the restart waits for it");
  f.pass(OVERDUE_RESTART_SILENCE_MS - MINUTE);
  assert.equal(await f.held(), true);
  f.pass(MINUTE);
  assert.equal(await f.held(), false, "a wait for memory writes no beat, so new reviews start again");
  assert.equal(f.rows.at(-1)!.reason, "a running review shows no progress");
});

test("W1-T18594: a rotation takes neither a running review's beats nor the measured silence", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}overdue-restart-rotated-`));
  try {
    const nowMs = Date.parse("2026-12-24T02:00:00Z");
    const settled = Array.from({ length: 21 }, (_, n) => beat(nowMs - (80 - n) * MINUTE, "e".repeat(40), "R0"));
    settled.push(JSON.stringify({ ts: new Date(nowMs - 59 * MINUTE).toISOString(), step: "review.stood_down", run_id: "R0", head_sha: "e".repeat(40) }));
    const archive = join(root, `ledger.${new Date(nowMs - 10 * MINUTE).toISOString().replaceAll(":", "-").replaceAll(".", "-")}.ndjson`);
    writeFileSync(archive, [...settled, beat(nowMs - 11 * MINUTE)].join("\n") + "\n");
    const ledger = join(root, "ledger.ndjson");
    const archived = await readRunningReviewHeartbeats(ledger, nowMs);
    assert.equal(archived?.boundMs, 5 * MINUTE, "no live file yet: the archive alone gives the bound");
    writeFileSync(ledger, [beat(nowMs - MINUTE), '{"step":"review.'].join("\n"));
    const both = await readRunningReviewHeartbeats(ledger, nowMs);
    assert.equal(both?.boundMs, 5 * MINUTE);
    assert.equal(both?.newest.get(`R1|${HEAD}`), nowMs - MINUTE);
    mkdirSync(join(root, "a-folder"));
    await assert.rejects(readRunningReviewHeartbeats(join(root, "a-folder"), nowMs), /EISDIR/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T18594: the first review to ask after the limit waits for the look at the heartbeats, and a look that hangs holds nothing", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(f.hold.holds(), true, "held while the first answer is read");
  assert.deepEqual(f.steps(), [], "no row before the answer");
  await flush();
  assert.equal(f.hold.holds(), true);
  assert.deepEqual(f.steps(), ["daemon.overdue_restart.hold_started"]);

  let nowMs = 0;
  const hung = overdueRestartHold({ nowMs: () => nowMs, reviews: () => [{ heads: [HEAD], admittedAtMs: 0 }], standby: () => false,
    heartbeats: () => new Promise(() => {}), log: () => {} });
  hung.due(NEW_SHA, 0);
  nowMs = OVERDUE_RESTART_LIMIT_MS;
  assert.equal(hung.holds(), true);
  nowMs += MINUTE;
  assert.equal(hung.holds(), false);
});

test("W1-T18594: a standby that is switched on while a restart waits ends the hold at once", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), true);
  f.state.standby = true;
  assert.equal(f.hold.holds(), false);
  assert.equal(f.rows.at(-1)!.reason, "a standby can take over");
});

test("W1-T18594: reviews start again when other work still holds the restart after the last review", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 1);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), true);
  f.state.reviews = [];
  f.pass(MINUTE);
  assert.equal(await f.held(), true, "the restart gets its moment");
  f.pass(OVERDUE_RESTART_SILENCE_MS);
  assert.equal(await f.held(), false);
  assert.equal(f.rows.at(-1)!.reason, "the reviews ended, and other work still holds the restart");
});

test("W1-T18594: two builds in flight hold no review back, because the restart would not follow", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 2);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), false);
  f.hold.due(NEW_SHA, 1);
  assert.equal(await f.held(), true);
  f.hold.due(NEW_SHA, 2);
  assert.equal(await f.held(), false);
  assert.equal(f.rows.at(-1)!.reason, "more than one build holds the restart");
});

test("W1-T18594: an unread ledger holds nothing and ends a hold with its reason", async () => {
  const f = fixture();
  f.start();
  f.hold.due(NEW_SHA, 0);
  f.pass(OVERDUE_RESTART_LIMIT_MS); f.live();
  assert.equal(await f.held(), true);
  f.state.unread = true;
  f.pass(MINUTE);
  assert.equal(await f.held(), false);
  assert.match(String(f.rows.at(-1)!.reason), /unread: the ledger is gone/);
});

/** A daemon whose clock and freshness the test moves; `standby` answers the hand-over switch. `idle`: it has no task to run, so the
 *  only light passes are the ones inside its idle sleep. */
async function daemon(standby: () => boolean, idle = false) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}overdue-restart-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, idle ? "[]\n" : "- id: T0\n  title: T0\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/a.ts]\n");
  const rows: Array<Record<string, unknown>> = [];
  const lines: string[] = [];
  const admits: RestartAdmission[] = [];
  const scopes: Array<string | undefined> = [];
  const gates: Array<(kind?: "review" | "plan-review") => boolean> = [];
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
    handoff: { enabled: standby, headroom: () => ({ ok: false, reason: "no standby here" }) } as unknown as DaemonDeps["handoff"],
    runInstall: () => {},
    readLedgerLines: () => lines,
    readReviewHeartbeats: async () => reviewClaimHeartbeats(lines.map((line) => JSON.parse(line) as Record<string, unknown>), nowMs),
    sweep: async (gate) => { if (gate) gates.push(gate); },
    ...(idle ? { readIdleReviewDemand: () => ({ eligible: 1, cadenceMs: 5 }) as ReturnType<NonNullable<DaemonDeps["readIdleReviewDemand"]>> } : {}),
    sweepLight: async (scope) => { if (scope?.admit) { admits.push(scope.admit); scopes.push(scope.scope); } },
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
    rows, run, tick, admits, scopes, gates, now: () => nowMs, handOff: () => handOff!(),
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
  const d = await daemon(() => false);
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
    assert.equal(d.gates.at(-1)!(), false, "a full pass starts none either");
    assert.match(String(admit.heldBy), /waited too long/);
    assert.equal(d.rows.filter((row) => row.step === "daemon.overdue_restart.hold_started").length, 1);
    endReview();
    await d.tick(MINUTE);
    d.handOff();
    assert.equal((await d.run).stopReason, "stale");
  } finally { endReview(); await d.cleanup(); }
});

test("W1-T18594: a pass inside the idle sleep starts no review either once the due restart is overdue", async () => {
  const d = await daemon(() => false, true);
  let endReview = (): void => {};
  try {
    void trackInFlightReview(new Promise<void>((done) => { endReview = done; }), { prNumber: 7, headSha: HEAD, admittedAtMs: d.now() });
    await d.advance();
    // An idle tick takes two turns of the clock, so this daemon saw the commit later: its quiet window passes here.
    await d.tick(FRESHNESS_COALESCE_WINDOW_MS.value);
    for (let n = 0; n < 4; n++) await d.tick();
    assert.equal(d.admits.at(-1)!("review", "light"), true);
    await d.tick(OVERDUE_RESTART_LIMIT_MS);
    assert.deepEqual([...new Set(d.scopes)], ["idle"]);
    assert.equal(d.admits.at(-1)!("review", "light"), false);
    assert.equal(d.admits.at(-1)!("fix-dispatch", "light"), true, "only reviews are held");
  } finally { endReview(); await d.cleanup(); }
});

test("W1-T18594: a daemon that can hand over to a standby holds no review", async () => {
  let standby = true;
  const d = await daemon(() => standby);
  let endReview = (): void => {};
  try {
    void trackInFlightReview(new Promise<void>((done) => { endReview = done; }), { prNumber: 7, headSha: HEAD, admittedAtMs: d.now() });
    await d.advance();
    await d.tick(OVERDUE_RESTART_LIMIT_MS);
    await d.tick();
    const admit = d.admits.at(-1)!;
    assert.equal(admit("review", "light"), true);
    assert.equal(d.rows.some((row) => row.step === "daemon.overdue_restart.hold_started"), false);
    // The switch goes off, the wait passes its limit and holds; switched on again, it lets reviews start at once.
    standby = false;
    await d.tick();
    await d.tick(OVERDUE_RESTART_LIMIT_MS);
    await d.tick();
    assert.equal(admit("review", "light"), false);
    standby = true;
    assert.equal(admit("review", "light"), true);
  } finally { endReview(); await d.cleanup(); }
});
