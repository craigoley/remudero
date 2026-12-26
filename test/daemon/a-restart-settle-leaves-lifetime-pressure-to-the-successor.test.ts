// W1-T14788: after a decided restart the settle leaves its lifetime-pressure judging to the successor, whose own
// selection re-signals the same tasks. Measured 2026-11-25: the predecessor's settle awaited that judging 542,001 ms
// after the restart was decided, and the standby waited 802,337 ms for its promote marker.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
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

function harness(underLifetimePressure = true) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t14788-`));
  scratch.push(root);
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, ["A", "B"].map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const rows: Array<Record<string, unknown>> = [];
  const settles = new Map(["A", "B"].map((id) => [id, deferred<RunResult>()]));
  const judging = deferred<void>();
  const state = { started: 0, judged: [] as string[][], judgingDone: false, stop: false, now: Date.now(),
    armed: undefined as { origin: string; requestedAt: string; codeSha: string } | undefined };
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => state.stop ? "cleanup" : undefined,
    checkFreshness: () => ({ stale: false }),
    consumeRestartRequest: () => { const request = state.armed ?? null; state.armed = undefined; return request; },
    isLifetimeCapExceeded: () => underLifetimePressure,
    onLifetimePressure: async (tasks) => {
      state.judged.push(tasks.map((task) => task.id));
      await judging.promise;
      state.judgingDone = true;
    },
    now: () => new Date(state.now),
    sleep: async () => { state.now += 60_000; await delay(1); },
    runOne: (id, options) => {
      state.started++;
      const settled = settles.get(id)!.promise;
      options!.onChild!({ started: true, runId: id, dir: root, pid: process.pid, settled,
        abort: async () => { throw new Error("a requested restart never aborts a child"); } });
      return settled;
    },
    log: (step, extra) => { rows.push({ step, ...extra }); },
  };
  const run = runDaemon(loadPlan(planPath), deps, { laneCount: 2, pollIntervalMs: 5 });
  const finish = async (): Promise<void> => {
    state.stop = true;
    judging.resolve();
    for (const [id, settle] of settles) settle.resolve(result(id));
    await run;
  };
  return { rows, settles, judging, state, run, finish };
}

const waitFor = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 2000 && !done(); i++) await delay(2); };
const handoffStep = "dispatch.lifetime_pressure.left_to_successor";

test("W1-T14788 records restart lifetime-pressure handoff separately and still awaits without restart", async (t) => {
  for (const pressure of ["pending", "running", "none"] as const) {
    await t.test(pressure === "none" ? "restart without lifetime pressure" : `restart with ${pressure} lifetime pressure`, async () => {
      const h = harness(pressure !== "none");
      try {
        await waitFor(() => h.state.started >= 2);
        assert.equal(h.state.started, 2, "both runs started as children");
        if (pressure === "running") {
          for (const [id, settle] of h.settles) settle.resolve(result(id));
          await waitFor(() => h.state.judged.length > 0);
          assert.deepEqual(h.state.judged.map((tasks) => [...tasks].sort()), [["A", "B"]]);
        }
        h.state.armed = { origin: "progress-watchdog", requestedAt: new Date(h.state.now).toISOString(), codeSha: "c".repeat(40) };
        const summary = await Promise.race([h.run, delay(10_000, undefined, { ref: false })]);
        assert.equal(summary?.stopReason, "stale", "the decided restart exits without waiting for judging");
        assert.equal(h.state.judgingDone, false);
        assert.equal(h.state.judged.length, pressure === "running" ? 1 : 0, "the predecessor did not start another judge");
        const exit = h.rows.find((r) => r.step === "daemon.freshness_exit");
        assert.ok(exit, "positive control: the restart exited through the freshness exit");
        const handoffs = h.rows.filter((r) => r.step === handoffStep);
        assert.deepEqual(handoffs.map((r) => [...(r.tasks as string[])].sort()),
          pressure === "none" ? [] : [["A", "B"]]);
        assert.equal(Object.hasOwn(exit, "lifetime_pressure_left_to_successor"), false);
      } finally {
        await h.finish();
      }
    });
  }

  await t.test("normal shutdown settles outstanding judging without a handoff", async () => {
    const h = harness();
    try {
      await waitFor(() => h.state.started >= 2);
      assert.equal(h.state.started, 2, "both runs started as children");
      for (const [id, settle] of h.settles) settle.resolve(result(id));
      await waitFor(() => h.state.judged.length > 0);
      assert.deepEqual([...h.state.judged[0]!].sort(), ["A", "B"], "the settle hands both pressured tasks to the judging");
      const ticksAtJudging = h.rows.filter((r) => r.step === "daemon.tick").length;
      await waitFor(() => h.rows.filter((r) => r.step === "daemon.tick").length > ticksAtJudging);
      assert.ok(h.rows.filter((r) => r.step === "daemon.tick").length > ticksAtJudging, "a new tick starts while the judging runs");
      assert.equal(h.state.judgingDone, false, "the judging had not ended when the loop went on");
      h.state.stop = true;
      await waitFor(() => h.rows.some((r) => r.step === "daemon.stop"));
      assert.ok(h.rows.some((r) => r.step === "daemon.stop"), "positive control: the daemon entered ordinary shutdown");
      assert.equal(await Promise.race([h.run.then(() => "settled"), delay(25, "waiting")]), "waiting");
      h.judging.resolve();
      assert.equal((await h.run).stopReason, "stopped");
      assert.equal(h.state.judgingDone, true, "normal shutdown waited for judging");
    } finally {
      await h.finish();
    }
    assert.equal(h.rows.some((r) => r.step === "daemon.freshness_exit"), false, "no restart was decided");
    assert.equal(h.rows.some((r) => r.step === handoffStep), false, "no restart handed judging off");
  });
});
