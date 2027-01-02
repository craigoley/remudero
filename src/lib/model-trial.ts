/**
 * lib/model-trial.ts — a registered trial of one Claude model against another of the same capability.
 *
 * A trial is a committed record in {@link MODEL_TRIALS_FILE}; no trial id or model id is named in code. The record's merge
 * fixes the rule before the first assignment exists.
 *
 *  1. ASSIGNMENT ({@link routeModelTrial}): a build or fix worker whose requested model is in the trial's capability is
 *     pinned to an exact model id, drawn from the TASK, so every build, fix round and resume of a task uses one model. The
 *     draw is written on the `worker.assignment` row before the call starts.
 *  2. OUTCOME ({@link evaluateModelTrial}): a task succeeds when it merged within `horizonHours` of its first trial spawn
 *     with no later fix round. A task is scored only once that horizon has passed, so a fast task never counts early.
 *  3. STAGES: tasks split evenly in `safety`. Once every arm has `minPerArm` settled tasks and the candidate's rate is no
 *     more than half the margin below the baseline's, at an acceptable cost and on its own model's work, the candidate becomes the default and the
 *     baseline keeps {@link HOLDOUT_BASELINE_SHARE} of tasks (`holdout`), until another model does too much of either arm's work. Each stage is compared within itself, so a rate that
 *     drifts over time never reads as a difference between the models.
 *  4. DECISION: an asymptotic confidence sequence on the difference in success rates, valid at every daily look. Below
 *     zero throughout, in either stage: `stopped-harm`, the baseline wins and is the default again. Above minus the
 *     margin, at an acceptable cost: the candidate wins. Neither by `stopOn`: `underpowered`, with no winner: the candidate
 *     stays the default only if it still passes the safety test on every task.
 *  5. EFFECT: `default_arm` on the result row is the model the capability should lead with; moving the mounts table
 *     there and back is the config gardener's job. With `"reviews": true` the models also review the same pull request
 *     heads (review-trial-pairs.ts), and the candidate leads or wins only if it is no worse there too; harm there stops it.
 *     A decided trial sends new tasks to its winner. A task keeps the arm it
 *     entered with, except that a harm stop takes every task off the candidate.
 *  6. HANDOVER ({@link handoverTo}): a trial whose candidate costs too much to win would hold its capability's tasks until its stop
 *     date. Once both arms will settle as many tasks as the trial waiting for it names, it takes no new task, and the waiting one does.
 *     Tasks it has entered finish in it, so they count from their entry, and it ends when the last has settled. The rule reads counts and costs, never the success rates.
 *  7. CODEX: a trial of two Codex models is registered under its own key, {@link CODEX_TRIALS_KEY}, so no reader that runs
 *     Claude (sealed builds, review pairs, the public page) takes one. {@link routeCodexModelTrial} sets its arm ahead of
 *     the Codex row's order; steps 2 to 4 are the same.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixedClock, systemClock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { appendLedger } from "./ledger.js";
import { isMergedLedgerRow } from "./ledger-carry.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { dailyPassCovered, noteDailyPass } from "./daily-pass.js";
import { readLedgerUnionRecords } from "./ledger-union.js";
import { MODEL_TRIAL_REVIEW_STEPS, REVIEW_METRICS, scoreTrialReviews, type ReviewMetric, type TrialReviewCounts } from "./model-trial-reviews.js";
import type { CapabilityLadder } from "./mounts.js";
import { PROMOTION_BARS_ROOT, promotionCeiling } from "./promotion-bars.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { experimentTaskIdentity, routingDayValid } from "./routing-experiments.js";

/** The registrations' file, beside the mounts table. */
export const MODEL_TRIALS_FILE = "model-trials.json";
/** The key of that file that holds the Codex trials. */
export const CODEX_TRIALS_KEY = "codex_trials";
export const MODEL_TRIAL_RESULT_STEP = "model_trial.result" as const;
/** One task both models of a trial built in sealed copies (model-trial-builds.ts). */
export const MODEL_TRIAL_BUILD_STEP = "model_trial.build_pair" as const;
/** Marks a build that went on from a handed draft (handed-start.ts). Named here because that module loads too much for this one. */
export const HANDED_START_STEP = "implement.handed_start" as const;
/** The share of tasks the baseline keeps once the candidate is the default: enough to see harm, and to roll back on it. */
export const HOLDOUT_BASELINE_SHARE = 0.25;
/** The most of an arm's work another model may have answered, and the least whose served model must be known, for the trial to
 *  promote. A provider fallback that answers for the candidate makes the two arms look alike. */
const MAX_SERVED_OTHER_SHARE = 0.1;
const MIN_SERVED_KNOWN_SHARE = 0.5;
/** What a new trial's record names as `clearlyBetterMaxCostRatio`, and the most that any may (operator, 2026-12-24). A trial measures
 *  subscription work only; the cash lane and the configuration canaries keep the shared ceiling.
 *  PRIMARY CONTROL: above it no trial promotes by itself. */
export const CLEARLY_BETTER_MAX_COST_RATIO = 3;
/** The hash domain of the arm draw. Changing the formula is a new version, never an edit of this one. */
const DRAW_DOMAIN = "model-trial/v1";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

type Row = Record<string, unknown>;
export type ModelTrialArm = "baseline" | "candidate";
const ARMS: readonly ModelTrialArm[] = ["baseline", "candidate"];

/** A Codex model's published standard-tier price per million tokens. */
export interface CodexTrialPrice {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cachedInputUsdPerMillion?: number;
}

export interface ModelTrialArmSpec {
  modelId: string;
  /** Absent: the mount's own effort, the same in both arms. */
  effort?: string;
  /** A Codex arm's price when the trial was registered: its cost basis. A new release has no price row in the code. */
  price?: CodexTrialPrice;
}

export interface ModelTrial {
  id: string;
  capability: string;
  /** Absent: a Claude trial. */
  provider?: "codex";
  /** Prefer safe Claude subscription headroom for live implement draws, ahead of the capability preference. */
  liveClaudeSubscription?: boolean;
  arms: Record<ModelTrialArm, ModelTrialArmSpec>;
  /** One of its models left the capability's ladder: the record stays, so the pair is not tried again, and routes nothing. */
  closed?: boolean;
  /** The capability's models review pull requests, so the candidate must also be no worse a reviewer. */
  reviews?: boolean;
  /** The trial of the same capability that this one waits for. Until that one ends, a spawn meets it first, so this trial has
   *  sealed builds only. */
  after?: string;
  /** The settled tasks per arm that the trial in {@link after} ends with when it hands over its new tasks, because its candidate costs too
   *  much to win. Every task it has entered will settle, so it hands over once that many have entered. Absent: only its own end frees them. */
  afterSettled?: number;
  /** Both models also build newly dispatched tasks in sealed copies. */
  pairedBuilds?: boolean;
  /** UTC days, inclusive. No spawn is assigned outside them. */
  startedOn: string;
  decision: {
    /** The largest drop in the success rate that still reads as "no worse". */
    nonInferiorityMargin: number;
    /** Two-sided confidence of the sequence; each one-sided conclusion errs at most half of the remainder. */
    confidence: number;
    minPerArm: number;
    horizonHours: number;
    stopOn: string;
    /** The most the candidate may cost, as a multiple of the baseline, and still win once it is clearly better. Absent: a candidate
     *  above the shared ceiling never wins. */
    clearlyBetterMaxCostRatio?: number;
  };
}

export type ModelTrialStage = "safety" | "holdout";
const STAGES: readonly ModelTrialStage[] = ["safety", "holdout"];
export type ModelTrialStatus = "running" | "concluded" | "stopped-harm" | "underpowered";

export interface ModelTrialArmResult {
  arm: ModelTrialArm;
  modelId: string;
  assigned: number;
  /** Tasks drawn for this arm whose every build and fix went to another provider: in neither arm. The arms share one provider draw, so a clear
   *  imbalance here means that the draw was not fair. */
  elsewhere: number;
  settled: number;
  successes: number;
  pending: number;
  refusals: number;
  /** Calls whose outcome is in: the total that `servedOther` and `servedUnknown` are shares of. */
  calls: number;
  /** Attempts whose served model was read and was not the assigned one. */
  servedOther: number;
  /** Calls with no served-model receipt, a settled task's call that left no attempt row included: never read as served by the assigned model. */
  servedUnknown: number;
  /** Notional or billed cost of the settled tasks whose every attempt has one; null when no task does. */
  costUsd: number | null;
  costTasks: number;
  medianMinutes: number | null;
}

/** Candidate minus baseline, as a share from -1 to 1. */
export interface TrialDifference { estimate: number; lower: number; upper: number }

export type ModelTrialReviewResult = Record<ReviewMetric, TrialReviewCounts & { difference: TrialDifference | null }>;

/** Tasks both models built, graded by the tasks' own proofs. */
export interface ModelTrialBuildResult {
  bothRight: number;
  onlyBaseline: number;
  onlyCandidate: number;
  neither: number;
  /** Pairs with a copy that could not be graded; they decide nothing. */
  ungraded: number;
  difference: TrialDifference | null;
  /** Total cost of each model's copies over the graded pairs that name both costs, and how many those are. */
  costUsd: Record<ModelTrialArm, number>;
  costPairs: number;
  medianMinutes: Record<ModelTrialArm, number | null>;
}

export interface ModelTrialResult {
  trial_id: string;
  day: string;
  status: ModelTrialStatus;
  stage: ModelTrialStage;
  /** The arm the capability should lead with now. */
  default_arm: ModelTrialArm;
  winner: ModelTrialArm | null;
  no_worse: boolean | null;
  baseline_model: string;
  candidate_model: string;
  capability: string;
  decision: ModelTrial["decision"];
  /** Candidate minus baseline success rate, weighted over the stages, with the sequence's bounds; null before `minPerArm`. */
  difference: TrialDifference | null;
  /** Both models' reviews of the same heads; null for a trial that compares none. */
  reviews: ModelTrialReviewResult | null;
  /** The sealed paired builds; null for a trial that runs none. */
  builds: ModelTrialBuildResult | null;
  /** Candidate mean cost per settled task over the baseline's; null when either arm has none. */
  cost_ratio: number | null;
  arms: Record<ModelTrialArm, ModelTrialArmResult>;
  /** Present once the trial has handed its new tasks over. */
  handed_over?: ModelTrialHandover;
}

/** Why a trial stopped taking new tasks before its stop date, as its own result row says it. */
export interface ModelTrialHandover {
  /** The trial that takes the new tasks. */
  to: string;
  at: string;
  reason: "candidate-costs-too-much-to-win";
  cost_ratio: number;
  /** The most the candidate could have cost and still won. */
  max_cost_ratio: number;
  settled: Record<ModelTrialArm, number>;
  /** The tasks each arm had taken: what it ends with. Absent: a handover from before W1-T19733, which waited for settled tasks. */
  entered?: Record<ModelTrialArm, number>;
}

/** What a trial writes on a spawn's `worker.assignment` row. */
export interface ModelTrialAssignment {
  id: string;
  arm: ModelTrialArm;
  stage: ModelTrialStage;
  probability: number;
  assignedModel: string;
  /** False once the trial is decided: the spawn runs the winner and is no longer a drawn unit. */
  drawn: boolean;
}

const record = (value: unknown): Row => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {});
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);
const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const between = (value: unknown, low: number, high: number): value is number => typeof value === "number" && value > low && value < high;

/** Every registered trial. Throws, naming the trial, on a record that could not decide anything. */
export function parseModelTrials(source: string): ModelTrial[] {
  const trials = record(JSON.parse(source)).trials;
  if (!Array.isArray(trials)) throw new Error(`${MODEL_TRIALS_FILE}: "trials" is not a list`);
  const seen = new Map<string, string>();
  return trials.map((entry) => {
    const trial = record(entry) as unknown as ModelTrial;
    const { baseline, candidate } = record(trial.arms) as Partial<ModelTrial["arms"]>;
    const d = record(trial.decision) as Partial<ModelTrial["decision"]>;
    const bad = !/^[a-z0-9][a-z0-9.-]*$/.test(text(trial.id) ?? "") ? "id"
      : seen.has(trial.id) ? "id (already registered)"
      : !text(trial.capability) ? "capability"
      : ARMS.some((arm) => !text(record(record(trial.arms)[arm]).modelId)) ? "arms"
      : baseline!.modelId === candidate!.modelId && baseline!.effort === candidate!.effort ? "arms (identical)"
      : trial.closed !== undefined && typeof trial.closed !== "boolean" ? "closed"
      : trial.reviews !== undefined && typeof trial.reviews !== "boolean" ? "reviews"
      : trial.pairedBuilds !== undefined && typeof trial.pairedBuilds !== "boolean" ? "pairedBuilds"
      : trial.liveClaudeSubscription !== undefined && (typeof trial.liveClaudeSubscription !== "boolean" || trial.provider !== undefined)
        ? "liveClaudeSubscription (a boolean on a Claude trial)"
      : trial.after !== undefined && (seen.get(trial.after) !== trial.capability || trial.pairedBuilds !== true)
        ? "after (it names a trial of the same capability listed before it, and needs pairedBuilds)"
      : trial.afterSettled !== undefined && (trial.after === undefined || !Number.isInteger(trial.afterSettled) || trial.afterSettled < 1)
        ? "afterSettled (a whole number of tasks, beside after)"
      : trial.reviews === true && ARMS.some((arm) => trial.arms[arm].effort !== undefined) ? "reviews (a review runs at its mount's effort, so the arms may name none)"
      : !routingDayValid(trial.startedOn) ? "startedOn"
      : !between(d.nonInferiorityMargin, 0, 1) ? "decision.nonInferiorityMargin"
      : !between(d.confidence, 0.5, 1) ? "decision.confidence"
      : !Number.isInteger(d.minPerArm) || d.minPerArm! < 1 ? "decision.minPerArm"
      : !(typeof d.horizonHours === "number" && d.horizonHours > 0) ? "decision.horizonHours"
      : !routingDayValid(d.stopOn ?? "") || d.stopOn! < trial.startedOn ? "decision.stopOn"
      : d.clearlyBetterMaxCostRatio !== undefined && !(typeof d.clearlyBetterMaxCostRatio === "number" && d.clearlyBetterMaxCostRatio > 1
        && d.clearlyBetterMaxCostRatio <= CLEARLY_BETTER_MAX_COST_RATIO) ? `decision.clearlyBetterMaxCostRatio (above 1, at most ${CLEARLY_BETTER_MAX_COST_RATIO})`
      : undefined;
    if (bad) throw new Error(`${MODEL_TRIALS_FILE}: trial ${String(trial.id)} has an invalid ${bad}`);
    seen.set(trial.id, trial.capability);
    return trial;
  });
}

/** Every registered Codex trial, under the same rules as {@link parseModelTrials}; none when the file names none. */
export function parseCodexModelTrials(source: string): ModelTrial[] {
  const registered = record(JSON.parse(source))[CODEX_TRIALS_KEY];
  if (registered === undefined) return [];
  const trials = parseModelTrials(JSON.stringify({ trials: registered }));
  const other = trials.find((trial) => trial.provider !== "codex");
  if (other) throw new Error(`${MODEL_TRIALS_FILE}: trial ${other.id} has an invalid provider`);
  return trials;
}

function readRegistered(root: string, parse: (source: string) => ModelTrial[]): ModelTrial[] {
  const path = join(resolveRepoLayout(root).stateDir, MODEL_TRIALS_FILE);
  return existsSync(path) ? parse(readFileSync(path, "utf8")) : [];
}

/** The trials the running checkout registers; none when it has no registration file. */
export const readModelTrials = (root: string = PROMOTION_BARS_ROOT): ModelTrial[] => readRegistered(root, parseModelTrials);
/** The running checkout's Codex trials. */
export const readCodexModelTrials = (root: string = PROMOTION_BARS_ROOT): ModelTrial[] => readRegistered(root, parseCodexModelTrials);

const baselineShare = (stage: ModelTrialStage): number => (stage === "safety" ? 0.5 : HOLDOUT_BASELINE_SHARE);

/** The arm a task that enters in `stage` draws, independent of every other trial's draw. */
export function modelTrialArm(trialId: string, taskId: string, stage: ModelTrialStage = "safety"): ModelTrialArm {
  const digest = createHash("sha256").update([DRAW_DOMAIN, trialId, taskId].join("\0")).digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000 < baselineShare(stage) ? "baseline" : "candidate";
}

export const modelTrialResultPath = (stateDir: string, trialId: string): string => join(stateDir, "model-trials", `${trialId}.result.json`);

/** The trial's latest result, or undefined before the first one. */
export function readModelTrialResult(stateDir: string, trialId: string): ModelTrialResult | undefined {
  const path = modelTrialResultPath(stateDir, trialId);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as ModelTrialResult : undefined;
}

/** Whether a trial still compares its models on `today`: after a decision, only the winner runs. */
export function modelTrialActive(trial: ModelTrial, latest: ModelTrialResult | undefined, today: string): boolean {
  return trial.closed !== true && today >= trial.startedOn && today <= trial.decision.stopOn && (latest === undefined || latest.status === "running");
}

const enteredPath = (stateDir: string, trialId: string, task: string): string => join(stateDir, "model-trials", trialId, `${task}.json`);

type EnteredTask = Pick<ModelTrialAssignment, "arm" | "stage" | "probability">;

/** The arm `task` entered the trial with, drawing and keeping it on its first spawn: the shares change between stages, and
 *  a task in flight must not change model with them. */
function enteredArm(stateDir: string, trialId: string, task: string, stage: ModelTrialStage): EnteredTask {
  const path = enteredPath(stateDir, trialId, task);
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as EnteredTask;
  const arm = modelTrialArm(trialId, task, stage);
  const share = baselineShare(stage);
  const entered: EnteredTask = { arm, stage, probability: arm === "baseline" ? share : 1 - share };
  writeAtomic(path, JSON.stringify(entered));
  return entered;
}

export interface ModelTrialSpawn {
  taskId?: string;
  model?: string;
  effort?: string;
  workerClass: string;
  capabilities?: CapabilityLadder;
  stateDir: string;
  today?: string;
  trials?: () => readonly ModelTrial[];
}

/**
 * The model a build or fix spawn runs under its capability's trial, or undefined when no trial covers it. A registration
 * or result that cannot be read leaves the spawn on its mount and says why on stderr: a trial never stops work.
 */
export function routeModelTrial(spawn: ModelTrialSpawn): { model: string; effort?: string; assignment: ModelTrialAssignment; liveClaudeSubscription?: true } | undefined {
  const task = experimentTaskIdentity(spawn.taskId);
  const capability = spawn.model ? spawn.capabilities?.claude[spawn.model.toLowerCase()] : undefined;
  if (!task || !capability || (spawn.workerClass !== "implement" && spawn.workerClass !== "fix")) return undefined;
  const today = spawn.today ?? systemClock.iso().slice(0, 10);
  try {
    const trials = (spawn.trials ?? readModelTrials)();
    // A decided trial gives way to one that waited for it, while that one compares its models and after its candidate wins.
    const followed = (id: string): boolean => trials.some((next) => {
      const latest = next.after === id ? readModelTrialResult(spawn.stateDir, next.id) : undefined;
      return next.after === id && (modelTrialActive(next, latest, today) || latest?.winner === "candidate") && next.closed !== true;
    });
    for (const trial of trials) {
      if (trial.closed === true || trial.capability !== capability || today < trial.startedOn) continue;
      // A checkout whose own table does not name both models would route the arms differently, so its tasks stay out.
      if (ARMS.some((arm) => spawn.capabilities!.claude[trial.arms[arm].modelId] !== capability)) continue;
      const latest = readModelTrialResult(spawn.stateDir, trial.id);
      const stage = latest?.stage ?? "safety";
      if (latest === undefined || latest.status === "running" ? today > trial.decision.stopOn : latest.winner === null) continue;
      if (latest?.winner && followed(trial.id)) continue;
      // Its new tasks go to the trial that waited; the ones it has entered keep their model.
      if (latest?.status === "running" && latest.handed_over && !existsSync(enteredPath(spawn.stateDir, trial.id, task))) continue;
      const assignment = assignArm(spawn.stateDir, trial, task, stage, latest?.winner ?? undefined);
      const { effort } = trial.arms[assignment.arm];
      return { model: assignment.assignedModel, ...(effort === undefined ? {} : { effort }), assignment,
        ...(trial.liveClaudeSubscription === true && assignment.drawn && modelTrialActive(trial, latest, today) ? { liveClaudeSubscription: true as const } : {}) };
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "model_trial.unreadable", reason: String((error as Error)?.message ?? error) }));
  }
  return undefined;
}

/** `task`'s assignment under `trial`: the arm `decided` names, else the one the task entered with. */
function assignArm(stateDir: string, trial: ModelTrial, task: string, stage: ModelTrialStage, decided: ModelTrialArm | undefined): ModelTrialAssignment {
  const entered: EnteredTask = decided ? { arm: decided, stage, probability: 1 } : enteredArm(stateDir, trial.id, task, stage);
  return { id: trial.id, ...entered, assignedModel: trial.arms[entered.arm].modelId, drawn: decided === undefined };
}

export interface CodexModelTrialSpawn {
  taskId?: string;
  workerClass: string;
  /** The models that the spawn's Codex capability and effort row lists, in order. */
  row: readonly string[] | undefined;
  stateDir: string;
  today?: string;
  trials?: () => readonly ModelTrial[];
}

/**
 * The model a build or fix spawn runs on Codex under a trial, or undefined when none covers it. A trial covers every row,
 * of any capability, that lists both its models and is led by one of them: its family's rows, before and after adoption. Once it
 * has ended, its winner takes new tasks; with no winner, only a candidate that stayed the default does.
 */
export function routeCodexModelTrial(spawn: CodexModelTrialSpawn): { model: string; price?: CodexTrialPrice; assignment: ModelTrialAssignment } | undefined {
  const task = experimentTaskIdentity(spawn.taskId);
  const row = spawn.row;
  if (!task || !row || (spawn.workerClass !== "implement" && spawn.workerClass !== "fix")) return undefined;
  const today = spawn.today ?? systemClock.iso().slice(0, 10);
  try {
    for (const trial of (spawn.trials ?? readCodexModelTrials)()) {
      const models = ARMS.map((arm) => trial.arms[arm].modelId);
      if (trial.closed === true || today < trial.startedOn) continue;
      if (!models.includes(row[0]!) || !models.every((model) => row.includes(model))) continue;
      const latest = readModelTrialResult(spawn.stateDir, trial.id);
      const ended = latest !== undefined && latest.status !== "running";
      const decided = !ended ? undefined : latest.winner ?? (latest.default_arm === "candidate" ? "candidate" as const : undefined);
      if (ended ? decided === undefined : today > trial.decision.stopOn) continue;
      const assignment = assignArm(spawn.stateDir, trial, task, latest?.stage ?? "safety", decided);
      const { price } = trial.arms[assignment.arm];
      return { model: assignment.assignedModel, ...(price ? { price } : {}), assignment };
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "model_trial.unreadable", reason: String((error as Error)?.message ?? error) }));
  }
  return undefined;
}

/** A Codex arm's subscription tokens at its registered price, never billed. Input includes the cached reads. */
export function codexTrialCostUsd(price: CodexTrialPrice, tokens: { input: number; output: number; cacheRead: number }): number {
  const cached = Math.min(tokens.input, tokens.cacheRead);
  return ((tokens.input - cached) * price.inputUsdPerMillion + cached * (price.cachedInputUsdPerMillion ?? price.inputUsdPerMillion)
    + tokens.output * price.outputUsdPerMillion) / 1_000_000;
}

/** The half-width, at `n` units in total, of a two-sided asymptotic confidence sequence whose estimate has variance
 *  `variance` (Waudby-Smith et al., 2021, eq. 7), tuned to be tightest near `tunedAt` units. */
export function confidenceSequenceRadius(variance: number, n: number, alpha: number, tunedAt: number): number {
  const rho2 = (-2 * Math.log(alpha) + Math.log(-2 * Math.log(alpha) + 1)) / tunedAt;
  const scaled = n * rho2 + 1;
  return Math.sqrt(variance * ((2 * scaled) / (n * rho2)) * Math.log(Math.sqrt(scaled) / alpha));
}

/** The units the sequence is tightest at. A width choice only: coverage holds at any value. */
const SEQUENCE_TUNED_AT = 400;

interface StageCounts { settled: number; successes: number }
type StageTable = Record<ModelTrialStage, Record<ModelTrialArm, StageCounts>>;

/** The stages' differences, each weighted by the information its two arms carry (Mantel-Haenszel weights). */
function difference(table: StageTable, d: ModelTrial["decision"]): ModelTrialResult["difference"] {
  if (ARMS.some((arm) => STAGES.reduce((sum, stage) => sum + table[stage][arm].settled, 0) < d.minPerArm)) return null;
  let weights = 0, estimate = 0, variance = 0, n = 0;
  for (const stage of STAGES) {
    const { baseline, candidate } = table[stage];
    if (baseline.settled === 0 || candidate.settled === 0) continue;
    const spread = ({ settled, successes }: StageCounts): number => {
      const smoothed = (successes + 1) / (settled + 2);
      return (smoothed * (1 - smoothed)) / settled;
    };
    const units = baseline.settled + candidate.settled;
    const weight = (baseline.settled * candidate.settled) / units;
    weights += weight;
    n += units;
    estimate += weight * (candidate.successes / candidate.settled - baseline.successes / baseline.settled);
    variance += weight ** 2 * (spread(candidate) + spread(baseline));
  }
  if (weights === 0) return null;
  estimate /= weights;
  const radius = confidenceSequenceRadius(variance / weights ** 2, n, 1 - d.confidence, SEQUENCE_TUNED_AT);
  return { estimate, lower: Math.max(-1, estimate - radius), upper: Math.min(1, estimate + radius) };
}

/** The paired difference on heads both models reviewed, with the sequence's bounds; null before `minPerArm` heads. */
function pairedDifference(counts: Pick<TrialReviewCounts, "bothRight" | "onlyBaseline" | "onlyCandidate" | "neither">, d: ModelTrial["decision"]): TrialDifference | null {
  const n = counts.bothRight + counts.neither + counts.onlyBaseline + counts.onlyCandidate;
  if (n < d.minPerArm) return null;
  const estimate = (counts.onlyCandidate - counts.onlyBaseline) / n;
  const spread = (counts.onlyCandidate + counts.onlyBaseline + 1) / (n + 2) - estimate ** 2;
  const radius = confidenceSequenceRadius(Math.max(spread, 1 / (n + 2)) / n, n, 1 - d.confidence, SEQUENCE_TUNED_AT);
  return { estimate, lower: Math.max(-1, estimate - radius), upper: Math.min(1, estimate + radius) };
}

/** The arm of a build or fix call that this trial drew and another provider then served, or undefined for any other call. A row
 *  written before `model_trial_elsewhere` existed names the arm only by the exact model it asked for, which a retro asks for too, so
 *  it must also be the arm that the task draws. */
function elsewhereArm(task: string, assignment: Row, trial: ModelTrial): ModelTrialArm | undefined {
  const away = record(record(assignment.routing).model_trial_elsewhere);
  if (away.id !== undefined) return away.id === trial.id && away.drawn === true ? ARMS.find((arm) => arm === away.arm) : undefined;
  const provider = text(record(assignment.selected).provider);
  return provider === undefined || provider === "claude" || task.startsWith("RETRO-") ? undefined
    : ARMS.find((arm) => arm === modelTrialArm(trial.id, task) && trial.arms[arm].modelId === text(record(assignment.requested).model));
}

interface TrialTask {
  arm: ModelTrialArm;
  stage: ModelTrialStage;
  at: number;
  mergedAt?: number;
  refixed: boolean;
  attempts: Set<string>;
}

const median = (values: number[]): number | null => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length === 0 ? null : sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** The paired counts of a trial's sealed builds. A task is counted once, from its first pair. Only a pair whose copies were
 *  sent the live build's own prompt counts: rows from before that (2026-12-23) had only the title, and a skip has no copies. */
function scoreTrialBuilds(rows: readonly Row[], trial: ModelTrial): ModelTrialBuildResult {
  const pairs = new Map<string, Record<ModelTrialArm, Row>>();
  for (const row of rows) {
    if (row.step !== MODEL_TRIAL_BUILD_STEP || row.prompt !== "live" || row.trial_id !== trial.id || pairs.has(String(row.task_id))) continue;
    const arms = record(row.arms);
    pairs.set(String(row.task_id), { baseline: record(arms.baseline), candidate: record(arms.candidate) });
  }
  const graded = [...pairs.values()].filter((pair) => ARMS.every((arm) => pair[arm].outcome === "pass" || pair[arm].outcome === "fail"));
  const count = (baseline: string, candidate: string): number =>
    graded.filter((pair) => pair.baseline.outcome === baseline && pair.candidate.outcome === candidate).length;
  const counts = { bothRight: count("pass", "pass"), onlyBaseline: count("pass", "fail"), onlyCandidate: count("fail", "pass"), neither: count("fail", "fail") };
  const priced = graded.filter((pair) => ARMS.every((arm) => (finite(pair[arm].cost_usd) ?? 0) > 0));
  const perArm = <T>(of: (arm: ModelTrialArm) => T): Record<ModelTrialArm, T> => ({ baseline: of("baseline"), candidate: of("candidate") });
  return { ...counts, ungraded: pairs.size - graded.length, difference: pairedDifference(counts, trial.decision),
    costUsd: perArm((arm) => priced.reduce((sum, pair) => sum + finite(pair[arm].cost_usd)!, 0)), costPairs: priced.length,
    medianMinutes: perArm((arm) => median(graded.flatMap((pair) => finite(pair[arm].minutes) ?? []))) };
}

/** Whether an arm's own model answered its calls, and whether enough of them recorded which model did. A trial promotes only when
 *  both hold for both arms; model-trial-health.ts names a running trial that breaks either. */
export function armDelivery(arm: Pick<ModelTrialArmResult, "calls" | "servedOther" | "servedUnknown">): { ownModel: boolean; recorded: boolean } {
  const known = arm.calls - arm.servedUnknown;
  return { ownModel: arm.servedOther <= known * MAX_SERVED_OTHER_SHARE, recorded: known > 0 && known >= arm.calls * MIN_SERVED_KNOWN_SHARE };
}

/** The ledger steps {@link evaluateModelTrial} reads. */
export const MODEL_TRIAL_STEPS: readonly string[] = ["worker.assignment", "worker.attempt", "fix.dispatch", "fix.retrigger",
  "pr.opened", "verdict", "verdict.merged", "pr.terminal", MODEL_TRIAL_BUILD_STEP, HANDED_START_STEP];

/** One trial's result as of `nowMs`, over a whole ledger union, from the stage it had reached. Pure: the same inputs give
 *  the same result. */
export function evaluateModelTrial(rows: readonly Row[], trial: ModelTrial, nowMs: number, reached: ModelTrialStage = "safety",
  handedOver?: ModelTrialHandover): ModelTrialResult {
  const d = trial.decision;
  const stamp = (row: Row): number => Date.parse(text(row.ts) ?? "");
  const lastEntry = Math.min(Date.parse(d.stopOn) + DAY_MS, handedOver ? Date.parse(handedOver.at) : Infinity);
  const ordered = rows.filter((row) => stamp(row) >= Date.parse(trial.startedOn) && stamp(row) <= nowMs).sort((a, b) => stamp(a) - stamp(b));
  // W1-T20436: a build that held a half-finished draft says little about its model, so its task is in neither arm.
  const handed = new Set(ordered.filter((row) => row.step === HANDED_START_STEP && row.outcome === "used")
    .map((row) => experimentTaskIdentity(text(row.task_id))));
  const tasks = new Map<string, TrialTask>();
  const attempts = new Map<string, Row>();
  const pullTask = new Map<string, string>();
  const elsewhere = new Map<string, ModelTrialArm>();
  for (const row of ordered) {
    const task = experimentTaskIdentity(text(row.task_id));
    const url = text(row.pr_url);
    if (url && task && !pullTask.has(url)) pullTask.set(url, task);
    if (row.step === "worker.attempt") {
      const id = text(row.selection_assignment_id);
      if (id) attempts.set(id, row);
      continue;
    }
    if (row.step !== "worker.assignment" || !task || handed.has(task)) continue;
    const assignment = record(row.worker_assignment);
    const drawn = record(record(assignment.routing).model_trial);
    const away = elsewhereArm(task, assignment, trial);
    if (away) elsewhere.set(task, away);
    const arm = ARMS.find((name) => name === drawn.arm);
    if (drawn.id !== trial.id || drawn.drawn !== true || !arm || (!tasks.has(task) && stamp(row) >= lastEntry)) continue;
    const stage = drawn.stage === "holdout" ? "holdout" : "safety";
    const entry = tasks.get(task) ?? { arm, stage, at: stamp(row), refixed: false, attempts: new Set<string>() };
    const id = text(assignment.id);
    if (id) entry.attempts.add(id);
    tasks.set(task, entry);
  }
  for (const row of ordered) {
    const ownId = experimentTaskIdentity(text(row.task_id)) ?? "";
    const own = tasks.get(ownId);
    if (own && row.step === "worker.assignment" && stamp(row) > own.at && (own.mergedAt === undefined || stamp(row) < own.mergedAt)
      && elsewhereArm(ownId, record(row.worker_assignment), trial)) own.refixed = true;
    const entry = tasks.get(pullTask.get(text(row.pr_url) ?? "") ?? text(row.task_id) ?? "");
    if (!entry) continue;
    if ((row.step === "fix.dispatch" || row.step === "fix.retrigger") && row.kind !== "proof_amendment" && stamp(row) > entry.at
      && (entry.mergedAt === undefined || stamp(row) < entry.mergedAt)) entry.refixed = true;
    if (!isMergedLedgerRow(row)) continue;
    const named = Date.parse(text(row.merged_at) ?? "");
    const at = Number.isNaN(named) ? stamp(row) : named;
    if (at >= entry.at) entry.mergedAt = Math.min(at, entry.mergedAt ?? Infinity);
  }
  const horizon = d.horizonHours * HOUR_MS;
  const isSettled = (task: TrialTask): boolean => task.at + horizon <= nowMs;
  const succeeded = (task: TrialTask): boolean => task.mergedAt !== undefined && task.mergedAt <= task.at + horizon && !task.refixed;
  // A call still running has no attempt row yet. Once its task has settled the row is lost, and what served that call is unknown.
  const answered = (task: TrialTask): string[] => [...task.attempts].filter((id) => attempts.has(id) || isSettled(task));
  const arms = Object.fromEntries(ARMS.map((arm) => {
    const own = [...tasks.values()].filter((task) => task.arm === arm);
    const settled = own.filter(isSettled);
    const receipts = own.flatMap((task) => [...task.attempts].map((id) => attempts.get(id)).filter((row) => row !== undefined));
    const served = own.flatMap(answered).map((id) => text(attempts.get(id)?.served_model));
    const costs = settled.flatMap((task) => {
      const spent = [...task.attempts].map((id) => attempts.get(id)).map((row) => finite(row?.notional_cost_usd) ?? finite(row?.total_cost_usd));
      return spent.length > 0 && spent.every((cost) => cost !== undefined && cost > 0) ? [spent.reduce<number>((sum, cost) => sum + cost!, 0)] : [];
    });
    return [arm, {
      arm, modelId: trial.arms[arm].modelId, assigned: own.length, settled: settled.length,
      elsewhere: [...elsewhere].filter(([task, drawnArm]) => drawnArm === arm && !tasks.has(task)).length,
      successes: settled.filter(succeeded).length,
      pending: own.length - settled.length,
      calls: served.length,
      refusals: receipts.filter((row) => Object.hasOwn(row, "safeguard_refusal_category")).length,
      servedOther: served.filter((model) => model !== undefined && model !== trial.arms[arm].modelId).length,
      servedUnknown: served.filter((model) => model === undefined).length,
      costUsd: costs.length === 0 ? null : costs.reduce((sum, cost) => sum + cost, 0), costTasks: costs.length,
      medianMinutes: median(receipts.flatMap((row) => finite(row.worker_duration_ms) ?? []).map((ms) => ms / 60_000)),
    } satisfies ModelTrialArmResult];
  })) as Record<ModelTrialArm, ModelTrialArmResult>;
  const table = Object.fromEntries(STAGES.map((stage) => [stage, Object.fromEntries(ARMS.map((arm) => {
    const settled = [...tasks.values()].filter((task) => task.stage === stage && task.arm === arm && isSettled(task));
    return [arm, { settled: settled.length, successes: settled.filter(succeeded).length }];
  }))])) as StageTable;
  const diff = difference(table, d);
  const meanCost = (arm: ModelTrialArm): number | null => (arms[arm].costUsd === null ? null : arms[arm].costUsd! / arms[arm].costTasks);
  const [baselineCost, candidateCost] = [meanCost("baseline"), meanCost("candidate")];
  const costRatio = baselineCost === null || candidateCost === null ? null : candidateCost / baselineCost;
  const scored = trial.reviews === true ? scoreTrialReviews(ordered, trial.id, d.horizonHours, nowMs) : null;
  const reviews = scored === null ? null : Object.fromEntries(REVIEW_METRICS.map((metric) =>
    [metric, { ...scored[metric], difference: pairedDifference(scored[metric], d) }])) as ModelTrialReviewResult;
  const builds = trial.pairedBuilds === true ? scoreTrialBuilds(ordered, trial) : null;
  const compared = [diff, ...(reviews === null ? [] : REVIEW_METRICS.map((metric) => reviews[metric].difference))];
  const noWorse = compared.includes(null) ? null : compared.every((entry) => entry!.lower > -d.nonInferiorityMargin);
  const harm = [...compared, builds?.difference ?? null].some((entry) => entry !== null && entry.upper < 0);
  const ended = nowMs >= lastEntry + horizon;
  const served = ARMS.map((arm) => ({ calls: arms[arm].calls, ...armDelivery(arms[arm]) }));
  const ownModels = served.every((arm) => arm.ownModel);
  const delivered = ownModels && served.every((arm) => arm.recorded);
  const affordable = costRatio !== null && costRatio <= promotionCeiling("canaryMaxCostRatio");
  // A dearer candidate wins only once the whole range of the live difference is above zero. Until then tasks split evenly: neither a
  // close result nor the sealed builds put it in the lead at that cost.
  const worthMore = costRatio !== null && costRatio <= (d.clearlyBetterMaxCostRatio ?? 0) && diff !== null && diff.lower > 0;
  const promote = noWorse === true && !harm && (affordable || worthMore) && delivered;
  const near = (entry: TrialDifference | null): boolean => entry !== null && entry.estimate >= -d.nonInferiorityMargin / 2;
  const close = compared.every(near) && affordable && delivered;
  // The sealed builds stand in for the live tasks in the safety check only, on their own bound and cost, and never against live calls
  // that another model answered or that left no served model.
  // While a trial waits for another, its candidate leads nothing, whatever the sealed builds show.
  const waiting = trial.after !== undefined && ARMS.every((arm) => arms[arm].assigned === 0);
  const provenApart = !waiting && builds !== null && builds.difference !== null && builds.difference.lower > -d.nonInferiorityMargin && builds.costPairs > 0
    && builds.costUsd.candidate / builds.costUsd.baseline <= promotionCeiling("canaryMaxCostRatio")
    && (diff === null || near(diff)) && compared.slice(1).every(near) && served.every((arm) => arm.calls === 0 || (arm.ownModel && arm.recorded));
  // A noisy rate does not end the holdout; a candidate whose own model no longer does its work, or whose reviews are not compared, does,
  // and tasks split evenly again.
  const safe = close || provenApart || (reached === "holdout" && delivered && !compared.includes(null));
  const lead = promote || (ended ? close : safe);
  return {
    trial_id: trial.id, day: fixedClock(nowMs).iso().slice(0, 10),
    status: harm ? "stopped-harm" : promote ? "concluded" : ended ? "underpowered" : "running",
    stage: safe ? "holdout" : "safety", default_arm: !harm && lead ? "candidate" : "baseline",
    winner: harm ? "baseline" : promote ? "candidate" : null, no_worse: noWorse,
    baseline_model: trial.arms.baseline.modelId, candidate_model: trial.arms.candidate.modelId, capability: trial.capability,
    decision: { ...d }, difference: diff, reviews, builds, cost_ratio: costRatio, arms,
    ...(handedOver ? { handed_over: handedOver } : {}),
  };
}

/** The handover that `result` allows today, or undefined: `next` waits for the trial and compares its models now, both arms have entered
 *  the tasks it names, and the candidate leads nothing and costs more than it may even when it is clearly better. An entered task always
 *  settles, at the horizon if not before. Half of them must have settled already, because only those carry the cost that is judged here. */
export function handoverTo(next: ModelTrial | undefined, result: ModelTrialResult, nowMs: number): ModelTrialHandover | undefined {
  const settled = { baseline: result.arms.baseline.settled, candidate: result.arms.candidate.settled };
  const entered = { baseline: result.arms.baseline.assigned, candidate: result.arms.candidate.assigned };
  const most = Math.max(promotionCeiling("canaryMaxCostRatio"), result.decision.clearlyBetterMaxCostRatio ?? 0);
  if (next?.afterSettled === undefined || result.status !== "running" || result.default_arm !== "baseline" || result.cost_ratio === null
    || result.cost_ratio <= most || ARMS.some((arm) => entered[arm] < next.afterSettled! || settled[arm] < next.afterSettled! / 2)) return undefined;
  return { to: next.id, at: fixedClock(nowMs).iso(), reason: "candidate-costs-too-much-to-win", cost_ratio: result.cost_ratio, max_cost_ratio: most, settled, entered };
}

/** One result row per trial and UTC day. The latest result is kept beside the ledger, where the next spawn reads its stage
 *  and winner. A decided one is written again unchanged on later days: a sequence that has stopped is not read again. */
export async function recordModelTrialResults(opts: { stateDir: string; nowMs?: number; trials?: readonly ModelTrial[];
  /** Called once for each result written, with the trial's earlier ones (model-trial-health.ts). */
  onResult?: (trial: ModelTrial, result: ModelTrialResult, earlier: readonly ModelTrialResult[]) => void }): Promise<ModelTrialResult[]> {
  const nowMs = opts.nowMs ?? systemClock.now();
  const day = fixedClock(nowMs).iso().slice(0, 10);
  const trials = (opts.trials ?? [...readModelTrials(), ...readCodexModelTrials()]).filter((trial) => trial.startedOn <= day);
  const ids = trials.map((trial) => trial.id);
  if (trials.length === 0 || dailyPassCovered(opts.stateDir, MODEL_TRIAL_RESULT_STEP, day, ids)) return [];
  const unread: string[] = [];
  const rows = await readLedgerUnionRecords(opts.stateDir, {
    step: [...MODEL_TRIAL_STEPS, MODEL_TRIAL_RESULT_STEP, ...(trials.some((trial) => trial.reviews) ? MODEL_TRIAL_REVIEW_STEPS : [])],
    since: `${trials.map((trial) => trial.startedOn).sort()[0]}T00:00:00.000Z`,
    onUnreadArchive: (path) => unread.push(path), onUnreadLive: (path) => unread.push(path), onUnreadDirectory: (path) => unread.push(path) });
  if (unread.length > 0) throw new Error(`model trial ledger unreadable: ${unread.join(", ")}`);
  const recorded = trials.flatMap((trial) => {
    const earlier = rows.filter((row) => row.step === MODEL_TRIAL_RESULT_STEP && row.trial_id === trial.id) as Array<Row & ModelTrialResult>;
    if (earlier.some((row) => row.day === day)) return [];
    const latest = readModelTrialResult(opts.stateDir, trial.id);
    const result = latest && latest.status !== "running" ? { ...latest, day } : evaluateModelTrial(rows, trial, nowMs, latest?.stage, latest?.handed_over);
    const next = trials.find((other) => other.after === trial.id && modelTrialActive(other, readModelTrialResult(opts.stateDir, other.id), day));
    const handover = result.handed_over ? undefined : handoverTo(next, result, nowMs);
    if (handover) result.handed_over = handover;
    writeAtomic(modelTrialResultPath(opts.stateDir, trial.id), `${JSON.stringify(result, null, 2)}\n`);
    appendLedger(join(opts.stateDir, LEDGER_FILENAME), { run_id: `MODEL-TRIAL-${trial.id}-${day}`, task_id: trial.id, step: MODEL_TRIAL_RESULT_STEP, ...result });
    opts.onResult?.(trial, result, earlier);
    return [result];
  });
  noteDailyPass(opts.stateDir, MODEL_TRIAL_RESULT_STEP, day, ids);
  return recorded;
}

/** The counts-only shape the public trial page is derived from: no task, pull request, title or reason leaves with it. */
export interface ModelTrialPublication {
  trialId: string;
  baselineModel: string;
  candidateModel: string;
  asOf: string;
  startedAt: string | null;
  decidedAt: string | null;
  status: "collecting" | "promoted" | "stopped-harm" | "stopped-inconclusive";
  /** `safety`: an even split. `holdout`: the candidate is the default and the baseline keeps a random share. */
  stage: ModelTrialStage;
  defaultArm: ModelTrialArm;
  rule: { registeredAt: string; primaryMetric: string; minPerArm: number; confidence: number; nonInferiorityMargin: number; intervalMethod: string;
    /** Cost per task as a multiple of the baseline's: the most at which "no worse" wins, and the most at which "clearly better" does (null: never above the first). */
    costLimits: { noWorse: number; clearlyBetter: number | null } };
  comparisons: Array<{
    role: "worker" | "reviewer-detection" | "reviewer-false-fail";
    kind: "concurrent-ab" | "judge-replay" | "paired-build";
    arms: Record<ModelTrialArm, Omit<ModelTrialArmResult, "arm" | "calls" | "servedUnknown" | "elsewhere"> & { effort: string | null; costBasis: "notional" }>;
    /** Heads both models reviewed: which of them were right. */
    paired: Pick<TrialReviewCounts, "bothRight" | "onlyBaseline" | "onlyCandidate" | "neither"> | null;
    decision: { difference: number; lower: number; upper: number; noWorse: boolean } | null;
  }>;
}

type PublishedComparison = ModelTrialPublication["comparisons"][number];

const publishedDecision = (difference: TrialDifference | null, margin: number): PublishedComparison["decision"] => (difference === null ? null
  : { difference: difference.estimate, lower: difference.lower, upper: difference.upper, noWorse: difference.lower > -margin });

/** One review measure as published. Its successes are heads the model judged right. */
function reviewComparison(metric: ReviewMetric, result: ModelTrialResult, margin: number): PublishedComparison {
  const { bothRight, onlyBaseline, onlyCandidate, neither, costUsd, costReviews, difference } = result.reviews![metric];
  const heads = bothRight + onlyBaseline + onlyCandidate + neither;
  const armOf = (arm: ModelTrialArm): PublishedComparison["arms"][ModelTrialArm] => ({
    modelId: result.arms[arm].modelId, effort: null, assigned: heads, settled: heads,
    successes: bothRight + (arm === "baseline" ? onlyBaseline : onlyCandidate), pending: 0, refusals: 0, servedOther: 0,
    costUsd: costReviews[arm] === 0 ? null : costUsd[arm], costTasks: costReviews[arm], costBasis: "notional", medianMinutes: null });
  return { role: metric === "detection" ? "reviewer-detection" : "reviewer-false-fail", kind: "judge-replay",
    arms: { baseline: armOf("baseline"), candidate: armOf("candidate") }, paired: { bothRight, onlyBaseline, onlyCandidate, neither },
    decision: publishedDecision(difference, margin) };
}

/** The sealed builds as published. */
function buildComparison(result: ModelTrialResult, builds: ModelTrialBuildResult, trial: ModelTrial): PublishedComparison {
  const { bothRight, onlyBaseline, onlyCandidate, neither, ungraded } = builds;
  const graded = bothRight + onlyBaseline + onlyCandidate + neither;
  const armOf = (arm: ModelTrialArm): PublishedComparison["arms"][ModelTrialArm] => ({
    modelId: result.arms[arm].modelId, effort: trial.arms[arm].effort ?? null, assigned: graded + ungraded, settled: graded,
    successes: bothRight + (arm === "baseline" ? onlyBaseline : onlyCandidate), pending: 0, refusals: 0, servedOther: 0,
    costUsd: builds.costPairs === 0 ? null : builds.costUsd[arm], costTasks: builds.costPairs, costBasis: "notional", medianMinutes: builds.medianMinutes[arm] });
  return { role: "worker", kind: "paired-build", arms: { baseline: armOf("baseline"), candidate: armOf("candidate") },
    paired: { bothRight, onlyBaseline, onlyCandidate, neither }, decision: publishedDecision(builds.difference, trial.decision.nonInferiorityMargin) };
}

/** The tasks both models of a trial have built in sealed copies, graded or not. */
export const trialPairs = ({ builds }: Pick<ModelTrialResult, "builds">): number =>
  builds ? builds.bothRight + builds.onlyBaseline + builds.onlyCandidate + builds.neither + builds.ungraded : 0;

/** One trial as published: its latest result row, or zeros from its registration until the first one. */
export function modelTrialPublication(rows: readonly Row[], trial: ModelTrial, asOfMs: number): ModelTrialPublication {
  const own = rows.filter((row) => row.step === MODEL_TRIAL_RESULT_STEP && row.trial_id === trial.id && Date.parse(text(row.ts) ?? "") <= asOfMs)
    .sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts))) as Array<Row & ModelTrialResult>;
  const decided = own.find((row) => row.status !== "running");
  const result = decided ?? own.at(-1) ?? evaluateModelTrial([], trial, asOfMs);
  const { nonInferiorityMargin, confidence, minPerArm, horizonHours } = trial.decision;
  const status = { running: "collecting", concluded: "promoted", "stopped-harm": "stopped-harm", underpowered: "stopped-inconclusive" } as const;
  const started = ARMS.some((arm) => result.arms[arm].assigned > 0) || trialPairs(result) > 0;
  return {
    trialId: trial.id, baselineModel: result.baseline_model, candidateModel: result.candidate_model, asOf: fixedClock(asOfMs).iso(),
    startedAt: started ? `${trial.startedOn}T00:00:00.000Z` : null, decidedAt: decided ? String(decided.ts) : null, status: status[result.status],
    stage: result.stage, defaultArm: result.default_arm,
    rule: {
      registeredAt: `${trial.startedOn}T00:00:00.000Z`, minPerArm, confidence, nonInferiorityMargin,
      primaryMetric: `Tasks merged within ${horizonHours} hours of the model's first work, with no later fix round`,
      intervalMethod: "Asymptotic confidence sequence on the difference in rates, valid at every daily check",
      costLimits: { noWorse: promotionCeiling("canaryMaxCostRatio"), clearlyBetter: trial.decision.clearlyBetterMaxCostRatio ?? null },
    },
    comparisons: [{
      role: "worker", kind: "concurrent-ab", paired: null,
      arms: Object.fromEntries(ARMS.map((arm) => {
        const { arm: _arm, calls: _calls, servedUnknown: _unknown, elsewhere: _elsewhere, ...counts } = result.arms[arm];
        return [arm, { ...counts, effort: trial.arms[arm].effort ?? null, costBasis: "notional" }];
      })) as ModelTrialPublication["comparisons"][number]["arms"],
      decision: publishedDecision(result.difference, nonInferiorityMargin),
    }, ...(result.reviews ? REVIEW_METRICS.map((metric) => reviewComparison(metric, result, nonInferiorityMargin)) : []),
    ...(result.builds ? [buildComparison(result, result.builds, trial)] : [])],
  };
}
