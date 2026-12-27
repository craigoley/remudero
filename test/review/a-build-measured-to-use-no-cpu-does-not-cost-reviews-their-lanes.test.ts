import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { publishLaneCpuBound, readLaneCpu, type LaneCpuLearnerState, type LaneGovernorPorts } from "#src/lib/lane-governor.js";
import { loadPlan } from "#src/lib/plan.js";
import { selectRuntimeReviewWidth, type ReviewCapacityBounds, type RuntimeReviewCapacityInput } from "#src/lib/review-capacity.js";
import type { RunResult } from "#src/lib/run-result.js";
import { DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// OBSERVED on the Azure host 2026-12-25..27: whenever a build lane's median CPU read exactly 0, no lane bound was recorded
// (679 rows of 679), the policy count of 8 applied, and reviews ran one at a time beside builds that waited on a model.

type HostReviewObservation = ReturnType<NonNullable<RuntimeReviewCapacityInput["readHostObservation"]>>;
const POLICY = DEFAULT_SWEEP_POLICY.reviewCapacity;
const BOUNDS: ReviewCapacityBounds = {
  minWidth: DEFAULT_SWEEP_POLICY.reviewLaneMin, baseWidth: DEFAULT_SWEEP_POLICY.reviewLanes, maxWidth: DEFAULT_SWEEP_POLICY.reviewLaneMax,
};
/** The median host readings of the rows that shed for the worker count. */
const HOST: HostReviewObservation = { memAvailableMib: 12_229, cpuPsiSomeAvg10Pct: 71.19, cpuPsiFullAvg10Pct: 12.84, memoryPsiSomeAvg10Pct: 1.05, hostLoad1: 33.05, hostCpuCount: 8 };

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}no-lane-cpu-`));
  t.after(() => { publishLaneCpuBound(null); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

/** Runs one build through the real daemon, whose lane governor reads `learner` and the counter, and leaves what it published. */
async function daemonLearns(t: TestContext, learner: LaneCpuLearnerState, counterUnread = false): Promise<Record<string, unknown>> {
  const dir = scratch(t);
  const plan = join(dir, "tasks.yaml");
  writeFileSync(plan, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/A.ts]\n");
  const clock = { ms: Date.parse("2026-12-27T10:45:00Z") };
  const rows: Array<Record<string, unknown>> = [];
  let merged = false;
  let usageUsec = 0;
  const laneGovernor: LaneGovernorPorts = {
    mode: () => "shadow",
    read: () => { throw new Error("memory unread in this test"); },
    cpuCount: () => 8,
    cpuUsageUsec: () => (counterUnread ? null : (usageUsec += 1_000)),
    loadCpuLearner: () => ({ learner, source: "restored" }),
  };
  publishLaneCpuBound(null);
  await runDaemon(loadPlan(plan), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => merged,
    log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
    runOne: async (id: string) => { clock.ms += 10_000; merged = true;
      return { taskId: id, merged: true, verdict: "merged", costUsd: 0, prUrl: "https://x" } as unknown as RunResult; },
    sleep: async () => {},
    now: () => new Date((clock.ms += 1_000)),
    laneGovernor,
  } as unknown as DaemonDeps, { max: 1, laneCount: 2, pollIntervalMs: 1000 });
  const target = rows.find((row) => row.step === "dispatch.lane_target" && row.lane_cpu_source !== undefined);
  assert.ok(target, "the lane governor read the CPU");
  return target;
}

/** The width of six samples in a row through the reader the sweep calls, on whatever the daemon published, and the last row. */
function widths(t: TestContext, host: Partial<HostReviewObservation> = {}) {
  const root = scratch(t);
  const rows: Array<Record<string, unknown>> = [];
  const seen = Array.from({ length: 6 }, (_, sample) => selectRuntimeReviewWidth({
    root, queueDepth: 9, activeWorkers: 12, cpuPhaseReviewWorkers: 1, nowMs: Date.parse("2026-12-27T11:00:00Z") + sample * 301_000,
    ledgerLines: [], policy: POLICY, ...BOUNDS, cpuWeightShare: 0.274,
    log: (step, extra) => { if (step === "review.capacity") rows.push(extra ?? {}); }, readHostObservation: () => ({ ...HOST, ...host }),
  }));
  return { seen, row: rows.at(-1)! };
}

/** 64 samples, as on the host: one build more or less cannot move the median. */
const history = (idle: number, perBuild: number): LaneCpuLearnerState => ({ idle: Array(64).fill(idle), perClass: { implement: Array(64).fill(perBuild) } });

test("W1-T19408 criterion 1: a build lane measured to use no CPU costs reviews none of their base lanes", async (t) => {
  const target = await daemonLearns(t, history(3.525, 0));
  assert.equal(target.lane_cpu_per_lane, 0, "fixture: the measured figure is zero");
  assert.equal(target.lane_cpu_bound, null, "a zero figure still has no quotient");
  const { seen, row } = widths(t);
  assert.deepEqual(seen, seen.map(() => BOUNDS.baseWidth), "eleven other workers cost no review lane");
  assert.equal(row.lanes_use_no_cpu, true, "the row says why no count applied");
  assert.equal(row.worker_budget, null);
});

test("W1-T19408 criterion 2: invariant:unmeasured-keeps-the-policy-count", async (t) => {
  const cases: Array<[string, LaneCpuLearnerState, boolean]> = [
    ["the counter cannot be read now", history(3.525, 0), true],
    ["other work leaves the host no CPU", history(8, 0), false],
  ];
  for (const [name, learner, unread] of cases) {
    await daemonLearns(t, learner, unread);
    const { seen, row } = widths(t);
    assert.equal(seen.at(-1), BOUNDS.minWidth, `${name}: the policy count sheds as before`);
    assert.equal(row.worker_budget, POLICY.hostWorkerBudget, name);
  }
  // A daemon run measures the build it runs, so the history that holds none is read on its own.
  const unmeasured = readLaneCpu({ idle: Array(64).fill(3.525), perClass: {} }, { cpuCount: () => 8, cpuUsageUsec: () => 1_000 }, 0, []);
  publishLaneCpuBound(unmeasured.bound, unmeasured.noLaneCpu);
  assert.equal(widths(t).seen.at(-1), BOUNDS.minWidth, "no build has been measured: the policy count sheds as before");
});

test("W1-T19408 criterion 3: invariant:pressure-still-sheds", async (t) => {
  await daemonLearns(t, history(3.525, 0));
  const sheds: Array<[string, Partial<HostReviewObservation>]> = [
    ["memory-reserve", { memAvailableMib: POLICY.workerMemoryReserveMib - 1 }],
    ["memory-pressure", { memoryPsiSomeAvg10Pct: POLICY.memoryPsiHighPct }],
    ["cpu-pressure", { cpuPsiFullAvg10Pct: 90, cpuPsiSomeAvg10Pct: 91 }],
  ];
  for (const [reason, host] of sheds) {
    assert.ok(Math.min(...widths(t, host).seen) < BOUNDS.baseWidth, `${reason} sheds a lane`);
  }
});
