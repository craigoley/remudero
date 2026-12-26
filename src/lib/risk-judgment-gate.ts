/**
 * W1-T19072 — may this exact head merge, as far as the risk judge is concerned?
 *
 * The sweep asked the judge before its own arm, but the arm that follows a review's pass did not. #24197 was stopped at
 * one head, took main in, passed its review at the new head and merged with nobody asking again. One rule for both.
 *
 * It covers the pull requests a run handed off and those with a risk row of their own, in every repository. In the
 * repository this code comes from, it also covers one that a person, a session or Dependabot opened (W1-T19157), unless
 * policy says that those rulings are only recorded. The fleet App's own plan and feedback pull requests stay outside.
 *
 * A go-ahead holds for a later head that only took main in. Main moves during most waits for a ruling, so asking again at
 * every refresh kept a passed pull request waiting: #24340 was let go three times on 2026-12-26 with one unchanged diff.
 */
import { statSync } from "node:fs";
import { prUrlKey } from "./ledger-carry.js";
import { codeRepository } from "./plan.js";
import { installPolicyPath } from "./policy.js";
import { readRiskPolicy, type OutsideRunMode } from "./risk-judge.js";

export interface RiskGateHead {
  prNumber: number;
  prUrl: string;
  headSha: string;
}

export type RiskJudgmentAtHead =
  /** No run handed this pull request off, the judge never ruled on it, and its repository is another one. */
  | { state: "not-covered" }
  | { state: "proceed" }
  /** The judge stopped this head and filed its issue. */
  | { state: "stopped"; issueUrl?: string }
  /** No available ruling exists for this head. */
  | { state: "unjudged"; handoff: string };

type Row = Readonly<Record<string, unknown>>;

/** Why a head is due a judgment when no hand-off row says so: the judge ruled on an earlier head of the same pull request. */
export const JUDGED_AT_ANOTHER_HEAD = "judged_at_another_head";

/** W1-T19157 — why a head is due a judgment when no run handed it off: a person, a session or Dependabot opened it. */
export const OPENED_OUTSIDE_A_RUN = "opened_outside_a_run";

/** The fleet App as REST names it. GitHub allows no brackets in a person's login, so no hand-made pull request carries it. */
const FLEET_APP_LOGIN = "remudero-fleet[bot]";

let policyRead: { stamp: string; mode: OutsideRunMode | undefined } | undefined;

/** The setting as the policy file states it now. The sweep asks once per open pull request, so an unchanged file is not
 *  parsed again. */
export function policyModeOf(path: string): OutsideRunMode | undefined {
  const { mtimeMs, size, ino } = statSync(path);
  const stamp = `${path}:${ino}:${size}:${mtimeMs}`;
  if (policyRead?.stamp !== stamp) policyRead = { stamp, mode: readRiskPolicy(path).pullRequestsOutsideRuns };
  return policyRead.mode;
}

/** W1-T19157 — what a ruling does to a pull request no run handed off, or undefined where the judge is not asked. It is asked
 *  in the repository this code comes from, about any author but the fleet App, as policy `risk.pullRequestsOutsideRuns` says.
 *  An author, an origin or a policy that is not known answers `block`: a merge that waits is safe, one that skips is not. */
export function outsideRunMode(
  prUrl: string,
  authorLogin: string | undefined,
  self: (owner: string) => { owner: string; repo: string } = codeRepository,
  policy: () => OutsideRunMode | undefined = () => policyModeOf(installPolicyPath()),
): OutsideRunMode | undefined {
  const target = prUrlKey(prUrl);
  if (target === undefined || authorLogin === FLEET_APP_LOGIN) return undefined;
  try {
    const own = self(target.split("/")[0]!);
    if (!target.toLowerCase().startsWith(`${own.owner}/${own.repo}#`.toLowerCase())) return undefined;
    return policy() ?? "block";
  } catch (error) {
    console.error(`### rmd: the risk judge's rule for ${prUrl} cannot be read (${String((error as Error)?.message ?? error)}) — its merge waits for a ruling`);
    return "block";
  }
}

/** W1-T19157 — in `record` mode a ruling is kept under a step of its own, which no merge gate reads. */
export const RISK_RECORDED_STEP = "risk_judge.recorded";

/** W1-T19157 — one row per stopped pull request that no run handed off and that has merged: did it merge as the judge
 *  stopped it (`unchanged`), or at another head (`changed`)? The share of unchanged merges is the judge's false-alarm rate. */
export const RISK_STOP_OUTCOME_STEP = "risk_judge.stop_outcome";

/** Is this row a stop, or a stop kept for the record, of a pull request no run handed off? */
export function isOutsideRunStop(row: Row): boolean {
  return (row.step === "risk_judge.decision" || row.step === RISK_RECORDED_STEP) && row.action === "escalate" &&
    row.availability !== "unavailable" && row.handoff === OPENED_OUTSIDE_A_RUN;
}

/** What the reviewer recorded a head to be: the pull request's own diff over main, and the task contract it was held to.
 *  `undefined` when either is unread, which never matches another head. */
function changeAt(lines: Iterable<Row>, prUrl: string, headSha: string): string | undefined {
  let change: string | undefined;
  for (const line of lines) {
    if (line.step !== "review.posted" || line.pr_url !== prUrl || line.head_sha !== headSha) continue;
    change = typeof line.own_diff_digest === "string" && typeof line.review_contract_digest === "string"
      ? `${line.own_diff_digest} ${line.review_contract_digest}`
      : undefined;
  }
  return change;
}

/** The judge's newest word on this head. A ruling whose judge was unavailable is no ruling, and a stop whose issue was
 *  never filed (the run ended between the two rows) is asked again, since nobody was told of it. A head with no word of
 *  its own takes the pull request's newest one when that is a go-ahead for the same change; a stop is never taken over.
 *  `outsideRuns` is {@link outsideRunMode}'s answer for this pull request, asked only where no other row decides. */
export function riskJudgmentAtHead(lines: ReadonlyArray<Row>, head: RiskGateHead,
  outsideRuns?: () => OutsideRunMode | undefined): RiskJudgmentAtHead {
  let handoff: string | undefined;
  let judgedElsewhere: string | undefined;
  let letGoAt: string | undefined;
  let ruling: RiskJudgmentAtHead | undefined;
  for (const line of lines) {
    if (line.step === "verdict" && line.verdict === "handed_off" && line.pr_url === head.prUrl) {
      handoff = typeof line.reason === "string" ? line.reason : "handed_off";
    }
    const decided = line.step === "risk_judge.decision" && line.availability !== "unavailable";
    if (line.pr_number !== head.prNumber || (!decided && line.step !== "risk_judge.escalated")) continue;
    if (line.head_sha !== head.headSha) {
      // A ruling on an older head of a PR no run handed off covers the next head only as far as policy still says so.
      if (line.handoff !== OPENED_OUTSIDE_A_RUN) judgedElsewhere = JUDGED_AT_ANOTHER_HEAD;
      letGoAt = decided && line.action === "proceed" && typeof line.head_sha === "string" ? line.head_sha : undefined;
    } else if (!decided) {
      ruling = { state: "stopped", ...(typeof line.issue_url === "string" ? { issueUrl: line.issue_url } : {}) };
    } else {
      ruling = line.action === "proceed" ? { state: "proceed" } : { state: "unjudged", handoff: "stop_not_filed" };
    }
  }
  if (ruling !== undefined) return ruling;
  const change = letGoAt === undefined ? undefined : changeAt(lines, head.prUrl, head.headSha);
  if (letGoAt !== undefined && change !== undefined && change === changeAt(lines, head.prUrl, letGoAt)) return { state: "proceed" };
  if (handoff !== undefined) return { state: "unjudged", handoff };
  if (judgedElsewhere !== undefined) return { state: "unjudged", handoff: judgedElsewhere };
  return outsideRuns?.() === "block" ? { state: "unjudged", handoff: OPENED_OUTSIDE_A_RUN } : { state: "not-covered" };
}

/** Why the merge of this head waits for the risk judge or for a person; `undefined` when it does not. `overridden` says
 *  that a person released this exact head by a capped override; their hand arm is read here from its own row. */
export function riskJudgmentHold(lines: ReadonlyArray<Row>, head: RiskGateHead, overridden: boolean,
  outsideRuns?: () => OutsideRunMode | undefined): string | undefined {
  const judged = riskJudgmentAtHead(lines, head, outsideRuns);
  if (judged.state === "not-covered" || judged.state === "proceed" || overridden) return undefined;
  if (lines.some((line) => line.step === "automerge.risk_override_observed" && line.pr_number === head.prNumber &&
      line.head_sha === head.headSha)) return undefined;
  const at = head.headSha.slice(0, 7);
  return judged.state === "stopped"
    ? `the risk judge stopped this head (${at}) and no person has released it${judged.issueUrl === undefined ? "" : ` — see ${judged.issueUrl}`}`
    : `the risk judge has not ruled on this head (${at}, ${judged.handoff}) — the sweep asks it, then merges or stops`;
}
