// W1-T15435: the daemon loop awaited its lifetime-pressure judging (a live-ledger read, filing history and an LLM
// judge per shard). On 2026-11-30 that held one settle 1,742,843 ms and a selection phase 60 min, so RESTART_REQUESTED
// and the freshness restart went unread. The judging now runs detached; a task in a running judge is not sent again.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";

import { createDetachedLifetimePressure, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import type { Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const result = (id: string): RunResult => ({ taskId: id, runId: id, merged: false, verdict: "no_pr", costUsd: 0 });

/** A daemon whose pressured tasks' judgings each wait on their own deferred; `pressured` names who is signaled. */
function harness(opts: { pressured: Set<string>; judge?: (ids: string[]) => Promise<void>; extra?: () => Partial<DaemonDeps>; laneCount?: number; max?: number; boundMs?: number }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15435-`));
  scratch.push(root);
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, ["A", "B"].map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const rows: Array<Record<string, unknown>> = [];
  const judgings: Array<{ ids: string[]; done: ReturnType<typeof deferred<void>> }> = [];
  const state = { stop: false, now: Date.now() };
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => state.stop ? "cleanup" : undefined,
    checkFreshness: () => ({ stale: false }),
    isLifetimeCapExceeded: (id) => opts.pressured.has(id),
    onLifetimePressure: async (tasks) => {
      const ids = tasks.map((task) => task.id).sort();
      const done = deferred<void>();
      judgings.push({ ids, done });
      if (opts.judge) return opts.judge(ids);
      await done.promise;
    },
    now: () => new Date(state.now),
    sleep: async () => { state.now += 60_000; await delay(1); },
    runOne: async (id) => result(id),
    log: (step, extra) => { rows.push({ step, ...extra }); },
    ...opts.extra?.(),
  };
  const run = runDaemon(loadPlan(planPath), deps, { laneCount: opts.laneCount ?? 2, pollIntervalMs: 5, ...(opts.max === undefined ? {} : { max: opts.max }),
    ...(opts.boundMs === undefined ? {} : { sweepWallClockBoundMs: opts.boundMs }) });
  const ticks = () => rows.filter((row) => row.step === "daemon.tick").length;
  const finish = async (): Promise<void> => {
    state.stop = true;
    for (const judging of judgings) judging.done.resolve();
    await run;
  };
  return { rows, judgings, ticks, finish, run };
}

const waitFor = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 2000 && !done(); i++) await delay(2); };

/** Every lifetime-pressure flush site in runDaemon, by the line just above it, and whether it awaits the flush. */
function flushSites(): Array<{ above: string; awaited: boolean }> {
  const lines = readFileSync(join(REPO_ROOT, "src/lib/daemon.ts"), "utf8").split("\n");
  return lines.flatMap((line, i) => /\bflushLifetimePressure\(\);/.test(line)
    ? [{ above: lines.slice(Math.max(0, i - 8), i).join("\n"), awaited: /\bawait\s+flushLifetimePressure\(/.test(line) }] : []);
}

test("W1-T15435 a tick does not wait for a running lifetime-pressure judge", async () => {
  // Every flush site starts the judging and moves on: the flush is synchronous and none awaits it. The sites are the
  // settle, the idle and governor-deferred selection flushes (driven below and in the next two tests), and the
  // target-job reservation flush (W1-T14600), which paces past core selection while a reserved lane waits.
  const sites = flushSites();
  assert.equal(sites.length, 4, `positive control: the census sees every flush site (${sites.length})`);
  assert.deepEqual(sites.filter((site) => site.awaited), [], "no flush site awaits the judging");
  assert.ok(sites.some((site) => site.above.includes("reservedForTargetJob && dispatchSet.length === 0")),
    "the target-job reservation flush is one of the censused sites");
  assert.match(readFileSync(join(REPO_ROOT, "src/lib/daemon.ts"), "utf8"), /const flushLifetimePressure = \(\): void =>/,
    "the flush returns void, so a site cannot await the judge through it");

  const h = harness({ pressured: new Set(["A", "B"]) });
  try {
    await waitFor(() => h.judgings.length > 0);
    assert.deepEqual(h.judgings[0]!.ids, ["A", "B"], "the flush hands both pressured tasks to the judging");
    const ticksAtJudging = h.ticks();
    await waitFor(() => h.ticks() >= ticksAtJudging + 3);
    assert.ok(h.ticks() >= ticksAtJudging + 3, `the loop keeps ticking while the judging runs (${ticksAtJudging} -> ${h.ticks()})`);
  } finally {
    await h.finish();
  }
});

/** The judging starts at the flush the scenario reaches; the loop must keep ticking while it runs. */
async function keepsTicking(h: ReturnType<typeof harness>, progress: () => number, why: string): Promise<void> {
  try {
    await waitFor(() => h.judgings.length > 0);
    assert.deepEqual(h.judgings[0]!.ids, ["A", "B"], `${why}: the flush hands both pressured tasks to the judging`);
    const at = progress();
    await waitFor(() => progress() >= at + 3);
    assert.ok(progress() >= at + 3, `${why}: the loop keeps passing this flush while the judging runs (${at} -> ${progress()})`);
    assert.equal(h.judgings.length, 1, `${why}: the running judging is not started again`);
  } finally {
    await h.finish();
  }
}

test("W1-T15435 a judging started at the idle selection flush never holds the next tick", async () => {
  // Every task has an open PR: nothing is dispatched, so the nothing-runnable flush starts the judging.
  const h = harness({ pressured: new Set(["A", "B"]), extra: () => ({ isOpenPr: () => 7, runOne: async () => { throw new Error("nothing is dispatched"); } }) });
  await keepsTicking(h, () => h.rows.filter((row) => row.step === "dispatch.skipped" && row.reason === "open-pr").length, "idle flush");
});

test("W1-T15435 a judging started at the governor-deferred selection flush never holds the next tick", async () => {
  // The tick's gate reading admits, and the fresh per-candidate reading defers: no candidate is admitted.
  let reads = 0;
  const h = harness({ pressured: new Set(["A", "B"]), extra: () => ({
    checkQueueGovernor: () => (++reads % 2 === 0 ? { deferred: true, observedOpenCount: 23, wipLimit: 20 } : undefined),
    runOne: async () => { throw new Error("nothing is admitted"); },
  }) });
  await keepsTicking(h, () => reads, "governor-deferred flush");
});

const task = (id: string) => ({ id, title: id, repo: "remudero", type: "implement", verify: "auto", depends_on: [], status: "queued" }) as unknown as Task;

/** The flush the loop calls, over a hook whose every call waits on its own deferred. */
function detached() {
  const calls: Array<{ ids: string[]; done: ReturnType<typeof deferred<void>> }> = [];
  const rows: Array<Record<string, unknown>> = [];
  const pressure = createDetachedLifetimePressure(async (tasks) => {
    const done = deferred<void>();
    calls.push({ ids: tasks.map((t) => t.id).sort(), done });
    await done.promise;
  }, (step, extra) => { rows.push({ step, ...extra }); });
  const pending = new Map<string, Task>();
  const signal = (...ids: string[]) => { for (const id of ids) pending.set(id, task(id)); };
  return { calls, rows, pressure, pending, signal };
}

test("W1-T15435 a task signaled while its judge runs is judged once and again by the next flush", async () => {
  const d = detached();
  d.signal("A", "B");
  const first = d.pressure.flush(d.pending);
  assert.deepEqual(d.calls.map((c) => c.ids), [["A", "B"]]);
  d.signal("A", "B");
  assert.equal(d.pressure.flush(d.pending), undefined, "a task already being judged is not sent to a second judge");
  assert.equal(d.calls.length, 1);
  assert.deepEqual([...d.pending.keys()].sort(), ["A", "B"], "the re-signaled tasks stay pending");
  d.calls[0]!.done.resolve();
  await first;
  assert.deepEqual([...d.pressure.judging], [], "a settled run frees its tasks");
  const second = d.pressure.flush(d.pending);
  assert.deepEqual(d.calls.map((c) => c.ids), [["A", "B"], ["A", "B"]], "the next flush after the run settles judges them");
  d.calls[1]!.done.resolve();
  await second;
});

test("W1-T15435 pressure signaled during a running judge is judged by the next flush", async () => {
  const d = detached();
  d.signal("A");
  const first = d.pressure.flush(d.pending);
  d.signal("A", "B");
  const second = d.pressure.flush(d.pending);
  assert.deepEqual(d.calls.map((c) => c.ids), [["A"], ["B"]], "B is judged while A's judging still runs, and A is not sent again");
  assert.deepEqual([...d.pending.keys()], ["A"], "A waits for its own run to settle, none lost");
  for (const call of d.calls) call.done.resolve();
  await Promise.all([first, second]);
});

test("W1-T15435 a detached lifetime-pressure judge that throws still writes its failed row", async () => {
  const h = harness({ pressured: new Set(["A", "B"]), judge: async () => { await delay(5); throw new Error("judge refused"); } });
  try {
    await waitFor(() => h.rows.some((row) => row.step === "dispatch.lifetime_pressure.failed"));
  } finally {
    await h.finish();
  }
  // Every judge run threw: once the loop has stopped and the runs settled, each wrote exactly one failed row naming its tasks.
  await waitFor(() => h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed").length === h.judgings.length);
  const failed = h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
  assert.ok(h.judgings.length >= 1, "positive control: the judge ran");
  assert.equal(failed.length, h.judgings.length, `one failed row per failed judge run (${failed.length} rows, ${h.judgings.length} runs)`);
  for (const row of failed) {
    assert.deepEqual([...(row.tasks as string[])].sort(), ["A", "B"]);
    assert.equal(row.error, "judge refused");
  }
  // A bounded run (`rmd daemon --max 1`) whose judge rejects only after the loop has reached its bound: the CLI exits
  // once runDaemon returns (src/lib/flush-exit.ts), so the run returns only after the failed row is written.
  let rejected = false;
  const bounded = harness({ pressured: new Set(["A"]), max: 1, judge: async () => { await delay(50); rejected = true; throw new Error("judge refused late"); } });
  assert.equal((await bounded.run).stopReason, "max_reached", "positive control: the bound ended the run");
  assert.ok(rejected, "runDaemon returned only after the late judge settled");
  assert.deepEqual(bounded.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed").map((row) => [row.tasks, row.error]),
    [[["A"], "judge refused late"]], "the late failure is reported before the run returns");
});

test("W1-T15435 a bounded run waits for a detached judge that rejects after the loop returns", async () => {
  // `rmd daemon --max 1`: B's run reaches the bound while A's judging is still running. The CLI exits as soon as
  // runDaemon returns (src/lib/flush-exit.ts), so the summary must not return before the judge has settled and reported.
  let rejected = false;
  const h = harness({ pressured: new Set(["A"]), max: 1, judge: async () => { await delay(50); rejected = true; throw new Error("judge refused late"); } });
  const summary = await h.run;
  assert.equal(summary.stopReason, "max_reached", "positive control: the bound ended the run");
  assert.ok(h.judgings.length >= 1, "positive control: the judge was started");
  assert.ok(rejected, "runDaemon returned only after the judge settled");
  const failed = h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
  assert.equal(failed.length, 1, "its failed row is written before the run returns");
  assert.deepEqual(failed[0]!.tasks, ["A"]);
  assert.equal(failed[0]!.error, "judge refused late");
});

test("W1-T15435 a bounded run names a judge still running at the stop bound instead of hanging on it", async () => {
  const never = new Promise<void>(() => {});
  const h = harness({ pressured: new Set(["A"]), max: 1, boundMs: 20, judge: () => never });
  const summary = await h.run;
  assert.equal(summary.stopReason, "max_reached");
  const failed = h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
  assert.equal(failed.length, 1, "the outlived judging is reported once");
  assert.deepEqual(failed[0]!.tasks, ["A"]);
  assert.equal(failed[0]!.error, "still judging at the 20 ms stop bound; left unjudged");
});
