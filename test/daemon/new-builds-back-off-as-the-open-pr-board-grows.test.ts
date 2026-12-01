import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { join } from "node:path";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { laneDispatchBudget, runDrain, type DrainDeps } from "#src/lib/drain.js";

type RunResult = Awaited<ReturnType<DrainDeps["runOne"]>>;
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { DEFAULT_OPEN_PR_BUILD_BACKOFF, loadDefaultPolicy, validatePolicy } from "#src/lib/policy.js";
import {
  OPEN_PR_BUILD_BACKOFF_STEP, createOpenPrBuildBackoffLogger, openPrBuildBackoff, type OpenPrBuildBackoffPolicy,
} from "#src/lib/open-pr-build-backoff.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

// Operator ruling 2026-12-01: "50 PRs is probably the point when we should stop new builders and have all
// azure lanes focus on review and fix. Full send up to 10 then start a backoff up to 50. Make that all
// configurable." OBSERVED the same day: core had 55 open PRs and only 6 were fleet-owned, so the lane
// budget's owned count (W1-T5046) could never have backed off; the backoff reads the whole board.

const RULING: OpenPrBuildBackoffPolicy = { startOpenPrs: 10, stopOpenPrs: 50, curveExponent: 1 };

test("W1-T15547: the backoff admits every lane to 10 open PRs, slopes linearly, and stops at 50", () => {
  const ceiling = (open: number, policy = RULING) => openPrBuildBackoff(open, 3, policy).laneCeiling;
  assert.equal(ceiling(0), 3);
  assert.equal(ceiling(10), 3, "at the start every lane is admitted");
  assert.equal(openPrBuildBackoff(10, 3, RULING).tier, "full");
  assert.equal(ceiling(30), 2, "half way, half the pool, rounded up to whole lanes");
  assert.equal(openPrBuildBackoff(30, 3, RULING).fraction, 0.5);
  assert.equal(openPrBuildBackoff(30, 3, RULING).tier, "backoff");
  assert.equal(ceiling(49), 1, "the last lane stays open until the stop");
  assert.equal(ceiling(50), 0, "at the stop no new builder starts");
  assert.equal(openPrBuildBackoff(54, 3, RULING).tier, "stopped");
  assert.equal(ceiling(54), 0);
  assert.equal(ceiling(30, { ...RULING, curveExponent: 2 }), 1, "a steeper curve backs off faster early");
  assert.equal(ceiling(30, { startOpenPrs: 40, stopOpenPrs: 80, curveExponent: 1 }), 3, "the thresholds move with policy");
});

test("W1-T15547: the backoff lowers the lane budget and leaves an un-wired site unchanged", () => {
  const at = (open: number) => ({ boardOpenPrCount: open, policy: RULING });
  assert.equal(laneDispatchBudget({ laneCount: 3, wipLimit: 100, openPrCount: 0, openPrBackoff: at(30) }), 2);
  assert.equal(laneDispatchBudget({ laneCount: 3, wipLimit: 100, openPrCount: 0, openPrBackoff: at(50) }), 0);
  assert.equal(laneDispatchBudget({ laneCount: 3, wipLimit: 1, openPrCount: 0, openPrBackoff: at(5) }), 1, "it never raises the WIP budget");
  assert.equal(laneDispatchBudget({ laneCount: 3, wipLimit: 100, openPrCount: 0 }), 3, "un-wired, the budget is as before");
  assert.equal(laneDispatchBudget({ laneCount: 3, openPrBackoff: { boardOpenPrCount: undefined, policy: RULING } }), 3);
});

test("W1-T15547: the backoff's thresholds and curve are policy rows with the ruling as their values", () => {
  assert.deepEqual(loadDefaultPolicy().values.sweep.buildBackoff, RULING);
  assert.deepEqual(DEFAULT_OPEN_PR_BUILD_BACKOFF, RULING);
  const raw = (): Record<string, unknown> => parseYaml(readFileSync(join(REPO_ROOT, "plan", "policy.yaml"), "utf8")) as Record<string, unknown>;
  const sweepOf = (r: Record<string, unknown>) => r.sweep as Record<string, unknown>;
  const absent = raw();
  delete sweepOf(absent).buildBackoffStartOpenPrs;
  delete sweepOf(absent).buildBackoffStopOpenPrs;
  delete sweepOf(absent).buildBackoffCurveExponent;
  assert.deepEqual(validatePolicy(absent).values.sweep.buildBackoff, RULING, "absent rows take the ruling's defaults");
  const inverted = raw();
  (sweepOf(inverted).buildBackoffStopOpenPrs as { value: number }).value = 10;
  assert.throws(() => validatePolicy(inverted), /must be greater than 'sweep.buildBackoffStartOpenPrs'/);
  const flat = raw();
  (sweepOf(flat).buildBackoffCurveExponent as { value: number; min: number }).value = 0;
  (sweepOf(flat).buildBackoffCurveExponent as { value: number; min: number }).min = 0;
  assert.throws(() => validatePolicy(flat), /buildBackoffCurveExponent' \(0\) must be greater than 0/);
});

test("W1-T15547: the backoff row is written only when the lane ceiling changes", () => {
  const rows: Array<{ step: string; payload: Record<string, unknown> }> = [];
  const logBackoff = createOpenPrBuildBackoffLogger((step, payload) => rows.push({ step, payload }));
  logBackoff(undefined, RULING);
  logBackoff(openPrBuildBackoff(30, 3, RULING), undefined);
  for (const open of [5, 8, 30, 31, 50, 54]) logBackoff(openPrBuildBackoff(open, 3, RULING), RULING);
  assert.deepEqual(rows.map((r) => [r.step, r.payload.tier, r.payload.lane_ceiling]), [
    [OPEN_PR_BUILD_BACKOFF_STEP, "full", 3],
    [OPEN_PR_BUILD_BACKOFF_STEP, "backoff", 2],
    [OPEN_PR_BUILD_BACKOFF_STEP, "stopped", 0],
  ]);
  assert.deepEqual(rows[1]!.payload, {
    tier: "backoff", open_pr_count: 30, lane_count: 3, lane_ceiling: 2, fraction: 0.5,
    start_open_prs: 10, stop_open_prs: 50, curve_exponent: 1,
  });
});

function threeTaskPlan(): Plan {
  const dir = makeTempDir("open-pr-backoff-plan");
  const f = join(dir, "tasks.yaml");
  writeFileSync(f, ["A", "B", "C"]
    .map((id) => `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id.toLowerCase()}.ts]\n`)
    .join(""));
  return loadPlan(f);
}

const ok = (id: string): RunResult => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0.1, verdict: "merged" }) as RunResult;

async function daemonRun(board: number, laneCount: number): Promise<{ ran: string[]; rows: Array<[string, Record<string, unknown> | undefined]> }> {
  const merged = new Set<string>();
  const ran: string[] = [];
  const rows: Array<[string, Record<string, unknown> | undefined]> = [];
  let ticks = 0;
  await runDaemon(threeTaskPlan(), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id: string) => merged.has(id),
    openPrCount: () => 0,
    boardOpenPrCount: () => board,
    checkQueueGovernor: () => undefined,
    checkStop: () => (++ticks > 3 ? "tick cap" : undefined),
    log: (step: string, fields?: Record<string, unknown>) => rows.push([step, fields]),
    runOne: async (id: string) => {
      ran.push(id);
      merged.add(id);
      return ok(id);
    },
    sleep: async () => {},
  } as unknown as DaemonDeps, { max: 3, laneCount, wipLimit: 100, buildBackoff: RULING });
  return { ran, rows };
}

test("W1-T15547: runDaemon starts no new build at 50 open PRs, at three lanes and at one", async () => {
  for (const lanes of [3, 1]) {
    const { ran, rows } = await daemonRun(54, lanes);
    assert.deepEqual(ran, [], `no build starts at ${lanes} lane(s) with 54 open PRs`);
    const backoff = rows.find(([step]) => step === OPEN_PR_BUILD_BACKOFF_STEP);
    assert.equal(backoff?.[1]?.tier, "stopped");
    assert.equal(backoff?.[1]?.open_pr_count, 54);
  }
});

test("W1-T15547: runDaemon builds at full width at or under 10 open PRs", async () => {
  const { ran } = await daemonRun(10, 3);
  assert.deepEqual(ran.sort(), ["A", "B", "C"]);
});

test("W1-T15547: runDrain lanes stop new builds at the backoff's stop", async () => {
  const ran: string[] = [];
  const steps: string[] = [];
  const s = await runDrain(threeTaskPlan(), {
    refreshMerged: () => () => false,
    openPrCount: () => 0,
    boardOpenPrCount: () => 50,
    runOne: async (id) => {
      ran.push(id);
      return ok(id);
    },
    log: (step) => steps.push(step),
  }, { laneCount: 3, wipLimit: 100, max: 3, buildBackoff: RULING });
  assert.equal(s.stopReason, "wip_deferred");
  assert.match(s.stopDetail ?? "", /50 open PRs at\/over the 50-PR build stop/);
  assert.deepEqual(ran, []);
  assert.ok(steps.includes(OPEN_PR_BUILD_BACKOFF_STEP));
});
