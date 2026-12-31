import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { systemClock } from "./clock.js";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import { appendLedgerWhole } from "./ledger.js";
import { REVIEW_CALIBRATION_RESULT_STEP, type CalibrationRate } from "./reviewer-calibration.js";
import { loadReviewerHealthState, reviewerHealthStatePath } from "./reviewer-health.js";

export const REVIEWER_ECONOMY_MODEL = "gpt-6-luna";
export const REVIEWER_ECONOMY_ENABLED = "review.reviewer.economy_enabled";
export const REVIEWER_ECONOMY_DISABLED = "review.reviewer.economy_disabled";
export const REVIEWER_ECONOMY_ESCALATED = "review.reviewer.economy_escalated";
const DIVERGENCE_OPENED = "reviewer.model_divergence_opened";
const SETTING_STEPS = new Set<string>([REVIEWER_ECONOMY_ENABLED, REVIEWER_ECONOMY_DISABLED]);
const ECONOMY_STEPS = [...SETTING_STEPS, REVIEW_CALIBRATION_RESULT_STEP, DIVERGENCE_OPENED];
const ATTEMPT_STEPS = ["review.reviewer", "review.semantic_incomplete", "review.posted", "review.stood_down", REVIEWER_ECONOMY_ESCALATED,
  "shadow.review.reviewer", "shadow.review.semantic_incomplete", "shadow.review.shadow_verdict", "shadow.review.stood_down"];
const REPLAY_STEPS = ["review.semantic_mode", "review.reviewer", "review.posted"];

type Row = Record<string, unknown>;
export type ReviewerHistoryReader = (stateDir: string, steps: string[], prUrl?: string) => Promise<Row[] | undefined>;
type Escalation = { priorAttemptId: string; fromModel: string; cause: "withheld" | "incomplete" | "floor-contradicted" };
type ReviewerStart = { start: "economy-first" } | { start: "mount-tier"; escalation?: Escalation };

function time(row: Row): number {
  return typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
}

function chronological(rows: readonly Row[]): Row[] {
  return rows.filter(row => Number.isFinite(time(row))).sort((first, second) => time(first) - time(second));
}

export function indexReviewerHistory(rows: readonly Row[]): ReadonlyMap<unknown, Row[]> {
  const byStep = new Map<unknown, Row[]>();
  for (const row of rows) {
    const group = byStep.get(row.step);
    if (group === undefined) byStep.set(row.step, [row]);
    else group.push(row);
  }
  return byStep;
}

export function reviewerStartTier({ taskRisk, ledgerRows, prUrl, headSha }: {
  taskRisk?: string; ledgerRows: readonly Row[]; prUrl: string; headSha: string;
}): ReviewerStart {
  if (taskRisk !== "low") return { start: "mount-tier" };
  const settings = chronological(ledgerRows.filter(row => SETTING_STEPS.has(String(row.step))));
  const enabled = indexReviewerHistory(settings).get(REVIEWER_ECONOMY_ENABLED)?.at(-1);

  const head = ledgerRows.filter(row => row.pr_url === prUrl && row.head_sha === headSha &&
    (!String(row.step).startsWith("shadow.") || row.record_only === true));
  const starts = new Set(head.filter(row => (row.step === "review.reviewer" || row.step === "shadow.review.reviewer") && row.start_capability === "economy")
    .map(row => row.review_attempt_id));
  const failed = chronological(head).findLast(row => typeof row.review_attempt_id === "string" &&
    (row.start_capability === "economy" || starts.has(row.review_attempt_id)) &&
    (row.step === "review.semantic_incomplete" || row.step === "shadow.review.semantic_incomplete" || row.economy_outcome === "incomplete" || row.economy_outcome === "floor-contradicted"));
  if (failed === undefined) return { start: enabled !== undefined && enabled === settings.at(-1) ? "economy-first" : "mount-tier" };
  const escalations = indexReviewerHistory(head).get(REVIEWER_ECONOMY_ESCALATED) ?? [];
  if (escalations.some(row => row.prior_attempt_id === failed.review_attempt_id)) return { start: "mount-tier" };
  return {
    start: "mount-tier",
    escalation: {
      priorAttemptId: failed.review_attempt_id as string,
      fromModel: typeof failed.routed_model === "string" ? failed.routed_model : REVIEWER_ECONOMY_MODEL,
      cause: failed.economy_outcome === "incomplete" || failed.economy_outcome === "floor-contradicted"
        ? failed.economy_outcome : "withheld",
    },
  };
}

type MeasuredRate = CalibrationRate & { lower: number; upper: number };
function measuredRate(value: unknown): MeasuredRate | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const rate = value as MeasuredRate;
  return Number.isSafeInteger(rate.cases) && rate.cases > 0 &&
    Number.isFinite(rate.lower) && Number.isFinite(rate.upper) &&
    rate.lower >= 0 && rate.upper <= 1 && rate.lower <= rate.upper ? rate : undefined;
}

function calibrationComparison(luna: Row, baseline: Row) {
  const lunaFalseFail = measuredRate(luna.control_false_fail);
  const baselineFalseFail = measuredRate(baseline.control_false_fail);
  const lunaDetection = measuredRate(luna.escaped_detection);
  const baselineDetection = measuredRate(baseline.escaped_detection);
  // Subtract opposite Wilson endpoints. The two tails bound each one-sided comparison at 95%.
  const falseFailUpper = lunaFalseFail && baselineFalseFail ? lunaFalseFail.upper - baselineFalseFail.lower : null;
  const detectionLower = lunaDetection && baselineDetection ? lunaDetection.lower - baselineDetection.upper : null;
  const falseFailPasses = lunaFalseFail && baselineFalseFail && lunaFalseFail.upper <= baselineFalseFail.lower + 0.05;
  const detectionPasses = lunaDetection && baselineDetection && lunaDetection.lower >= baselineDetection.upper - 0.10;
  return {
    passes: falseFailPasses === false || detectionPasses === false ? false : falseFailPasses && detectionPasses,
    false_fail_excess_upper_95: falseFailUpper,
    detection_difference_lower_95: detectionLower,
    luna: { control_false_fail: lunaFalseFail, escaped_detection: lunaDetection },
    baseline: { control_false_fail: baselineFalseFail, escaped_detection: baselineDetection },
    calibration_run_id: luna.run_id, calibration_epoch: luna.epoch,
  };
}

function calibrationHistory(rows: readonly Row[], baselineModel: string) {
  const passes = new Map<string, Map<string, Row>>();
  for (const row of rows) {
    if (row.outcome !== "scored" ||
      (row.provider !== "codex" || row.model !== REVIEWER_ECONOMY_MODEL) &&
      (row.provider !== "claude" || row.model !== baselineModel) ||
      typeof row.run_id !== "string" || typeof row.epoch !== "number" || typeof row.model !== "string") continue;
    const key = `${row.run_id}:${row.epoch}`;
    const models = passes.get(key) ?? new Map<string, Row>();
    models.set(`${row.provider}:${row.model}`, row);
    passes.set(key, models);
  }
  return Array.from(passes.values()).map(models => {
    const luna = models.get(`codex:${REVIEWER_ECONOMY_MODEL}`);
    const baseline = models.get(`claude:${baselineModel}`);
    return {
      at: Math.max(...Array.from(models.values(), time)),
      comparison: luna && baseline ? calibrationComparison(luna, baseline) : undefined,
    };
  }).sort((first, second) => first.at - second.at);
}

export interface EconomyReplayCase {
  prUrl: string;
  headSha: string;
  inputDigest: string;
  recorded: readonly { claim: string; met: boolean }[];
  durationMs: number;
}

type ReplayVerdicts = readonly { claim: string; met: boolean }[];
export type EconomyReplaySample = { criteria?: ReplayVerdicts; durationMs: number };

function verdicts(value: unknown): ReplayVerdicts | undefined {
  return Array.isArray(value) && value.length > 0 && value.every(criterion =>
    typeof criterion?.claim === "string" && typeof criterion.met === "boolean") ? value : undefined;
}

export function reviewerEconomyReplayCases(rows: readonly Row[], limit: number): EconomyReplayCase[] {
  const byStep = indexReviewerHistory(rows);
  const riskByRun = new Map((byStep.get("review.semantic_mode") ?? []).map(row => [row.run_id, row.task_risk]));
  const calls = new Map<unknown, number>();
  for (const row of byStep.get("review.reviewer") ?? []) {
    const duration = row.worker_duration_ms;
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
      const id = row.review_attempt_id ?? row.run_id;
      calls.set(id, (calls.get(id) ?? 0) + duration);
    }
  }
  const cases = new Map<string, EconomyReplayCase>();
  for (const row of chronological(byStep.get("review.posted") ?? []).reverse()) {
    if (cases.size === limit) break;
    if (row.reviewer_outcome !== "success" || (row.task_risk ?? riskByRun.get(row.run_id)) !== "low" ||
      typeof row.pr_url !== "string" || typeof row.head_sha !== "string" || typeof row.review_input_digest !== "string") continue;
    const recorded = verdicts((row.decision_verdict as { criteria?: unknown } | undefined)?.criteria);
    const durationMs = calls.get(row.review_attempt_id ?? row.run_id);
    const key = `${row.pr_url}:${row.head_sha}`;
    if (recorded && durationMs !== undefined && !cases.has(key)) cases.set(key, {
      prUrl: row.pr_url, headSha: row.head_sha, inputDigest: row.review_input_digest, recorded, durationMs,
    });
  }
  return [...cases.values()];
}

export async function compareReviewerReplay(cases: readonly EconomyReplayCase[],
  review: (entry: EconomyReplayCase, tier: "mount-tier" | "economy-first") => Promise<EconomyReplaySample>) {
  let compared = 0, mountDisagreed = 0, lunaDisagreed = 0, mountWithheld = 0, lunaWithheld = 0;
  const mountDurations: number[] = [], lunaDurations: number[] = [];
  for (const entry of cases) {
    const first = await review(entry, "mount-tier");
    const second = await review(entry, "mount-tier");
    const luna = await review(entry, "economy-first");
    mountDurations.push(first.durationMs, second.durationMs);
    lunaDurations.push(luna.durationMs);
    const aligned = (sample: EconomyReplaySample): ReplayVerdicts | undefined =>
      sample.criteria?.length === entry.recorded.length &&
      sample.criteria.every((criterion, i) => criterion.claim === entry.recorded[i]!.claim) ? sample.criteria : undefined;
    const left = aligned(first), right = aligned(second), economy = aligned(luna);
    mountWithheld += Number(left === undefined) + Number(right === undefined);
    lunaWithheld += Number(economy === undefined);
    if (!left || !right || !economy) continue;
    for (const [i, recorded] of entry.recorded.entries()) {
      compared += 1;
      mountDisagreed += Number(left[i]!.met !== right[i]!.met);
      lunaDisagreed += Number(economy[i]!.met !== recorded.met);
    }
  }
  return {
    passes: compared > 0 && lunaDisagreed <= mountDisagreed && 2 * lunaWithheld <= mountWithheld,
    replay_size: cases.length, compared_criteria: compared,
    mount_disagreement_rate: compared === 0 ? null : mountDisagreed / compared,
    luna_disagreement_rate: compared === 0 ? null : lunaDisagreed / compared,
    mount_withheld: mountWithheld, luna_withheld: lunaWithheld,
    mount_duration_ms: mountDurations.sort((a, b) => a - b), luna_duration_ms: lunaDurations.sort((a, b) => a - b),
  };
}
type ReplayComparison = Awaited<ReturnType<typeof compareReviewerReplay>>;

export async function readReviewerReplayCases(stateDir: string, limit: number, readHistory: ReviewerHistoryReader): Promise<EconomyReplayCase[]> {
  const rows = await readHistory(stateDir, REPLAY_STEPS);
  if (rows === undefined) throw new Error("review replay ledger history is incomplete");
  return reviewerEconomyReplayCases(rows, limit);
}

export async function readReviewerStartRows(ledgerPath: string, baseline: string, prUrl: string,
  readHistory: ReviewerHistoryReader, replay?: ReplayComparison): Promise<Row[]> {
  const stateDir = dirname(ledgerPath);
  const readSettings = () => readHistory(stateDir, ECONOMY_STEPS);
  const rows = await readSettings();
  if (rows === undefined) return [];
  const setting = economySetting(stateDir, rows, baseline, replay);
  let active = setting.active;
  if (setting.change !== undefined) {
    // Re-read under the lock so overlapping reviews cannot emit duplicate transitions.
    let lock;
    try {
      lock = acquireDrainLock(join(stateDir, "reviewer-economy.lock"));
    } catch (error) {
      if (!(error instanceof DrainLockError)) throw error;
      return [];
    }
    try {
      const fresh = await readSettings();
      if (fresh === undefined) return [];
      const latest = economySetting(stateDir, fresh, baseline, replay);
      active = latest.active;
      if (latest.change !== undefined) {
        const { step, ...fields } = latest.change;
        if (appendLedgerWhole(ledgerPath, { run_id: `reviewer-economy-${randomUUID()}`,
          task_id: "REVIEWER-ECONOMY", lane: "review", step, ...fields })) {
          active = latest.change.replay === undefined ? undefined : { ...latest.change, ts: systemClock.iso() };
        }
      }
    } finally {
      lock.release();
    }
  }
  if (replay !== undefined) return active === undefined ? [] : [active];
  if (active === undefined && !indexReviewerHistory(rows).has(REVIEWER_ECONOMY_ENABLED)) return [];
  const attempts = await readHistory(stateDir, ATTEMPT_STEPS, prUrl);
  return attempts === undefined ? [] : [...attempts, ...(active === undefined ? [] : [active])];
}

function economySetting(stateDir: string, rows: readonly Row[], baseline: string, replay?: ReplayComparison): {
  active?: Row; change?: Row & { step: string };
} {
  const ordered = chronological(rows);
  const byStep = indexReviewerHistory(ordered);
  const enabled = byStep.get(REVIEWER_ECONOMY_ENABLED)?.at(-1);
  if (!enabled && replay === undefined) return {};
  const current = ordered.findLast(row => SETTING_STEPS.has(String(row.step)));
  const history = calibrationHistory(byStep.get(REVIEW_CALIBRATION_RESULT_STEP) ?? [], baseline);
  const latest = history.at(-1);
  const opened = byStep.get(DIVERGENCE_OPENED)?.findLast(row => row.model === REVIEWER_ECONOMY_MODEL);
  const open = Object.values(loadReviewerHealthState(reviewerHealthStatePath(stateDir)).modelIncidents ?? {})
    .find(incident => incident.model === REVIEWER_ECONOMY_MODEL);
  const openAt = open === undefined ? -Infinity : Date.parse(open.openedAt);
  const incidentAt = Math.max(Number.isFinite(openAt) ? openAt : -Infinity, opened ? time(opened) : -Infinity);
  const active = current === enabled && current?.baseline_model === baseline ? current : undefined;
  if (active !== undefined) {
    const enabledAt = time(active);
    const failed = history.findLast(result => result.at > enabledAt && result.comparison?.passes === false);
    if (incidentAt > enabledAt || failed !== undefined) return { change: {
      step: REVIEWER_ECONOMY_DISABLED,
      model: REVIEWER_ECONOMY_MODEL, baseline_model: baseline,
      ...(incidentAt > enabledAt ? { reason: "evaluator-divergence", incident_id: open?.id ?? opened?.incident_id }
        : { reason: "calibration-outside-margin", calibration: failed?.comparison }),
      evidence_at: Math.max(incidentAt, failed?.at ?? -Infinity),
    } };
    return { active };
  }
  const comparison = replay ?? (enabled?.baseline_model === baseline ? enabled?.replay as ReplayComparison | undefined : undefined);
  const disabledAt = typeof current?.evidence_at === "number" ? current.evidence_at : current === undefined ? -Infinity : time(current);
  if (comparison?.passes !== true || latest?.comparison?.passes !== true ||
    latest.at <= disabledAt || latest.at <= incidentAt) return {};
  return { change: {
    step: REVIEWER_ECONOMY_ENABLED, model: REVIEWER_ECONOMY_MODEL, baseline_model: baseline,
    replay: comparison, calibration: latest.comparison,
  } };
}
