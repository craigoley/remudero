import { CI_RISK_MODEL } from "./ci-risk-model.js";
import { localPrDiffAsync } from "./pr-diff.js";
import { changedFileLines } from "./review-triage.js";

/**
 * W1-T16022: an advisory estimate that a pull request's first CI run fails, from its diff, its head branch and the
 * fixed public history table in {@link CI_RISK_MODEL}. Shadow only: no gate, route, review step or judge reads the
 * score. The `ci_risk.scored` row is the record a later readout compares with each head's CI conclusion.
 */
export const CI_RISK_SCORED_STEP = "ci_risk.scored";

export interface CiRiskFeatures {
  addedLines: number;
  deletedLines: number;
  files: number;
  maxPathRate: number;
  meanPathRate: number;
  branchRate: number;
  testShare: number;
}

export interface CiRiskScore {
  model: string;
  score: number;
  features: CiRiskFeatures;
  /** The path keys and branch word the history table did not hold, which fell back to the prior. */
  unknownPaths: string[];
  unknownBranch: boolean;
  /** The head branch's history key, or null when no branch was supplied (also read as the prior). */
  branchKey: string | null;
}

/** A path's history key: its first two segments, or the file name for a root file. */
export function ciRiskPathKey(path: string): string {
  return path.split("/").slice(0, 2).join("/");
}

/** A head branch's history key: its first word before a `-` or `/`. */
export function ciRiskBranchKey(headRefName: string): string {
  return headRefName.split(/[-/]/)[0] ?? "";
}

type Counts = readonly number[];
function rate(counts: Counts | undefined): number {
  if (counts === undefined) return CI_RISK_MODEL.prior;
  return (counts[0]! + CI_RISK_MODEL.prior * CI_RISK_MODEL.smoothing) / (counts[1]! + CI_RISK_MODEL.smoothing);
}

/** Scores one diff and head branch; an absent or unknown branch and an unknown path read the prior. */
export function scoreCiRisk(diff: string, headRefName: string | undefined): CiRiskScore {
  const changed = changedFileLines(diff);
  const paths = CI_RISK_MODEL.paths;
  const branches = CI_RISK_MODEL.branches;
  const keys = [...new Set(changed.map((file) => ciRiskPathKey(file.path)))];
  const pathRates = keys.length === 0 ? [CI_RISK_MODEL.prior] : keys.map((key) => rate(paths[key]));
  const branchKey = headRefName === undefined ? undefined : ciRiskBranchKey(headRefName);
  const branchCounts = branchKey === undefined ? undefined : branches[branchKey];
  const features: CiRiskFeatures = {
    addedLines: changed.reduce((sum, file) => sum + file.added, 0),
    deletedLines: changed.reduce((sum, file) => sum + file.deleted, 0),
    files: changed.length,
    maxPathRate: Math.max(...pathRates),
    meanPathRate: pathRates.reduce((sum, value) => sum + value, 0) / pathRates.length,
    branchRate: rate(branchCounts),
    testShare: changed.filter((file) => file.path.includes("test")).length / Math.max(1, changed.length),
  };
  const inputs = [Math.log1p(features.addedLines), Math.log1p(features.deletedLines), Math.log1p(features.files),
    features.maxPathRate, features.meanPathRate, features.branchRate, features.testShare];
  const logit = inputs.reduce((sum, value, i) => sum + value * CI_RISK_MODEL.coefficients[i]!, CI_RISK_MODEL.intercept);
  return {
    model: CI_RISK_MODEL.version,
    score: 1 / (1 + Math.exp(-logit)),
    features,
    unknownPaths: keys.filter((key) => paths[key] === undefined),
    unknownBranch: branchCounts === undefined,
    branchKey: branchKey ?? null,
  };
}

/** The `ci_risk.scored` row fields for one reviewed head, scored from a diff bound to that head. */
export function ciRiskScoredRow(input: { prUrl: string; headSha: string; diff: string; headRefName?: string }): Record<string, unknown> {
  const scored = scoreCiRisk(input.diff, input.headRefName);
  return {
    outcome: "scored", pr_url: input.prUrl, head_sha: input.headSha, model: scored.model, score: scored.score,
    features: scored.features, unknown_paths: scored.unknownPaths, unknown_branch: scored.unknownBranch,
    branch_key: scored.branchKey,
  };
}

/** Reads the diff of exactly `headSha` (`origin/main...<headSha>` in the review's checkout), never the pull
 *  request's current diff, which a push during the review can move past the head being recorded. */
export type CiRiskDiffReader = (checkoutDir: string, headSha: string) => Promise<string>;
export const readCiRiskDiff: CiRiskDiffReader = (checkoutDir, headSha) => localPrDiffAsync(checkoutDir, headSha);

/** The row for one reviewed head. A head whose own diff cannot be read is recorded as `diff_unreadable` with the
 *  reason, never scored from another diff; this never rejects, so the review never waits on or fails for it. */
export async function ciRiskRowForHead(input: { prUrl: string; headSha: string; headRefName?: string; checkoutDir?: string },
  readDiff: CiRiskDiffReader = readCiRiskDiff): Promise<Record<string, unknown>> {
  const unreadable = (reason: string) => ({ outcome: "diff_unreadable", pr_url: input.prUrl, head_sha: input.headSha,
    model: CI_RISK_MODEL.version, reason });
  if (input.checkoutDir === undefined) return unreadable("no checkout of the reviewed head");
  try {
    const diff = await readDiff(input.checkoutDir, input.headSha);
    return ciRiskScoredRow({ prUrl: input.prUrl, headSha: input.headSha, diff, headRefName: input.headRefName });
  } catch (error) {
    // Not an erasure: the head is recorded as diff_unreadable with this reason, and no score is invented for it.
    const reason = String((error as Error)?.message ?? error).slice(0, 300);
    return unreadable(reason);
  }
}
