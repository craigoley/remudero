/**
 * W1-T15426 — the CPU learner's history outlives a daemon restart, and a least-squares fit reads busy hosts.
 *
 * The 11-30 RECON: `lane_cpu_bound` was null on 418 of 418 rows. The medians learn the baseline only from intervals in
 * which no lane runs, and a busy fleet daemon restarted eleven times that day, starting from nothing each time. The
 * history is now saved in the state dir and restored at boot, and every closed interval (mixed classes included) feeds
 * a fit recorded on the lane target row. The fit is record-only here: a replay judges it before it may bind.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  defaultLaneGovernorPorts, DISPATCH_LANE_CPU_CLASS, fitLaneBound, fitLaneCpu, initialLaneCpuLearner, LANE_CPU_LEARNER_FILE,
  laneCpuPayload, laneTarget, learnLaneCpu, readLaneCpu, loadLaneCpuLearner, publishLaneCpuBound, relabelLaneCpu, REVIEW_LANE_CPU_CLASS,
  saveLaneCpuLearner, type LaneCpuLearnerState, type LaneGovernorPorts, type RunningLane,
} from "#src/lib/lane-governor.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const lanes = (builds: number, reviews: number): RunningLane[] => [
  ...Array.from({ length: builds }, (_, i) => ({ id: `build-${i}`, cls: DISPATCH_LANE_CPU_CLASS })),
  ...Array.from({ length: reviews }, (_, i) => ({ id: `review-${i}`, cls: REVIEW_LANE_CPU_CLASS })),
];

/** A busy host: never idle, never one class alone. 1.5 CPUs of non-lane work, 2 per build, 0.5 per review. */
function busyHistory(): LaneCpuLearnerState {
  let state = initialLaneCpuLearner();
  let atMs = 0, usageUsec = 0;
  const mix: Array<[number, number]> = [[1, 1], [2, 1], [1, 3], [3, 2], [2, 4], [4, 1]];
  state = learnLaneCpu(state, { atMs, usageUsec, lanes: lanes(...mix[0]!), closes: true });
  for (const [i, [b, r]] of mix.entries()) {
    const cpus = 1.5 + 2 * b + 0.5 * r;
    atMs += 10_000;
    usageUsec += cpus * 10_000 * 1000;
    state = learnLaneCpu(state, { atMs, usageUsec, lanes: lanes(b, r), closes: true });
    const following = mix[i + 1];
    if (following) state = relabelLaneCpu(state, lanes(...following));
  }
  return state;
}

test("W1-T15426 criterion 2: a busy host with no idle interval still yields a fit and the bound it implies", () => {
  const state = busyHistory();
  assert.equal(state.idle.length, 0, "the host was never idle");
  assert.deepEqual(state.perClass, {}, "no single-class interval: the medians learn nothing");
  assert.equal(state.intervals?.length, 6, "every closed interval is recorded, mixed classes included");
  const fit = fitLaneCpu(state);
  assert.equal(fit.fitted, true);
  if (!fit.fitted) return;
  assert.ok(Math.abs(fit.baselineCpus - 1.5) < 1e-9, `baseline ${fit.baselineCpus}`);
  assert.ok(Math.abs(fit.perLaneCpus[DISPATCH_LANE_CPU_CLASS]! - 2) < 1e-9);
  assert.ok(Math.abs(fit.perLaneCpus[REVIEW_LANE_CPU_CLASS]! - 0.5) < 1e-9);
  const row = laneCpuPayload(state, 8, "fresh");
  assert.equal(row.lane_cpu_bound, null, "the medians' bound stays unlearned");
  assert.equal(row.lane_cpu_fit_bound, 3, "the fit's bound: (8 - 1.5) / 2");
  assert.equal(row.lane_cpu_fit_intervals, 6);
  assert.deepEqual(row.lane_cpu_fit_per_lane, { implement: 2, review: 0.5 });

  // An exact integer quotient the elimination lands a few ulps under: cpu.stat reads 2.5, 4 and 4.5 CPUs at build and
  // review counts (1,1), (2,1) and (2,2) on 8 CPUs. The fit is baseline 0.5 and 1.5 per build, so (8 - 0.5) / 1.5 = 5,
  // where the raw floating quotient 4.99999... would floor to 4.
  const exact: LaneCpuLearnerState = { idle: [], perClass: {}, intervals: [
    { counts: { implement: 1, review: 1 }, cpus: 2.5 }, { counts: { implement: 2, review: 1 }, cpus: 4 },
    { counts: { implement: 2, review: 2 }, cpus: 4.5 }] };
  const exactRow = laneCpuPayload(exact, 8, "fresh");
  assert.equal(exactRow.lane_cpu_fit_baseline, 0.5);
  assert.deepEqual(exactRow.lane_cpu_fit_per_lane, { implement: 1.5, review: 0.5 });
  assert.equal(exactRow.lane_cpu_fit_bound, 5, "the fit's bound: (8 - 0.5) / 1.5, not floored to 4 by rounding");
  // The snap forgives only the fit's own rounding: a quotient genuinely short of an integer still floors.
  assert.equal(fitLaneBound(8, 0.5, 1.5 * (1 + 1e-9)), 4, "a real shortfall is not snapped up");
  assert.equal(fitLaneBound(8, 0.5000000000000011, 1.5000000000000009), 5);
  assert.equal(fitLaneBound(8, 0.5, 0), null, "no per-lane figure: no bound");
});

test("W1-T15426 criterion 2: intervals that cannot tell the unknowns apart read underdetermined, never a guess", () => {
  assert.deepEqual(fitLaneCpu(initialLaneCpuLearner()), { fitted: false, intervals: 0, reason: "no-intervals" });
  const same = { idle: [], perClass: {}, intervals: [1, 2, 3].map(() => ({ counts: { implement: 2, review: 2 }, cpus: 5 })) };
  assert.deepEqual(fitLaneCpu(same), { fitted: false, intervals: 3, reason: "underdetermined" });
  const few = { idle: [], perClass: {}, intervals: [{ counts: { implement: 1 }, cpus: 3 }] };
  assert.deepEqual(fitLaneCpu(few), { fitted: false, intervals: 1, reason: "underdetermined" });
  assert.equal(laneCpuPayload(same, 8, "fresh").lane_cpu_fit_unfit, "underdetermined");
  const noImplement = { idle: [], perClass: {}, intervals: [0, 1, 2].map((r) => ({ counts: { review: r }, cpus: 1 + r })) };
  assert.equal(laneCpuPayload(noImplement, 8, "fresh").lane_cpu_fit_bound, null, "no build history: no fit bound");
});

test("W1-T15426 criterion 3: the fit is record-only — the lane target reads the medians alone", () => {
  const state = busyHistory();
  // The reading every admission takes: the medians, unlearned on this busy host, so no CPU bound forms from the fit.
  const reading = readLaneCpu(state, { cpuCount: () => 8, cpuUsageUsec: () => state.last!.usageUsec }, state.last!.atMs + 1, lanes(4, 1));
  assert.deepEqual(reading.cpu, { baselineCpus: null, perLaneCpus: null });
  assert.equal(reading.bound, null);
  const result = laneTarget({ inFlight: 1, memory: { unread: "test" }, cpuCount: 8, previous: { target: 6 }, cpu: reading.cpu });
  assert.equal(result.target, 6, "unread memory holds the previous target, as before: the fit's 3 does not bind");
  assert.equal(laneCpuPayload(state, 8, "fresh").lane_cpu_fit_bound, 3, "the fit is on the row");
});

test("W1-T15426 criterion 1: the saved history loads back without the open interval, and a bad file starts fresh", (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15426-store-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(loadLaneCpuLearner(dir), { learner: initialLaneCpuLearner(), source: "fresh" });
  const state = { ...busyHistory(), idle: [1, 1.2] };
  assert.ok(state.last !== undefined);
  saveLaneCpuLearner(dir, state);
  const { last: _open, ...history } = state;
  assert.deepEqual(loadLaneCpuLearner(dir), { learner: history, source: "restored" });

  writeFileSync(join(dir, LANE_CPU_LEARNER_FILE), "{not json");
  assert.match(loadLaneCpuLearner(dir).source, /^unreadable: /);
  for (const bad of [{ idle: ["x"], perClass: {} }, { idle: [], perClass: [] }, { idle: [], perClass: { a: [1] }, intervals: [{ cpus: 1 }] },
    { idle: [], perClass: { a: [Number.NaN] } }]) {
    writeFileSync(join(dir, LANE_CPU_LEARNER_FILE), JSON.stringify(bad));
    const read = loadLaneCpuLearner(dir);
    assert.equal(read.source, "unreadable: not a CPU learner history");
    assert.deepEqual(read.learner, initialLaneCpuLearner());
  }
  const denied = loadLaneCpuLearner(dir, () => { throw Object.assign(new Error("EACCES: denied"), { code: "EACCES" }); });
  assert.equal(denied.source, "unreadable: EACCES: denied");
  assert.equal(loadLaneCpuLearner(dir, () => { throw "odd"; }).source, "unreadable: odd");

  // The real ports read and write the same file.
  const ports = defaultLaneGovernorPorts(dir);
  ports.saveCpuLearner!({ idle: [2], perClass: { implement: [1] } });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, LANE_CPU_LEARNER_FILE), "utf8")), { idle: [2], perClass: { implement: [1] } });
  assert.deepEqual(ports.loadCpuLearner!(), { learner: { idle: [2], perClass: { implement: [1] } }, source: "restored" });
});

async function daemonRun(ports: LaneGovernorPorts, dir: string, max = 3) {
  const planFile = join(dir, "tasks.yaml");
  const task = (id: string) => `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`;
  writeFileSync(planFile, task("A") + task("B") + task("C"));
  const rows: Array<Record<string, unknown>> = [];
  const merged = new Set<string>();
  const clock = { ms: Date.parse("2026-11-30T00:00:00Z") };
  publishLaneCpuBound(null);
  const summary = await runDaemon(loadPlan(planFile), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id: string) => merged.has(id),
    log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
    runOne: async (id: string) => { clock.ms += 10_000; merged.add(id);
      return { taskId: id, merged: true, verdict: "merged", costUsd: 0, prUrl: "https://x" } as unknown as RunResult; },
    sleep: async () => {},
    now: () => new Date((clock.ms += 1_000)),
    laneGovernor: ports,
  } as unknown as DaemonDeps, { max, laneCount: 2, pollIntervalMs: 1000 });
  publishLaneCpuBound(null);
  return { summary, rows, targets: rows.filter((row) => row.step === "dispatch.lane_target") };
}

test("W1-T15426 criterion 1: in runDaemon a restart reads the saved history, its first lane target row binds on it, and learning saves", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15426-daemon-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let usageUsec = 0;
  const saved: LaneCpuLearnerState[] = [];
  const ports: LaneGovernorPorts = {
    mode: () => "shadow",
    read: () => { throw new Error("memory unread in this test"); },
    cpuCount: () => 8,
    cpuUsageUsec: () => (usageUsec += 5_000_000),
    loadCpuLearner: () => ({ learner: { idle: [1, 1, 1], perClass: { implement: [1, 1] } }, source: "restored" }),
    saveCpuLearner: (learner) => { saved.push(learner); },
  };
  const { summary, targets } = await daemonRun(ports, dir);
  assert.equal(summary.stopReason, "max_reached");
  assert.ok(targets.length >= 1);
  assert.equal(targets[0]!.lane_cpu_source, "restored");
  assert.equal(targets[0]!.lane_cpu_idle_samples, 3);
  assert.equal(targets[0]!.lane_cpu_bound, 7, "the restored medians bind at once: (8 - 1) / 1, no relearning");
  assert.ok(saved.length >= 1, "a closed interval saved the history");
  assert.ok(saved.every((learner) => learner.idle.length >= 3), "each save carries the restored history forward");

  // A load that throws, and a save that throws: the daemon still runs, and the rows say so.
  const broken: LaneGovernorPorts = { ...ports,
    loadCpuLearner: () => { throw new Error("disk gone"); },
    saveCpuLearner: () => { throw new Error("read-only"); } };
  const again = await daemonRun(broken, dir);
  assert.equal(again.summary.stopReason, "max_reached");
  assert.equal(again.targets[0]!.lane_cpu_source, "unreadable: disk gone");
  assert.equal(again.targets.at(-1)!.lane_cpu_save_failed, "read-only", "a later row names the failed save");

  // `--max 1`, and the disk fills on the run's LAST lane close: no target row follows that save, so a failure only
  // buffered for the next row would leave with the daemon. It is recorded when it happens.
  let saves = 0;
  const lastCloseFails: LaneGovernorPorts = { ...ports,
    saveCpuLearner: (learner) => {
      saves += 1;
      if ((learner.intervals ?? []).some((row) => (row.counts[DISPATCH_LANE_CPU_CLASS] ?? 0) > 0)) {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
    } };
  const once = await daemonRun(lastCloseFails, dir, 1);
  assert.equal(once.summary.stopReason, "max_reached");
  assert.ok(saves >= 2, `the history saved before the build closed, then failed on its close (${saves} saves)`);
  const lastTargetRow = once.rows.findLastIndex((row) => row.step === "dispatch.lane_target" && row.lane_cpu_source !== undefined);
  const failedRows = once.rows.flatMap((row, i) => row.lane_cpu_save_failed === undefined ? [] : [{ row, i }]);
  assert.equal(failedRows.length, 1, "the failed save is recorded once");
  assert.equal(failedRows[0]!.row.step, "dispatch.lane_target");
  assert.equal(failedRows[0]!.row.lane_cpu_save_failed, "ENOSPC: no space left on device, write");
  assert.ok(failedRows[0]!.i > lastTargetRow, "the failure came after the run's last target row, and is still on the ledger");
});
