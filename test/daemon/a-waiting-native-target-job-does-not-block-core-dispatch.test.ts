/**
 * W1-T14598 — A WAITING NATIVE TARGET JOB NEVER ENDS THE TICK BEFORE CORE DISPATCH.
 *
 * Regression tests for behaviour W1-T14600 shipped. They drive the REAL `runDaemon` and the REAL
 * `runBoundedTargetJob`, so each held outcome comes from its production producer; only that job's ports, the core
 * worker, the clock and the log are faked.
 */
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { test } from "node:test";

import { runBoundedTargetJob, runDaemon, type BoundedTargetJobPorts, type DaemonDeps } from "#src/lib/daemon.js";
import type { DrainSummary, TargetJobRecord } from "#src/lib/drain.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const JOB = { taskId: "WRECK-T1", origin: "product:prd_x/pbuild_y", repo: "wreckterra" };

/** Why the entered job holds; neither starts a run, and both keep the job pending. */
type Hold = "drain declined for capacity" | "dispatch claim unreadable";

function plan(ids: readonly string[], repo = "remudero"): Plan {
  const tasks = ids.map((id) => ({
    id, title: id, repo, depends_on: [], type: "implement", verify: "auto", risk: "low",
    status: "queued", attempts: 0, files: [`src/${id}.ts`],
  }) as unknown as Task);
  return { tasks, byId: new Map(tasks.map((t) => [t.id, t])) } as unknown as Plan;
}

async function drive(opts: { hold: Hold; core: readonly string[]; ticks: number; kick?: string; wipDeferred?: boolean }) {
  const events: Array<[number, "core" | "target", string]> = [];
  const rows: Array<{ step: string; reason?: unknown }> = [];
  const done = new Set<string>();
  const states: string[] = [];
  let kick = opts.kick;
  let tick = 0;
  let record: TargetJobRecord | undefined;
  const log = (step: string, fields: Record<string, unknown> = {}) => {
    if (step === "daemon.tick") tick++;
    rows.push({ step, reason: fields.reason });
  };
  const ports: BoundedTargetJobPorts = {
    readJob: () => (record ? { state: "found", record } : { state: "absent" }),
    writeJob: (next) => { record = next; },
    admit: () => ({ state: "native", owner: "o" }),
    syncPlan: async () => ({ plan: plan([JOB.taskId], JOB.repo) }),
    claimHeld: async () => (opts.hold === "dispatch claim unreadable" ? undefined : false),
    execution: () => ({ state: "unknown" }),
    drain: async () => ({ stopReason: "memory_governor_deferred" }) as DrainSummary,
    clearKick: () => assert.fail("a held job keeps its marker"),
    log,
    nowIso: () => "2026-11-24T00:00:00.000Z",
  };
  const deps = {
    ...hostIndependentDaemonDeps(),
    sleep: async () => { await flush(); },
    refreshMerged: () => (id: string) => done.has(id),
    checkFreshness: () => ({ stale: false }),
    checkStop: () => (tick > opts.ticks ? "test tick cap" : undefined),
    readLedgerLines: () => [],
    ...(opts.wipDeferred ? { openPrCount: () => 1 } : {}),
    pendingKicks: () => (kick === undefined ? [] : [{ taskId: kick, origin: "console:operator" }]),
    clearKick: () => { kick = undefined; },
    pendingTargetJobs: () => [JOB],
    runTargetJob: async (job: typeof JOB) => {
      events.push([tick, "target", job.taskId]);
      const outcome = await runBoundedTargetJob(job, ports);
      states.push(outcome.state);
      return outcome;
    },
    log,
    runOne: async (id: string): Promise<RunResult> => {
      events.push([tick, "core", id]);
      await flush();
      done.add(id);
      return { taskId: id, runId: `${id}-run`, merged: true, verdict: "merged", costUsd: 0 } as RunResult;
    },
  } as unknown as DaemonDeps;
  await runDaemon(plan(opts.core), deps,
    { laneCount: 1, max: 10, pollIntervalMs: 1000, ...(opts.wipDeferred ? { wipLimit: 1 } : {}) });
  return { events, states, rows };
}

test("W1-T14598: a deferred native job lets core dispatch run in the same tick", async () => {
  // Deferred by the daemon's own capacity gate: the job is never entered and core takes the tick.
  const gated = await drive({ hold: "drain declined for capacity", core: ["C1"], ticks: 1, wipDeferred: true });
  assert.equal(gated.rows.find((r) => r.step === "target_job.capacity_deferred")?.reason, "wip budget");
  assert.deepEqual(gated.events, [[1, "core", "C1"]]);

  // Entered and held without starting a run: core dispatches after it, in that same tick.
  for (const hold of ["drain declined for capacity", "dispatch claim unreadable"] as const) {
    const run = await drive({ hold, core: ["C1"], ticks: 1 });
    assert.deepEqual(run.states, ["held"], hold);
    assert.deepEqual(run.events, [[1, "target", "WRECK-T1"], [1, "core", "C1"]], hold);
  }
});

test("W1-T14598: a core kick runs before a native target job", async () => {
  const run = await drive({ hold: "drain declined for capacity", core: ["C1", "C2"], ticks: 2, kick: "C2" });
  // C2 is second in the plan, so only the kick puts it first. Its tick never enters the job; the next one does.
  assert.deepEqual(run.events, [[1, "core", "C2"], [2, "target", "WRECK-T1"], [2, "core", "C1"]]);
});
