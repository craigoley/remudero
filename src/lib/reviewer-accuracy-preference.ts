/**
 * lib/reviewer-accuracy-preference.ts — W1-T15449: the reviewer each risk level's measured accuracy names.
 *
 * The cases are the ones both providers judged: a scored live/shadow pair (W1-T15448) or a calibration case both
 * reviewed (W1-T12145). A head's risk comes from its live review's `review.semantic_mode` row. A provider is learned at
 * a level only when its false-FAIL and detection rates are both no worse than the other's and the W1-T14147 sequential
 * test reads one of them decided in its favour. Otherwise the level has none and the declared preference stands.
 *
 * `rmd review` calls {@link reviewerPreferenceAt} where it spawns an unpinned reviewer, so a change the evidence made is
 * logged at the next such review.
 */
import { dirname } from "node:path";
import type { Clock } from "./clock.js";
import { appendLedger } from "./ledger.js";
import { ledgerLineDigests, ledgerRowsFor } from "./ledger-union.js";
import { TASK_RISKS, type TaskRisk } from "./plan.js";
import { LEARNED_REVIEWER_STEP, learnedReviewersFromRows, type LearnedReviewers, type ReviewerRiskPreference } from "./provider-routing-policy.js";
import { pairScores, REVIEW_SHADOW_PAIR_SCORED_STEP, REVIEW_SHADOW_PAIR_STEP } from "./review-shadow-pairs.js";
import { CALIBRATION_ALPHA, calibrationRunFromRow, REVIEW_CALIBRATION_CASE_STEP, type CalibrationRun } from "./reviewer-calibration.js";
import { mergeDifferenceSequence } from "./sequential-test.js";
import { unsettledHeads, VERDICT_OUTCOME_STEP, verdictOutcomeOf } from "./verdict-calibration.js";

type Row = Record<string, unknown>;
type CaseKind = CalibrationRun["kind"];
/** The two providers a reviewer role preference can name. */
const COMPARED = ["claude", "codex"] as const;
type Compared = (typeof COMPARED)[number];

/** One case both providers judged: each one's share of right verdicts on it, from 0 to 1. */
export interface PairedCase {
  kind: CaseKind;
  at: string;
  claude: number;
  codex: number;
}

export type ReviewerScoresByRisk = Record<TaskRisk, PairedCase[]>;

const isCompared = (value: unknown): value is Compared => COMPARED.includes(value as Compared);
const rightVerdict = (kind: CaseKind): "PASS" | "FAIL" => (kind === "control" ? "PASS" : "FAIL");
const headKey = (row: Row): string => `${String(row.pr_url)}\0${String(row.head_sha)}`;

/** Each head's risk level, joined from its review's `review.semantic_mode` row by run id. */
function riskByHead(rows: readonly Row[]): Map<string, TaskRisk> {
  const byRun = new Map<unknown, TaskRisk>();
  for (const row of rows) {
    const risk = TASK_RISKS.find((level) => level === row.task_risk);
    if (row.step === "review.semantic_mode" && typeof row.run_id === "string" && risk !== undefined) byRun.set(row.run_id, risk);
  }
  const byHead = new Map<string, TaskRisk>();
  for (const row of rows) {
    const risk = byRun.get(row.run_id);
    if (row.step === "review.posted" && typeof row.head_sha === "string" && risk !== undefined) byHead.set(row.head_sha, risk);
  }
  return byHead;
}

/** The scored live/shadow pairs as paired cases. A row {@link pairScores} counts for neither model counts here for none. */
function shadowCases(rows: readonly Row[]): Array<PairedCase & { headSha: string }> {
  const pairs = new Map(rows.filter((r) => r.step === REVIEW_SHADOW_PAIR_STEP && r.outcome === "paired").map((r) => [headKey(r), r]));
  return rows.flatMap((row) => {
    if (row.step !== REVIEW_SHADOW_PAIR_SCORED_STEP || typeof row.head_sha !== "string") return [];
    if (pairScores([pairs.get(headKey(row)) ?? {}, row]).length === 0) return [];
    const kind: CaseKind = row.right === "PASS" ? "control" : "escaped-defect";
    const right: Partial<Record<Compared, number>> = {};
    for (const side of [row.live, row.shadow] as Array<Row | undefined>) {
      if (isCompared(side?.provider)) right[side.provider] = Number(side.verdict === rightVerdict(kind));
    }
    const { claude, codex } = right;
    if (claude === undefined || codex === undefined) return [];
    return [{ headSha: row.head_sha, kind, at: String(row.at), claude, codex }];
  });
}

/** The calibration cases both providers gave a verdict on, per epoch; a provider with several models takes their mean.
 *  An escaped-defect case whose head's outcomes settle nothing has no right verdict, so it counts for neither. */
function calibrationCases(rows: readonly Row[]): Array<PairedCase & { headSha: string }> {
  const unsettled = unsettledHeads(rows.flatMap((row) => verdictOutcomeOf(row) ?? []));
  const runs = new Map<string, CalibrationRun>();
  for (const row of rows) {
    if (row.step !== REVIEW_CALIBRATION_CASE_STEP) continue;
    const run = calibrationRunFromRow(row);
    if (run === undefined || run.verdict === null || (run.kind === "escaped-defect" && unsettled.has(run.caseId))) continue;
    runs.set(`${run.epoch}\0${run.caseId}\0${run.provider}:${run.model}`, run);
  }
  const cases = new Map<string, { headSha: string; kind: CaseKind; at: string } & Record<Compared, number[]>>();
  for (const run of runs.values()) {
    if (!isCompared(run.provider)) continue;
    const key = `${run.epoch}\0${run.caseId}`;
    const entry = cases.get(key) ?? { headSha: run.caseId, kind: run.kind, at: run.at, claude: [], codex: [] };
    entry[run.provider].push(Number(run.verdict === rightVerdict(run.kind)));
    if (run.at > entry.at) entry.at = run.at;
    cases.set(key, entry);
  }
  const mean = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
  return [...cases.values()].filter((c) => c.claude.length > 0 && c.codex.length > 0)
    .map((c) => ({ ...c, claude: mean(c.claude), codex: mean(c.codex) }));
}

/** Every paired case of a known risk level, each level's in the order it was measured. */
export function reviewerScoresByRisk(rows: readonly Row[]): ReviewerScoresByRisk {
  const risks = riskByHead(rows);
  const byRisk: ReviewerScoresByRisk = { low: [], medium: [], high: [] };
  for (const { headSha, ...paired } of [...shadowCases(rows), ...calibrationCases(rows)].sort((a, b) => a.at.localeCompare(b.at))) {
    const risk = risks.get(headSha);
    if (risk !== undefined) byRisk[risk].push(paired);
  }
  return byRisk;
}

export interface AccuracyRate {
  cases: number;
  hits: number;
  rate: number | null;
}

/** One metric's paired comparison: each provider's rate over the same cases, and the sequential test's p-value. */
export interface MetricComparison {
  claude: AccuracyRate;
  codex: AccuracyRate;
  p_value: number;
}

export interface ReviewerComparison {
  /** The provider the level's evidence names, or null when undecided. */
  provider: Compared | null;
  /** The smallest p-value among the metrics that decided for `provider`; with none, the smallest of the two. */
  pValue: number;
  controlFalseFail: MetricComparison;
  escapedDetection: MetricComparison;
}

/** One metric's comparison, with `lead` (claude's right verdicts minus codex's) and whom the test decided for. */
function compareMetric(cases: readonly PairedCase[], kind: CaseKind): { shown: MetricComparison; lead: number; decided?: Compared } {
  const own = cases.filter((c) => c.kind === kind);
  const differences = own.map((c) => c.claude - c.codex);
  const test = mergeDifferenceSequence(differences.map((d) => ({ lower: d, upper: d })), CALIBRATION_ALPHA);
  const rateOf = (provider: Compared): AccuracyRate => {
    const right = own.reduce((sum, c) => sum + c[provider], 0);
    // A control's hit is a false FAIL (a wrong answer); an escaped defect's hit is a detection.
    const hits = kind === "control" ? own.length - right : right;
    return { cases: own.length, hits, rate: own.length === 0 ? null : hits / own.length };
  };
  const decided = own.length === 0 || test.pValue > CALIBRATION_ALPHA ? undefined
    : test.lower > 0 ? "claude" as const : test.upper < 0 ? "codex" as const : undefined;
  return {
    shown: { claude: rateOf("claude"), codex: rateOf("codex"), p_value: test.pValue },
    lead: differences.reduce((sum, d) => sum + d, 0),
    ...(decided ? { decided } : {}),
  };
}

function compareAtRisk(cases: readonly PairedCase[]): ReviewerComparison {
  const falseFail = compareMetric(cases, "control");
  const detection = compareMetric(cases, "escaped-defect");
  const metrics = [falseFail, detection];
  // "No worse" needs cases of both metrics: a metric nobody measured shows nothing.
  const provider = COMPARED.find((candidate) =>
    metrics.every((m) => m.shown.claude.cases > 0 && (candidate === "claude" ? m.lead >= 0 : m.lead <= 0)) &&
    metrics.some((m) => m.decided === candidate)) ?? null;
  const deciding = provider === null ? metrics : metrics.filter((m) => m.decided === provider);
  return {
    provider,
    pValue: Math.min(...deciding.map((m) => m.shown.p_value)),
    controlFalseFail: falseFail.shown,
    escapedDetection: detection.shown,
  };
}

/** The provider each risk level's measured accuracy names, or none, with the evidence behind it. */
export function learnedReviewerPreference(scores: ReviewerScoresByRisk): Record<TaskRisk, ReviewerComparison> {
  return { low: compareAtRisk(scores.low), medium: compareAtRisk(scores.medium), high: compareAtRisk(scores.high) };
}

/** One row per risk level whose learned reviewer differs from the one its newest change row names. */
export function learnedReviewerChangeRows(
  comparisons: Record<TaskRisk, ReviewerComparison>,
  rows: readonly Row[],
  at: string,
): Row[] {
  const prior = learnedReviewersFromRows(rows);
  return TASK_RISKS.flatMap((risk) => {
    const { provider, pValue, controlFalseFail, escapedDetection } = comparisons[risk];
    const from = prior[risk] ?? null;
    return from === provider ? [] : [{
      step: LEARNED_REVIEWER_STEP, at, risk, from, to: provider, p_value: pValue,
      control_false_fail: controlFalseFail, escaped_detection: escapedDetection,
    }];
  });
}

/** The steps the preference reads. */
export const REVIEWER_ACCURACY_READ_STEPS = [
  "review.posted", "review.semantic_mode", REVIEW_SHADOW_PAIR_STEP, REVIEW_SHADOW_PAIR_SCORED_STEP, REVIEW_CALIBRATION_CASE_STEP,
  VERDICT_OUTCOME_STEP, LEARNED_REVIEWER_STEP,
];

/** A `review.posted` row cut to the fields the risk join reads: the posted rows are most of the union's bytes. */
function accuracyRowOf(row: Row): Row {
  return row.step === "review.posted" ? { ts: row.ts, step: row.step, run_id: row.run_id, head_sha: row.head_sha } : row;
}

/** The preference's rows, read off the daemon loop with each archive's lines kept beside the ledger. An incomplete
 *  union throws: a short history would withdraw a learned reviewer, or log a change that did not happen. */
async function readReviewerAccuracyRows(stateDir: string): Promise<Row[]> {
  const steps = REVIEWER_ACCURACY_READ_STEPS;
  const rotationLines = ledgerLineDigests(stateDir, { holder: "reviewer-accuracy-preference", version: "1", steps });
  const read = await ledgerRowsFor(stateDir, { steps }, { refuseIncomplete: true, rotationLines });
  if (!read.ok) throw new Error(`the ledger union under ${stateDir} is incomplete; unread: ${read.unread.join(", ")}`);
  return read.rows.map(accuracyRowOf);
}

/** Reads the measured cases, logs each level whose learned reviewer changed, and returns the reviewer per level. */
export async function refreshLearnedReviewers(ledgerPath: string, runId: string, clock: Clock): Promise<LearnedReviewers> {
  const rows = await readReviewerAccuracyRows(dirname(ledgerPath));
  const comparisons = learnedReviewerPreference(reviewerScoresByRisk(rows));
  for (const change of learnedReviewerChangeRows(comparisons, rows, clock.iso())) {
    appendLedger(ledgerPath, { run_id: runId, task_id: "REVIEWER-CALIBRATION", lane: "review", ...change, step: LEARNED_REVIEWER_STEP });
  }
  return Object.fromEntries(TASK_RISKS.flatMap((risk) => {
    const { provider } = comparisons[risk];
    return provider === null ? [] : [[risk, provider]];
  }));
}

/** The router's reviewer input for a head at `risk`. A history that cannot be read or logged leaves the declared
 *  preference: no review is held over it. */
export async function reviewerPreferenceAt(
  ledgerPath: string,
  runId: string,
  clock: Clock,
  risk: TaskRisk,
): Promise<ReviewerRiskPreference | undefined> {
  try {
    return { risk, learned: await refreshLearnedReviewers(ledgerPath, runId, clock) };
  } catch (error) {
    console.error(`rmd review: learned reviewer unavailable, keeping the declared preference: ${String(error)}`);
    return undefined;
  }
}
