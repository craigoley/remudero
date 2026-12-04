import model from "./ci-risk-model.json" with { type: "json" };

/**
 * W1-T16022: the fixed first-CI risk model, fitted offline on public core CI history and never at run time.
 *
 * Data: 13,153 core pull requests whose CI workflow first ran 2026-09-04..2026-12-03; the label is the conclusion of
 * each pull request's first non-cancelled CI run, and its diff is the diff at that run's head. Each table row is
 * [first-run failures, pull requests] for a path's first two segments (a root file's name) or a head branch's first
 * word, kept when it holds at least five pull requests. The table is data in ci-risk-model.json: its keys are
 * historical paths, never a layout this code resolves. The coefficients were fitted on the newest 30% of the window
 * with tables built from the oldest 70%, so no table counts the pull request it scores. On a time split (train
 * before 2026-11-17, test the 2,189 pull requests after) the model's AUC was 0.703 (95% bootstrap 0.673-0.730).
 */
export interface CiRiskModel {
  version: string;
  prior: number;
  smoothing: number;
  intercept: number;
  /** log1p(added lines), log1p(deleted lines), log1p(files), max path rate, mean path rate, branch rate, test-file share. */
  coefficients: readonly number[];
  paths: Readonly<Record<string, readonly number[]>>;
  branches: Readonly<Record<string, readonly number[]>>;
}

export const CI_RISK_MODEL: CiRiskModel = model as CiRiskModel;
