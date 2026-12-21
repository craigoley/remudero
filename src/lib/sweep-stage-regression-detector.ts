import { fixedClock } from "./clock.js";
import {
  ownHistoryBound,
  type FleetFlowDetector,
  type FleetFlowFinding,
  type FleetFlowPolicy,
  type FleetFlowRow,
} from "./fleet-flow-detectors.js";

/**
 * W1-T17574: a full-sweep stage that stays far above its own history for three passes is a flow incident.
 *
 * MEASURED 2026-12-20: after a merge, the full sweep's main_health stage took 15-40 minutes a pass instead of seconds.
 * The fleet's light passes waited on it for hours before a person traced the stall to that stage. Every full pass
 * already ledgers its per-stage time (`sweep.full_prelude`'s `stages` map); this detector reads it.
 *
 * No fixed millisecond bound. Per stage, a pass is SLOW when its time is above `ownHistoryBound` (p90) over the
 * stage's own trailing passes AND the excess is more than a share of the median elapsed time of those passes, so a
 * stage must add a material part of a typical pass. Three slow passes in a row are a finding.
 *
 * The trailing samples come from the rows, not the shared store: a pass is ledgered once, while the store would take
 * one sample per lane pass (a pass seen twice counts twice) and caps every population of a detector together.
 * The shared evaluator still gates each finding on its stored history, so every stage reports each pass: its
 * persistent excess, which is 0 until the stage has been slow three passes in a row (population `sweep-stage`).
 */

export const SWEEP_STAGE_DETECTOR_ID = "sweep-stage-regression";
export const SWEEP_FULL_PRELUDE_STEP = "sweep.full_prelude";
export const SWEEP_STAGE_POPULATION = "sweep-stage";

// Replay-tuned on the 2026-12 sweep.full_prelude rows: a stage is judged only after 20 earlier passes.
export const SWEEP_STAGE_MIN_SAMPLES = 20;
// PRIMARY CONTROL, replay-tuned on the 2026-12 sweep.full_prelude rows: the bound learns from the last 100 passes.
export const SWEEP_STAGE_MAX_SAMPLES = 100;
// Replay-tuned on the 2026-12 sweep.full_prelude rows: three slow passes in a row (two fired 9 times in that week).
export const SWEEP_STAGE_SLOW_PASSES = 3;
// Replay-tuned on the 2026-12 sweep.full_prelude rows: the excess must pass half the trailing median elapsed_ms.
export const SWEEP_STAGE_MATERIAL_SHARE = 0.5;

const DAY_MS = 24 * 60 * 60_000;

/** PRIMARY CONTROL: the window holds the trailing passes and the streak even at the slowest cadence seen (25 a day). */
export const SWEEP_STAGE_POLICY: FleetFlowPolicy = {
  minSamples: SWEEP_STAGE_MIN_SAMPLES,
  maxSamples: SWEEP_STAGE_MAX_SAMPLES,
  longMs: 7 * DAY_MS,
};

interface Pass {
  ms: number;
  elapsedMs: number;
  stages: Record<string, unknown>;
}

/** One stage judged at its newest pass. `bound` and `typicalMs` are undefined while its history is thin. */
export interface SweepStageJudgement {
  stage: string;
  passMs: number;
  measuredMs: number;
  bound: number | undefined;
  typicalMs: number | undefined;
  /** Slow passes in a row, ending at the newest. */
  slowPasses: number;
  /** The first pass of that run, when there is one. */
  sinceMs: number | undefined;
}

function passesOf(rows: readonly FleetFlowRow[], nowMs: number): Pass[] {
  const out: Pass[] = [];
  for (const row of rows) {
    if (row.step !== SWEEP_FULL_PRELUDE_STEP) continue;
    const ms = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    const stages = row.stages;
    if (!Number.isFinite(ms) || ms > nowMs || typeof row.elapsed_ms !== "number" || !Number.isFinite(row.elapsed_ms) ||
      typeof stages !== "object" || stages === null || Array.isArray(stages)) continue;
    out.push({ ms, elapsedMs: row.elapsed_ms, stages: stages as Record<string, unknown> });
  }
  return out.sort((a, b) => a.ms - b.ms);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2;
}

function stageMs(pass: Pass, stage: string): number {
  const value = pass.stages[stage];
  return typeof value === "number" ? value : NaN;
}

/** Judge every stage the window's passes carry, each at the newest pass that carries it. */
export function judgeSweepStages(rows: readonly FleetFlowRow[], nowMs: number): SweepStageJudgement[] {
  const passes = passesOf(rows, nowMs);
  const stages = [...new Set(passes.flatMap((pass) => Object.keys(pass.stages)))].sort();
  const out: SweepStageJudgement[] = [];
  for (const stage of stages) {
    const carrying = passes.filter((pass) => Number.isFinite(stageMs(pass, stage)));
    if (carrying.length === 0) continue;
    const judge = (i: number) => {
      const trailing = carrying.slice(Math.max(0, i - SWEEP_STAGE_MAX_SAMPLES), i);
      const measuredMs = stageMs(carrying[i]!, stage);
      const bound = ownHistoryBound(trailing.map((pass) => stageMs(pass, stage)), SWEEP_STAGE_POLICY);
      if (bound === undefined) return { measuredMs, bound, typicalMs: undefined, slow: false };
      const typicalMs = median(trailing.map((pass) => pass.elapsedMs));
      return { measuredMs, bound, typicalMs, slow: measuredMs > bound && measuredMs - bound > SWEEP_STAGE_MATERIAL_SHARE * typicalMs };
    };
    const newest = carrying.length - 1;
    const latest = judge(newest);
    let slowPasses = 0;
    let sinceMs: number | undefined;
    for (let i = newest; i >= 0 && (i === newest ? latest : judge(i)).slow; i -= 1) {
      slowPasses += 1;
      sinceMs = carrying[i]!.ms;
    }
    out.push({
      stage, passMs: carrying[newest]!.ms, measuredMs: latest.measuredMs, bound: latest.bound,
      typicalMs: latest.typicalMs, slowPasses, sinceMs,
    });
  }
  return out;
}

/** A value for a runbook's `key=value` subject: whitespace-free, so `\S+` reads all of it. */
function token(value: string): string {
  const cleaned = value.trim().replace(/\s+/g, "_");
  return cleaned.length === 0 ? "unnamed" : cleaned;
}

function findingOf(judged: SweepStageJudgement): FleetFlowFinding {
  const stage = token(judged.stage);
  const name = `${SWEEP_STAGE_DETECTOR_ID}:${stage}`;
  if (judged.slowPasses < SWEEP_STAGE_SLOW_PASSES) {
    return {
      name, subject: `stage=${stage}`, population: SWEEP_STAGE_POPULATION, measured: 0, bound: judged.bound,
      message: `slow_passes=${judged.slowPasses}`,
    };
  }
  const bound = judged.bound!;
  const subject = `stage=${stage} since=${fixedClock(judged.sinceMs!).iso()}`;
  return {
    name, subject, population: SWEEP_STAGE_POPULATION, measured: judged.measuredMs - bound, bound,
    // The shared evaluator leads the ledgered message with the subject.
    message: `measured_ms=${judged.measuredMs} bound_ms=${bound} typical_pass_ms=${Math.round(judged.typicalMs!)} ` +
      `slow_passes=${judged.slowPasses} — a full-sweep stage above its own p90 by more than half a typical pass, pass after pass`,
  };
}

/**
 * The detector. The shared evaluator asks for the long window and then the short one at the same `nowMs`; the short
 * window cannot hold a stage's trailing passes, so it reuses the long call's judgement and confirms only a stage
 * whose newest pass it holds.
 */
export function sweepStageRegressionDetector(): FleetFlowDetector {
  let lastLong: { nowMs: number; judged: readonly SweepStageJudgement[] } | undefined;
  return {
    id: SWEEP_STAGE_DETECTOR_ID,
    inputs: [SWEEP_FULL_PRELUDE_STEP],
    policy: SWEEP_STAGE_POLICY,
    evaluate(rows, nowMs) {
      if (lastLong !== undefined && lastLong.nowMs === nowMs) {
        const { judged } = lastLong;
        lastLong = undefined;
        const held = new Set(passesOf(rows, nowMs).map((pass) => pass.ms));
        return judged.filter((j) => held.has(j.passMs)).map(findingOf);
      }
      const judged = judgeSweepStages(rows, nowMs);
      lastLong = { nowMs, judged };
      return judged.map(findingOf);
    },
  };
}
