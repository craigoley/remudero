/**
 * lib/field-trials-decision-models.ts — W1-T15907: THE DECISION MODELS FIELD TRIAL, KEPT CURRENT BY THE DAILY PASS.
 *
 * The judge family (lib/field-trials-judges.ts) scores every live answer of the ci-judge, fix-progress and refresh-value
 * judges against what really happened (W1-T15908). This module pools those private cells into the public input of the
 * site's own derivation (remudero-site scripts/derive-decision-models.mjs, PORTAL-T71): per role, model, surface and
 * side, the settled and correct answers, balanced accuracy, abstentions, the paired comparison with the role's primary
 * judge and the settled dollars; and per review-triage question and model, right and wrong answers and the Brier score,
 * with each triage model's request count and dollars. The site turns it into data/decision-models.json, adding the
 * Wilson intervals and the consent; the site import runs that script in the one owner-merged field-trials PR.
 *
 * AGGREGATES ONLY. A row carries a role or question, a model id and counts. No decision key, head, pull request number,
 * task id, input digest or prompt text enters it, a model name the site would refuse is published under
 * {@link decisionModelsSiteId}, and a row with fewer
 * than {@link DECISION_MODELS_MIN_SETTLED} settled answers is withheld here as well as by the site.
 * Only sources whose repository gave the owner's live aggregate consent contribute.
 * A NEW MODEL NEEDS NO HAND STEP: every model with a settled cell is a row, whatever its name, except one whose vendor
 * has not released its results (lib/withheld-models.ts).
 */
import { createHash } from "node:crypto";
import { fixedClock } from "./clock.js";
import type { JudgeTrialCell } from "./field-trials-judges.js";
import type { ReviewTriageScoreGroup } from "./review-triage.js";
import { namesWithheldModel } from "./withheld-models.js";

/** The site withholds a row under this many settled answers (derive-decision-models.mjs MIN_SETTLED); core does too. */
export const DECISION_MODELS_MIN_SETTLED = 10;
/** The roles the site's schema names (remudero-site lib/decision-models.ts DECISION_JUDGE_ROLES). */
export const DECISION_MODELS_ROLES = ["ci-judge", "fix-progress", "refresh-value"] as const;
/** The triage questions the site's schema names (TRIAGE_QUESTIONS). */
export const DECISION_MODELS_TRIAGE_QUESTIONS = ["docs_only", "test_only", "touches_high_risk_paths", "size_band", "needs_human"] as const;
/** The site's model id shape (remudero-site lib/model-call-reliability.ts SAFE_ID). */
export const DECISION_MODELS_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export interface DecisionModelsJudgeInput {
  role: (typeof DECISION_MODELS_ROLES)[number];
  modelId: string;
  surface: "decisions" | "text";
  primary: boolean;
  settled: number;
  correct: number;
  balancedAccuracy: number;
  abstained: number;
  pairedWithPrimary: number;
  onlyModelRight: number;
  onlyPrimaryRight: number;
  /** Answers compared with the primary's on the same input, and those that chose the primary's option. Agreement is
   *  about the choice, not about correctness: two wrong answers can differ. */
  compared: number;
  agreed: number;
  costUsd: number | null;
}

export interface DecisionModelsTriageInput {
  question: (typeof DECISION_MODELS_TRIAGE_QUESTIONS)[number];
  modelId: string;
  right: number;
  wrong: number;
  brier: number;
}

export interface DecisionModelsTriageCostInput { modelId: string; requests: number; costUsd: number }

/** The input file of the site's derive-decision-models.mjs. */
export interface DecisionModelsInput {
  asOf: string;
  windowStart: string;
  judges: DecisionModelsJudgeInput[];
  triage: DecisionModelsTriageInput[];
  triageCost: DecisionModelsTriageCostInput[];
}

export type DecisionModelsDerivation =
  | { state: "derived"; input: DecisionModelsInput; withheldRows: number }
  | { state: "withheld"; reason: string };

/** One triage answer request: its model, its settled dollars and its row time. */
export interface DecisionModelsTriageRequest { modelId: string; settledUsd: number; ts?: string | null }

/**
 * W1-T15907: the site id of a model name. A name the site accepts is its own id; any other accepted name (a
 * provider-qualified alias such as `provider/deployment`) becomes its safe characters plus a digest of the whole name,
 * so a new model needs no rename and two names never share an id.
 */
export function decisionModelsSiteId(name: string): string {
  if (DECISION_MODELS_SAFE_ID.test(name)) return name;
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 70);
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
  return safe.length === 0 ? `model-${digest}` : `${safe}-${digest}`;
}

const isRole = (role: string): role is DecisionModelsJudgeInput["role"] => (DECISION_MODELS_ROLES as readonly string[]).includes(role);
const isQuestion = (question: string): question is DecisionModelsTriageInput["question"] =>
  (DECISION_MODELS_TRIAGE_QUESTIONS as readonly string[]).includes(question);

/**
 * W1-T15907: the site's input from the judge family's live settled cells, the review-triage score groups and the
 * triage requests. Cells pool over sources and weeks by role, model, surface and side; balanced accuracy is recomputed
 * from the pooled per-class tallies. `windowStart` is the Monday of the oldest week that contributed a published row.
 * Withheld, never partial-but-silent: with no row to publish the derivation says why. `args.asOf` is the pass's time and
 * never enters the artifact.
 */
export function deriveDecisionModelsInput(args: { asOf: string; cells: readonly JudgeTrialCell[];
  triage: readonly ReviewTriageScoreGroup[]; triageRequests: readonly DecisionModelsTriageRequest[];
  withheld?: (model: string) => boolean;
  /** W1-T18886: when the first of the sources stops being complete, counted from the window's start; null when none does. */
  endsAt?: (fromMs: number) => number | null }): DecisionModelsDerivation {
  const withheld = args.withheld ?? namesWithheldModel;
  type Pool = Omit<DecisionModelsJudgeInput, "balancedAccuracy" | "costUsd"> & { costUsd: number | null; byClass: Map<string, { settled: number; correct: number }>; oldest: string; newest: string | null };
  const pools = new Map<string, Pool>();
  for (const cell of args.cells) {
    const figures = cell.settled;
    if (cell.basis !== "live" || figures === undefined || !isRole(cell.role) || withheld(cell.model)) continue;
    const primary = cell.side === "primary";
    const surface = cell.modelSurface === "decisions" ? "decisions" as const : "text" as const;
    const modelId = decisionModelsSiteId(cell.model);
    const key = JSON.stringify([cell.role, modelId, surface, primary]);
    const pool = pools.get(key) ?? { role: cell.role, modelId, surface, primary, settled: 0, correct: 0, abstained: 0,
      pairedWithPrimary: 0, onlyModelRight: 0, onlyPrimaryRight: 0, compared: 0, agreed: 0, costUsd: null, byClass: new Map(),
      oldest: cell.period, newest: null };
    pool.settled += figures.settled;
    pool.correct += figures.correct;
    pool.abstained += figures.abstained;
    // The primary's own row is not compared with itself.
    if (!primary) {
      pool.pairedWithPrimary += figures.paired.answers;
      pool.onlyModelRight += figures.paired.onlyModelRight;
      pool.onlyPrimaryRight += figures.paired.onlyPrimaryRight;
      pool.compared += cell.agreement.compared;
      pool.agreed += cell.agreement.agreed;
    }
    if (figures.settledUsd !== null) pool.costUsd = (pool.costUsd ?? 0) + figures.settledUsd;
    for (const [outcome, tally] of Object.entries(figures.byClass)) {
      const before = pool.byClass.get(outcome) ?? { settled: 0, correct: 0 };
      pool.byClass.set(outcome, { settled: before.settled + tally.settled, correct: before.correct + tally.correct });
    }
    if (figures.settled > 0 && cell.period < pool.oldest) pool.oldest = cell.period;
    if (figures.settled > 0 && cell.newestAt !== null && (pool.newest === null || cell.newestAt > pool.newest)) pool.newest = cell.newestAt;
    pools.set(key, pool);
  }
  let withheldRows = 0;
  const judges: DecisionModelsJudgeInput[] = [];
  const periods: string[] = [];
  const newest: string[] = [];
  for (const pool of pools.values()) {
    if (pool.settled < DECISION_MODELS_MIN_SETTLED) { withheldRows += 1; continue; }
    const recalls = [...pool.byClass.values()].filter((tally) => tally.settled > 0).map((tally) => tally.correct / tally.settled);
    const { byClass: _byClass, oldest, newest: newestAt, ...row } = pool;
    judges.push({ ...row, balancedAccuracy: recalls.reduce((sum, recall) => sum + recall, 0) / recalls.length });
    periods.push(oldest);
    if (newestAt !== null) newest.push(newestAt);
  }
  judges.sort((a, b) => a.role.localeCompare(b.role) || Number(b.primary) - Number(a.primary) || b.settled - a.settled
    || a.modelId.localeCompare(b.modelId) || a.surface.localeCompare(b.surface));
  const triage: DecisionModelsTriageInput[] = [];
  for (const group of args.triage) {
    if (withheld(group.candidate)) continue;
    if (!isQuestion(group.question) || group.brier === null || group.right + group.wrong < DECISION_MODELS_MIN_SETTLED) { withheldRows += 1; continue; }
    triage.push({ question: group.question, modelId: decisionModelsSiteId(group.candidate), right: group.right, wrong: group.wrong, brier: group.brier });
  }
  triage.sort((a, b) => a.question.localeCompare(b.question) || a.modelId.localeCompare(b.modelId));
  const published = new Set(triage.map((row) => row.modelId));
  const costs = new Map<string, DecisionModelsTriageCostInput>();
  const triageTimes: string[] = [];
  for (const request of args.triageRequests) {
    const modelId = decisionModelsSiteId(request.modelId);
    if (!published.has(modelId)) continue;
    const before = costs.get(modelId) ?? { modelId, requests: 0, costUsd: 0 };
    costs.set(modelId, { modelId, requests: before.requests + 1, costUsd: before.costUsd + request.settledUsd });
    if (typeof request.ts === "string" && Number.isFinite(Date.parse(request.ts))) triageTimes.push(request.ts);
  }
  const triageCost = [...costs.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
  if (judges.length + triage.length === 0) return { state: "withheld", reason: "no-row-reaches-the-settled-minimum" };
  // Both dates come from the evidence, never the clock, so a refresh of the same evidence derives the same bytes and
  // opens no PR: as of the newest contributing judgment or triage request, from the oldest contributing week or request.
  const times = [...newest, ...(triage.length > 0 ? triageTimes : [])].sort();
  if (times.length === 0) return { state: "withheld", reason: "no-evidence-time" };
  const starts = [...periods.map((period) => `${period}T00:00:00.000Z`), ...(triage.length > 0 ? triageTimes.map((at) => `${at.slice(0, 10)}T00:00:00.000Z`) : [])].sort();
  const windowStart = starts[0]!;
  // An incomplete source dates the whole artifact: the site prints this as the end of the evidence.
  const newestMs = Date.parse(times.at(-1)!), endsAt = args.endsAt?.(Date.parse(windowStart)) ?? newestMs;
  if (endsAt <= Date.parse(windowStart)) return { state: "withheld", reason: "source-incomplete-from-window-start" };
  const asOf = endsAt < newestMs ? fixedClock(endsAt).iso() : times.at(-1)!;
  return { state: "derived", input: { asOf, windowStart, judges, triage, triageCost }, withheldRows };
}

/** W1-T15907: the triage requests of review-triage `decision.answered` rows: each answered request's model and dollars. */
export function decisionModelsTriageRequests(lines: readonly Record<string, unknown>[], role: string): DecisionModelsTriageRequest[] {
  const out: DecisionModelsTriageRequest[] = [];
  for (const line of lines) {
    if (line.step !== "decision.answered" || line.role !== role || line.outcome !== "answered" || typeof line.candidate !== "string") continue;
    const settledUsd = typeof line.settled_usd === "number" && Number.isFinite(line.settled_usd) && line.settled_usd >= 0 ? line.settled_usd : 0;
    out.push({ modelId: line.candidate, settledUsd, ts: typeof line.ts === "string" ? line.ts : null });
  }
  return out;
}
