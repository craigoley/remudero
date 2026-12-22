export const MODEL_TRIAL_REVIEW_STEP = "model_trial.review" as const;
// The cadence's ledger key. Loading its writer here would import the worker that consumes model-trial.ts.
const VERDICT_OUTCOME_STEP = "verdict_calibration.outcome";
export const MODEL_TRIAL_REVIEW_STEPS = [MODEL_TRIAL_REVIEW_STEP, "review.posted", VERDICT_OUTCOME_STEP] as const;

type Row = Record<string, unknown>;
type Arm = "baseline" | "candidate";
type Review = { verdict: "PASS" | "FAIL"; criteria: Array<{ claim: string; met: boolean }> };

export interface ModelTrialReviewComparison {
  confirmedDefects: number;
  cleanMerges: number;
  arms: Record<Arm, { detected: number; falseFails: number }>;
  noWorse: boolean | null;
}

function reviewOf(value: unknown, expectedModel?: string): Review | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { verdict, criteria, model } = value as Row;
  if (expectedModel !== undefined && model !== expectedModel) return undefined;
  if ((verdict !== "PASS" && verdict !== "FAIL") || !Array.isArray(criteria)) return undefined;
  if (!criteria.every((c) => c !== null && typeof c === "object" && typeof c.claim === "string" && typeof c.met === "boolean")) return undefined;
  return { verdict, criteria };
}

/** Score complete pairs against independent history. A failed live head needs a later live review of the same PR
 * meeting a claim it failed. That claim, even if both shadows missed it, is the defect. A clean merge is a control. */
export function compareModelTrialReviews(
  rows: readonly Row[], trial: { id: string; arms: Record<Arm, { modelId: string }> },
): ModelTrialReviewComparison {
  const clean = new Set<string>();
  const posted = new Map<string, Row[]>();
  for (const row of rows) {
    if (row.step === VERDICT_OUTCOME_STEP && row.outcome === "clean" && typeof row.head_sha === "string") clean.add(row.head_sha);
    if (row.step !== "review.posted" || (row.state !== "success" && row.state !== "failure") || typeof row.pr_url !== "string") continue;
    const history = posted.get(row.pr_url) ?? [];
    history.push(row);
    posted.set(row.pr_url, history);
  }
  const baseline = { detected: 0, falseFails: 0 };
  const candidate = { detected: 0, falseFails: 0 };
  let confirmedDefects = 0;
  let cleanMerges = 0;
  const counted = new Set<string>();
  for (const row of rows) {
    if (row.step !== MODEL_TRIAL_REVIEW_STEP || row.outcome !== "paired" || row.trial_id !== trial.id ||
        typeof row.pr_url !== "string" || typeof row.head_sha !== "string" || typeof row.live_reviewed_at !== "string") continue;
    const key = `${row.pr_url}\0${row.head_sha}`;
    if (counted.has(key)) continue;
    const live = reviewOf(row.live);
    const before = reviewOf(row.baseline, trial.arms.baseline.modelId);
    const after = reviewOf(row.candidate, trial.arms.candidate.modelId);
    if (!live || !before || !after) continue;
    counted.add(key);
    if (live.verdict === "PASS" && clean.has(row.head_sha)) {
      cleanMerges++;
      baseline.falseFails += Number(before.verdict === "FAIL");
      candidate.falseFails += Number(after.verdict === "FAIL");
    }
    if (live.verdict !== "FAIL") continue;
    const metLater = new Set<string>();
    for (const later of posted.get(row.pr_url) ?? []) {
      if (later.head_sha === row.head_sha || typeof later.head_sha !== "string" || typeof later.ts !== "string" || later.ts <= row.live_reviewed_at) continue;
      const verdict = (later.decision_verdict as Row | undefined)?.criteria;
      if (Array.isArray(verdict)) {
        for (const criterion of verdict) {
          if (criterion?.met === true && typeof criterion.claim === "string") metLater.add(criterion.claim);
        }
      }
    }
    const fixed = new Set(live.criteria.filter((criterion) => !criterion.met && metLater.has(criterion.claim)).map((criterion) => criterion.claim));
    // A FAIL on an unrelated criterion cannot detect a confirmed defect.
    const detections = (review: Review): number =>
      new Set(review.criteria.filter((criterion) => !criterion.met && fixed.has(criterion.claim)).map((criterion) => criterion.claim)).size;
    confirmedDefects += fixed.size;
    baseline.detected += detections(before);
    candidate.detected += detections(after);
  }
  return {
    confirmedDefects, cleanMerges, arms: { baseline, candidate },
    noWorse: confirmedDefects === 0 || cleanMerges === 0 ? null
      : candidate.detected >= baseline.detected && candidate.falseFails <= baseline.falseFails,
  };
}
