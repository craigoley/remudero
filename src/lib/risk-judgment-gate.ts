/**
 * W1-T19072 — may this exact head merge, as far as the risk judge is concerned?
 *
 * The sweep asked the judge before its own arm, but the arm that follows a review's pass did not. #24197 was stopped at
 * one head, took main in, passed its review at the new head and merged with nobody asking again. One rule for both.
 *
 * It covers the pull requests a run handed off and those with a risk row of their own, in every repository. In the
 * repository this code comes from, it also covers one that a person, a session or Dependabot opened (W1-T19157), but only
 * while policy says `block`. By default those rulings are recorded and hold nothing. The fleet App's own plan and feedback
 * pull requests stay outside.
 *
 * A pull request the fleet App opened from a filed task's run branch is a run's work whatever rows it left (W1-T19747). With no
 * row of the judge at all, its head waits like a handed-off one: the sweep asks the judge, then merges or stops it.
 *
 * A go-ahead holds for a later head that only took main in. Main moves during most waits for a ruling, so asking again at
 * every refresh kept a passed pull request waiting: #24340 was let go three times on 2026-12-26 with one unchanged diff.
 */
import { statSync } from "node:fs";
import { OPENED_OUTSIDE_A_RUN, prUrlKey } from "./ledger-carry.js";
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

/** Why a run's head is due a judgment when neither the run nor the judge left a row about it. */
export const RUN_LEFT_NO_RULING = "run_left_no_ruling";

/** What asks for a ruling on a pull request that no row decides: policy's word on one opened outside a run, or `run` for a
 *  run's own work. */
export type RulingRule = OutsideRunMode | "run";

/** The fleet App as REST names it. GitHub allows no brackets in a person's login, so no hand-made pull request carries it. */
const FLEET_APP_LOGIN = "remudero-fleet[bot]";

/** The branch of a run that builds a filed task. A retro report's (`run-RETRO-…`) and a main repair's (`run-main-repair-…`)
 *  name no task: the first changes the fleet's own plan, and the repair of a red main waits for no ruling. */
const FILED_TASK_RUN_BRANCH = /^run-(?:W\d+|[A-Z][A-Z0-9_]*)-T\d+-\d+$/;

let policyRead: { stamp: string; mode: OutsideRunMode | undefined } | undefined;

/** The setting as the policy file states it now. The sweep asks once per open pull request, so an unchanged file is not
 *  parsed again. */
export function policyModeOf(path: string): OutsideRunMode | undefined {
  const { mtimeMs, size, ino } = statSync(path);
  const stamp = `${path}:${ino}:${size}:${mtimeMs}`;
  if (policyRead?.stamp !== stamp) policyRead = { stamp, mode: readRiskPolicy(path).pullRequestsOutsideRuns };
  return policyRead.mode;
}

const ownRepositories = new Map<string, { owner: string; repo: string }>();

/** {@link codeRepository}, read once: it starts git, the sweep asks per pull request, and a running checkout's origin does not move. */
function ownRepository(owner: string): { owner: string; repo: string } {
  const known = ownRepositories.get(owner) ?? codeRepository(owner);
  ownRepositories.set(owner, known);
  return known;
}

/** W1-T19157 — what a ruling does to a pull request no run handed off, or undefined where the judge is not asked. It is asked
 *  in the repository this code comes from, about any author but the fleet App, as policy `risk.pullRequestsOutsideRuns` says.
 *  An origin or a policy that can't be read answers undefined: only a policy that says `block` makes such a merge wait. */
export function outsideRunMode(
  prUrl: string,
  authorLogin: string | undefined,
  self: (owner: string) => { owner: string; repo: string } = ownRepository,
  policy: () => OutsideRunMode | undefined = () => policyModeOf(installPolicyPath()),
): OutsideRunMode | undefined {
  const target = prUrlKey(prUrl);
  if (target === undefined || authorLogin === FLEET_APP_LOGIN) return undefined;
  try {
    const own = self(target.split("/")[0]!);
    if (!target.toLowerCase().startsWith(`${own.owner}/${own.repo}#`.toLowerCase())) return undefined;
    return policy() ?? "record";
  } catch (error) {
    console.error(`### rmd: the risk judge's rule for ${prUrl} cannot be read (${String((error as Error)?.message ?? error)}) — nobody asks the judge about it, and its merge does not wait`);
    return undefined;
  }
}

/** W1-T19747 — {@link outsideRunMode}, or `run` for what the fleet App opened from a filed task's run branch, in every
 *  repository. The branch and the author come from GitHub, so a run that ended before it wrote a row is still known. */
export function rulingRule(pr: { prUrl: string; authorLogin?: string; headRefName?: string }, modeOf: typeof outsideRunMode = outsideRunMode): RulingRule | undefined {
  const runs = pr.authorLogin === FLEET_APP_LOGIN && FILED_TASK_RUN_BRANCH.test(pr.headRefName ?? "");
  return runs ? "run" : modeOf(pr.prUrl, pr.authorLogin);
}

/** What the reviewer recorded a head to be: the pull request's own diff over main, and the task contract it was held to.
 *  `undefined` when either is unread, which never matches another head. */
export function reviewedChangeAt(lines: Iterable<Row>, prUrl: string, headSha: string): string | undefined {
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
 *  `outsideRuns` is {@link rulingRule}'s answer for this pull request, asked only where no row of a run decides. A run whose
 *  judge was asked and could not answer keeps policy's `judgeUnavailableAction`; only a run with no row at all waits here. */
export function riskJudgmentAtHead(lines: ReadonlyArray<Row>, head: RiskGateHead,
  outsideRuns?: () => RulingRule | undefined): RiskJudgmentAtHead {
  let handoff: string | undefined;
  let judgedElsewhere: string | undefined;
  let letGo: Row | undefined;
  let ruling: RiskJudgmentAtHead | undefined;
  let mode: RulingRule | undefined;
  let askedInVain = false;
  for (const line of lines) {
    if (line.step === "verdict" && line.verdict === "handed_off" && line.pr_url === head.prUrl) {
      handoff = typeof line.reason === "string" ? line.reason : "handed_off";
    }
    if (line.step === "risk_judge.decision" && line.availability === "unavailable" && line.pr_number === head.prNumber &&
      line.head_sha === head.headSha) askedInVain = true;
    const decided = line.step === "risk_judge.decision" && line.availability !== "unavailable";
    if (line.pr_number !== head.prNumber || (!decided && line.step !== "risk_judge.escalated")) continue;
    // A ruling on a PR no run handed off counts only while policy says `block`, so a change to `record` frees every one of them.
    if (line.handoff === OPENED_OUTSIDE_A_RUN && (mode ??= outsideRuns?.()) !== "block") continue;
    if (line.head_sha !== head.headSha) {
      judgedElsewhere = line.handoff === OPENED_OUTSIDE_A_RUN ? OPENED_OUTSIDE_A_RUN : JUDGED_AT_ANOTHER_HEAD;
      letGo = decided && line.action === "proceed" && typeof line.head_sha === "string" ? line : undefined;
    } else if (!decided) {
      ruling = { state: "stopped", ...(typeof line.issue_url === "string" ? { issueUrl: line.issue_url } : {}) };
    } else {
      ruling = line.action === "proceed" ? { state: "proceed" } : { state: "unjudged", handoff: "stop_not_filed" };
    }
  }
  if (ruling !== undefined) return ruling;
  const change = letGo === undefined ? undefined : reviewedChangeAt(lines, head.prUrl, head.headSha);
  // The go-ahead names its own change: rotation drops the judged head's review once a newer head passes.
  if (letGo !== undefined && change !== undefined &&
    change === (letGo.reviewed_change ?? reviewedChangeAt(lines, head.prUrl, String(letGo.head_sha)))) return { state: "proceed" };
  if (handoff !== undefined) return { state: "unjudged", handoff };
  if (judgedElsewhere !== undefined) return { state: "unjudged", handoff: judgedElsewhere };
  mode ??= outsideRuns?.();
  if (mode === "run" && !askedInVain) return { state: "unjudged", handoff: RUN_LEFT_NO_RULING };
  return mode === "block" ? { state: "unjudged", handoff: OPENED_OUTSIDE_A_RUN } : { state: "not-covered" };
}

/** Why the merge of this head waits for the risk judge or for a person; `undefined` when it does not. `overridden` says
 *  that a person released this exact head by a capped override; their hand arm is read here from its own row. */
export function riskJudgmentHold(lines: ReadonlyArray<Row>, head: RiskGateHead, overridden: boolean,
  outsideRuns?: () => RulingRule | undefined): string | undefined {
  const judged = riskJudgmentAtHead(lines, head, outsideRuns);
  if (judged.state === "not-covered" || judged.state === "proceed" || overridden) return undefined;
  if (lines.some((line) => line.step === "automerge.risk_override_observed" && line.pr_number === head.prNumber &&
      line.head_sha === head.headSha)) return undefined;
  const at = head.headSha.slice(0, 7);
  return judged.state === "stopped"
    ? `the risk judge stopped this head (${at}) and no person has released it${judged.issueUrl === undefined ? "" : ` — see ${judged.issueUrl}`}`
    : `the risk judge has not ruled on this head (${at}, ${judged.handoff}) — the sweep asks it, then merges or stops`;
}
