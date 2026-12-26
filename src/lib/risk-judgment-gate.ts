/**
 * W1-T19072 — may this exact head merge, as far as the risk judge is concerned?
 *
 * The sweep asked the judge before its own arm, but the arm that follows a review's pass did not. #24197 was stopped at
 * one head, took main in, passed its review at the new head and merged with nobody asking again. One rule for both.
 *
 * It covers the pull requests the risk judge judges: those a run handed off, and those with a risk row of their own.
 *
 * A go-ahead holds for a later head that only took main in. Main moves during most waits for a ruling, so asking again at
 * every refresh kept a passed pull request waiting: #24340 was let go three times on 2026-12-26 with one unchanged diff.
 */

export interface RiskGateHead {
  prNumber: number;
  prUrl: string;
  headSha: string;
}

export type RiskJudgmentAtHead =
  /** No run handed this pull request off and the judge never ruled on it. */
  | { state: "not-covered" }
  | { state: "proceed" }
  /** The judge stopped this head and filed its issue. */
  | { state: "stopped"; issueUrl?: string }
  /** No available ruling exists for this head. */
  | { state: "unjudged"; handoff: string };

type Row = Readonly<Record<string, unknown>>;

/** Why a head is due a judgment when no hand-off row says so: the judge ruled on an earlier head of the same pull request. */
export const JUDGED_AT_ANOTHER_HEAD = "judged_at_another_head";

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
 *  its own takes the pull request's newest one when that is a go-ahead for the same change; a stop is never taken over. */
export function riskJudgmentAtHead(lines: ReadonlyArray<Row>, head: RiskGateHead): RiskJudgmentAtHead {
  let handoff: string | undefined;
  let judgedElsewhere = false;
  let letGoAt: string | undefined;
  let ruling: RiskJudgmentAtHead | undefined;
  for (const line of lines) {
    if (line.step === "verdict" && line.verdict === "handed_off" && line.pr_url === head.prUrl) {
      handoff = typeof line.reason === "string" ? line.reason : "handed_off";
    }
    const decided = line.step === "risk_judge.decision" && line.availability !== "unavailable";
    if (line.pr_number !== head.prNumber || (!decided && line.step !== "risk_judge.escalated")) continue;
    if (line.head_sha !== head.headSha) {
      judgedElsewhere = true;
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
  return judgedElsewhere ? { state: "unjudged", handoff: JUDGED_AT_ANOTHER_HEAD } : { state: "not-covered" };
}

/** Why the merge of this head waits for the risk judge or for a person; `undefined` when it does not. `overridden` says
 *  that a person released this exact head by a capped override; their hand arm is read here from its own row. */
export function riskJudgmentHold(lines: ReadonlyArray<Row>, head: RiskGateHead, overridden: boolean): string | undefined {
  const judged = riskJudgmentAtHead(lines, head);
  if (judged.state === "not-covered" || judged.state === "proceed" || overridden) return undefined;
  if (lines.some((line) => line.step === "automerge.risk_override_observed" && line.pr_number === head.prNumber &&
      line.head_sha === head.headSha)) return undefined;
  const at = head.headSha.slice(0, 7);
  return judged.state === "stopped"
    ? `the risk judge stopped this head (${at}) and no person has released it${judged.issueUrl === undefined ? "" : ` — see ${judged.issueUrl}`}`
    : `the risk judge has not ruled on this head (${at}, ${judged.handoff}) — the sweep asks it, then merges or stops`;
}
