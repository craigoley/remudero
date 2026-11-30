// W1-T15435: the daemon loop awaited its lifetime-pressure judging (a live-ledger read, filing history and an LLM
// judge per shard). On 2026-11-30 that held one settle 1,742,843 ms and a selection phase 60 min, so RESTART_REQUESTED
// and the freshness restart went unread. The judging now runs detached; a task in a running judge is not sent again.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const result = (id: string): RunResult => ({ taskId: id, runId: id, merged: false, verdict: "no_pr", costUsd: 0 });

/** A daemon whose pressured tasks' judgings each wait on their own deferred; `pressured` names who is signaled. */
function harness(opts: { pressured: Set<string>; judge?: (ids: string[]) => Promise<void> }) {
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
  };
  const run = runDaemon(loadPlan(planPath), deps, { laneCount: 2, pollIntervalMs: 5 });
  const ticks = () => rows.filter((row) => row.step === "daemon.tick").length;
  const finish = async (): Promise<void> => {
    state.stop = true;
    for (const judging of judgings) judging.done.resolve();
    await run;
  };
  return { rows, judgings, ticks, finish };
}

const waitFor = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 2000 && !done(); i++) await delay(2); };

test("W1-T15435 a tick does not wait for a running lifetime-pressure judge", async () => {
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
    const failed = h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
    assert.ok(failed.length >= 1);
    assert.deepEqual([...(failed[0]!.tasks as string[])].sort(), ["A", "B"]);
    assert.equal(failed[0]!.error, "judge refused");
  } finally {
    await h.finish();
  }
});
