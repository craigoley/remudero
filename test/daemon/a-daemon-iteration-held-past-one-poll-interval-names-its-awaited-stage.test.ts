import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";

import { CYCLE_STAGE_HELD_STEP, cycleStageHeldTick, livenessPulseTick, noteDaemonRow, type CycleStageHeldMemo,
  type LivenessPulseState } from "#src/lib/liveness-pulse.js";

const INTERVAL = 1_000;
type Row = { step: string; extra: Record<string, unknown> };

test("cycle stage held criterion 1: an iteration awaiting a stage past one poll interval writes that stage and its age", () => {
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => void rows.push({ step, extra });
  const memo: CycleStageHeldMemo = {};
  const held = { stage: "tick_sweeps", stageEnteredAtMs: 10_000, iterationStartedAtMs: 9_000 };
  cycleStageHeldTick(memo, held, 9_000 + INTERVAL, INTERVAL, log);
  assert.equal(rows.length, 0, "an iteration exactly one interval past its tick is not yet past it");
  cycleStageHeldTick(memo, undefined, 99_000, INTERVAL, log);
  assert.equal(rows.length, 0, "no iteration under way writes nothing");
  cycleStageHeldTick(memo, held, 9_000 + INTERVAL + 1, INTERVAL, log);
  assert.deepEqual(rows, [{ step: CYCLE_STAGE_HELD_STEP, extra: { stage: "tick_sweeps", stage_age_ms: 1,
    iteration_age_ms: INTERVAL + 1, poll_interval_ms: INTERVAL } }]);
  // Short stages that each stay under one interval but together pass it are still named: eligibility is the time since
  // the tick, not the stage's own age (a 60 s poll with a 45 s refresh_merged at 90 s past the tick).
  const chained: Row[] = [];
  const chainedMemo: CycleStageHeldMemo = {};
  const chainLog = (step: string, extra: Record<string, unknown> = {}) => void chained.push({ step, extra });
  cycleStageHeldTick(chainedMemo, { stage: "tick_head", stageEnteredAtMs: 0, iterationStartedAtMs: 0 }, 600, INTERVAL, chainLog);
  cycleStageHeldTick(chainedMemo, { stage: "refresh_merged", stageEnteredAtMs: 750, iterationStartedAtMs: 0 }, 1_500, INTERVAL, chainLog);
  assert.deepEqual(chained.map(r => [r.extra.stage, r.extra.stage_age_ms, r.extra.iteration_age_ms]), [["refresh_merged", 750, 1_500]]);
  // The row reports on the loop, not on work, so the quiet clock the pulse keeps is not reset by it.
  const pulse: LivenessPulseState = { lastWorkRowAtMs: 0, lastTickAtMs: 0 };
  noteDaemonRow(pulse, CYCLE_STAGE_HELD_STEP, 50_000);
  assert.equal(pulse.lastWorkRowAtMs, 0);
  const pulses: Row[] = [];
  livenessPulseTick(pulse, 50_000, INTERVAL, (step, extra = {}) => void pulses.push({ step, extra }), () => undefined);
  assert.equal(pulses.at(-1)?.extra.quiet_ms, 50_000);
});

test("cycle stage held criterion 2: a held stage is written again only when its age doubles", () => {
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => void rows.push({ step, extra });
  const memo: CycleStageHeldMemo = {};
  const held = { stage: "settle", stageEnteredAtMs: 0, iterationStartedAtMs: 0 };
  for (let now = 0; now <= 20_000; now += INTERVAL / 2) cycleStageHeldTick(memo, held, now, INTERVAL, log);
  assert.deepEqual(rows.map(r => r.extra.stage_age_ms), [1_500, 3_000, 6_000, 12_000]);
  // A new stage, or the same stage entered again, starts its own series at once.
  cycleStageHeldTick(memo, { stage: "selection", stageEnteredAtMs: 18_000, iterationStartedAtMs: 0 }, 20_000, INTERVAL, log);
  cycleStageHeldTick(memo, { stage: "settle", stageEnteredAtMs: 18_500, iterationStartedAtMs: 0 }, 20_000, INTERVAL, log);
  assert.deepEqual(rows.slice(4).map(r => [r.extra.stage, r.extra.stage_age_ms]), [["selection", 2_000], ["settle", 1_500]]);
});

test("cycle stage held criterion 3: the daemon's pulse names the stage a long dispatch holds the iteration in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-held-stage-"));
  const rows: Row[] = [];
  try {
    const file = join(dir, "tasks.yaml");
    writeFileSync(file, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
    const merged = new Set<string>();
    await runDaemon(loadPlan(file), {
      refreshMerged: () => (id) => merged.has(id),
      runOne: async (id) => {
        await new Promise((r) => setTimeout(r, 300));
        merged.add(id);
        return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" as const };
      },
      sleep: async () => {},
      log: (step, extra = {}) => void rows.push({ step, extra }),
      livenessPulse: true,
    } satisfies DaemonDeps, { max: 1, pollIntervalMs: 20 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const held = rows.filter(r => r.step === CYCLE_STAGE_HELD_STEP);
  assert.ok(held.length > 0, "a 300 ms dispatch at a 20 ms interval is held past one interval");
  const stages = held.filter(r => r.extra.stage === held[0].extra.stage).map(r => r.extra.stage_age_ms as number);
  assert.ok(stages.every((age, i) => i === 0 || age >= 2 * stages[i - 1]), `ages double: ${stages.join(",")}`);
  assert.ok(held.some(r => r.extra.stage === "lanes" || r.extra.stage === "settle"), JSON.stringify(held.map(r => r.extra.stage)));
});
