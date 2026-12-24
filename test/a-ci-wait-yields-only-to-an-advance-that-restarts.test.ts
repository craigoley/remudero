import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";
import { runDaemon, type DaemonDeps, type DaemonFreshness } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD, FRESHNESS_COALESCE_WINDOW_MS, FRESHNESS_MIN_LIFETIME_MS } from "#src/lib/deploy-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import { trackInFlightReview } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { RunResult } from "#src/run-task.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// W1-T5037 — MEASURED 2026-09-28..30: ~31 of 113 build verdicts were freshness_yield handoffs of a CI wait: a run that
// yielded to a low-weight advance gave up its wait with no restart following.
// W1-T18536 — MEASURED 2026-12-23: 42 builds of two daemons gave way to a heavy advance that the daemon itself deferred,
// because reviews ran in it or no standby could take over. The same build was then started again, up to 16 seconds later.
// So a run no longer judges an advance: the daemon answers it, from the decision that would really restart it.

type Stale = Extract<DaemonFreshness, { stale: true }>;
type Ask = () => Stale | undefined;

/** An advance of `commits` source commits; undefined stands for one whose commits could not be read. */
function advance(commits: number | undefined): Stale {
  return {
    stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40),
    ...(commits === undefined ? {} : {
      changes: Array.from({ length: commits }, (_, n) => ({ sha: n.toString(16).padStart(40, "b"), subject: "advance", files: [`src/lib/module-${n}.ts`] })),
    }),
  };
}
const HEAVY = DEPLOY_RESTART_SCORE_THRESHOLD.value;

/** A daemon with no usable standby, whose lanes stay in this process until the test ends them. */
async function daemon(lanes: number, tasks: number) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}restart-awaits-run-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, Array.from({ length: tasks }, (_, n) => `T${n}`).map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const rows: Array<Record<string, unknown>> = [];
  const asks = new Map<string, Ask>();
  const ends = new Map<string, (handedOff: boolean) => void>();
  let freshness: DaemonFreshness = { stale: false };
  let stop = false;
  let nowMs = Date.now();
  const sleeps: Array<() => void> = [];
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => (stop ? "the test is over" : undefined),
    checkFreshness: () => freshness,
    now: () => new Date(nowMs),
    sleep: () => (stop ? Promise.resolve() : new Promise<void>((wake) => sleeps.push(wake))),
    handoff: { enabled: () => false, headroom: () => ({ ok: false, reason: "no standby here" }) } as unknown as DaemonDeps["handoff"],
    runInstall: () => {},
    log: (step, extra) => { rows.push({ step, ...extra }); },
    runOne: (id, options) => new Promise<RunResult>((done) => {
      asks.set(id, options!.restartAwaitsRun!);
      ends.set(id, (handedOff) => done({ taskId: id, runId: id, merged: !handedOff, verdict: handedOff ? "handed_off" : "merged", costUsd: 0 }));
    }),
  };
  const run = runDaemon(loadPlan(path), deps, { laneCount: lanes, pollIntervalMs: 10 });
  let ended = false;
  void run.then(() => { ended = true; });
  const settle = async () => { for (let n = 0; n < 20; n++) await flush(); };
  const tick = async (elapsedMs = 0) => { nowMs += elapsedMs; await settle(); sleeps.shift()?.(); await settle(); };
  await settle();
  return {
    rows, run, tick,
    started: () => [...asks.keys()],
    ask: (id: string) => asks.get(id)!(),
    end: async (id: string, handedOff = false) => { ends.get(id)!(handedOff); await settle(); },
    advance: async (value: DaemonFreshness, afterMs = FRESHNESS_MIN_LIFETIME_MS) => {
      freshness = value;
      await tick(afterMs);
      await tick(FRESHNESS_COALESCE_WINDOW_MS.value);
    },
    last: () => rows.findLast((row) => row.step === "daemon.freshness_decision"),
    cleanup: async () => {
      stop = true;
      for (let n = 0; n < 50 && !ended; n++) {
        for (const end of ends.values()) end(false);
        for (const wake of sleeps.splice(0)) wake();
        await settle();
      }
      await run;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("W1-T5037: a low-weight advance does not end the CI wait of a build run", async () => {
  const d = await daemon(1, 2);
  try {
    await d.advance(advance(1));
    assert.equal(d.last()?.action, "defer");
    assert.equal(d.ask("T0"), undefined);
  } finally { await d.cleanup(); }
});

test("W1-T5037: a reading that is not stale never yields", async () => {
  const d = await daemon(1, 1);
  try {
    await d.advance({ stale: false, notStale: { arm: "up_to_date" } });
    assert.equal(d.ask("T0"), undefined);
  } finally { await d.cleanup(); }
});

for (const [name, value] of [
  ["an advance that alone carries the restart threshold's worth of commits", advance(HEAVY)],
  ["an advance whose commits could not be read", advance(undefined)],
] as const) {
  test(`W1-T18536: ${name} asks the only build of a due daemon to give way`, async () => {
    const d = await daemon(1, 2);
    try {
      await d.advance(value);
      assert.equal(d.last()?.action, "defer", "the build itself keeps the daemon busy");
      assert.equal(d.ask("T0"), value);
    } finally { await d.cleanup(); }
  });
}

test("W1-T18536: a daemon that may restart still gets its turn: the build gives way and the restart follows at once", async () => {
  const d = await daemon(1, 2);
  let restarted = false;
  try {
    await d.advance(advance(HEAVY));
    assert.ok(d.ask("T0"));
    await d.end("T0", true);
    assert.equal((await d.run).stopReason, "stale");
    restarted = true;
    assert.deepEqual(d.started(), ["T0"], "the freed lane took no other build before the restart");
  } finally { if (!restarted) await d.cleanup(); }
});

test("W1-T18536: a build is not sent back while a review keeps the daemon from its restart", async () => {
  const d = await daemon(1, 2);
  let endReview = (): void => {};
  try {
    void trackInFlightReview(new Promise<void>((done) => { endReview = done; }));
    await d.advance(advance(HEAVY));
    assert.deepEqual(d.last()?.busy_reasons, ["lanes", "reviews"]);
    assert.equal(d.ask("T0"), undefined, "the review would still hold the restart");
    endReview();
    await d.tick();
    assert.ok(d.ask("T0"), "with the review over, the build alone holds it");
  } finally { endReview(); await d.cleanup(); }
});

test("W1-T18536: a build is not sent back while another build keeps the daemon from its restart", async () => {
  const d = await daemon(2, 2);
  try {
    assert.deepEqual(d.started(), ["T0", "T1"]);
    await d.advance(advance(HEAVY));
    assert.equal(d.ask("T0"), undefined);
    assert.equal(d.ask("T1"), undefined);
    await d.end("T1");
    await d.tick();
    assert.ok(d.ask("T0"), "the last build in flight is the only thing left to wait for");
  } finally { await d.cleanup(); }
});

test("W1-T18536: a build is not sent back inside the least daemon lifetime", async () => {
  const d = await daemon(1, 2);
  try {
    await d.advance(advance(HEAVY), 1_000);
    assert.equal(d.last()?.action, "defer");
    assert.equal(d.ask("T0"), undefined);
  } finally { await d.cleanup(); }
});
