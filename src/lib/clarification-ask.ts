/**
 * W1-T15394 — an operator clarification ask names where the work stands. Before this, every ask
 * offered the same two options with `re-dispatch-with-constraint` as the default, and the operator
 * had to read the PR to learn how far the fix rounds had got and what the checks and review said.
 *
 * Everything here is read from the sweep's own view of the PR and its ledgered strike history; it
 * renders text and picks the recommended option, and decides nothing else.
 */

import { sanitizeReplayText } from "./console-feedback.js";

/** What this module reads of one fix-rung strike (sweep.ts `StrikeAttempt`). */
export interface AskStrike {
  unmetCount: number;
  unmetClaims?: readonly string[];
  ciGreen: boolean;
  reviewState?: "success" | "failure";
}

/** What this module reads of the PR (sweep.ts `OpenPrView`). */
export interface AskPrState {
  headSha: string;
  checksState: "green" | "red" | "pending" | "none";
  reviewState: "success" | "failure" | "pending" | "none";
  unmetCriteria: ReadonlyArray<{ claim: string }>;
  /** The failing review's own one-line reason, when its row carries one. */
  reviewSummary?: string;
  redRequiredChecks?: readonly string[];
  pendingRequiredChecks?: readonly string[];
}

/** W1-T15760: a parked-PR remedy already taken on this pull request, and how many times (parked-pr-remedy.ts askPerson). */
export interface AskRemedy {
  remedy: string;
  count: number;
}

export type AskOption = "re-dispatch-with-constraint" | "revise-spec";

export interface ClarificationAsk {
  /** How far the fix rounds got. */
  progress: string;
  /** What the checks and the review say at the current head. */
  verification: string;
  /** The option the fleet recommends, and why. */
  recommended: { label: AskOption; why: string };
}

const short = (sha: string) => sha.slice(0, 9);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const names = (list: readonly string[] | undefined) => (list && list.length > 0 ? ` (${list.join(", ")})` : "");

function sameClaims(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a || !b || a.length === 0 || a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((claim, i) => claim === right[i]);
}

const remediesText = (remedies: readonly AskRemedy[]) => remedies.map((r) => `${r.count} x ${r.remedy}`).join(", ");
const remediesTaken = (remedies: readonly AskRemedy[]) => remedies.reduce((n, r) => n + r.count, 0);

export function renderAskProgress(strikes: readonly AskStrike[], remedies: readonly AskRemedy[] = []): string {
  const taken = remediesTaken(remedies) > 0 ? `parked-PR remedies already taken: ${remediesText(remedies)}` : undefined;
  if (strikes.length === 0) {
    return taken === undefined ? "Progress so far: no fix round has run for this question."
      : `Progress so far: no fix-rung round has run; ${taken}.`;
  }
  const trail = strikes.map((s) => String(s.unmetCount)).join(" → ");
  return `Progress so far: ${plural(strikes.length, "fix round", "fix rounds")}; unmet criteria going into each: ${trail}` +
    `${taken === undefined ? "" : `; ${taken}`}.`;
}

/** The longest quote of a review's reason. A review's status line has 140 characters, so this cuts only a longer row. */
export const REVIEW_REASON_MAX = 300;

/**
 * W1-T18695 — a review that failed before it judged a criterion has its reason only in its summary, and the ask then said
 * no more than "0 criteria unmet". The reason can repeat text from a pull request by someone outside, so it is one quoted
 * code span on one line, cut to length: no marker, link, mention or field that a reader of issue bodies would act on.
 */
export function quoteReviewReason(summary: string | undefined): string | undefined {
  const text = sanitizeReplayText((summary ?? "").replace(/^(?:remudero-review:\s*)?FAIL\s*—\s*/, ""), Number.MAX_SAFE_INTEGER)
    .replace(/`/g, "'").replace(/</g, "‹").replace(/>/g, "›").replace(/\b[a-z][a-z0-9+.-]*:\/\//gi, "");
  if (text === "") return undefined;
  return `\`${text.length > REVIEW_REASON_MAX ? `${text.slice(0, REVIEW_REASON_MAX - 1)}…` : text}\``;
}

export function renderAskVerification(pr: AskPrState): string {
  const checks =
    pr.checksState === "green" ? "required checks are green"
      : pr.checksState === "red" ? `required checks are red${names(pr.redRequiredChecks)}`
        : pr.checksState === "pending" ? `required checks are still running${names(pr.pendingRequiredChecks)}`
          : "no required check has reported";
  const review =
    pr.reviewState === "success" ? "the review passed"
      : pr.reviewState === "failure" ? `the review failed with ${plural(pr.unmetCriteria.length, "criterion", "criteria")} unmet`
        : pr.reviewState === "pending" ? "the review is still running"
          : "no review has run";
  const reason = pr.reviewState === "failure" && pr.unmetCriteria.length === 0 ? quoteReviewReason(pr.reviewSummary) : undefined;
  return `Verification at head ${short(pr.headSha)}: ${checks}, and ${review}.` +
    `${reason === undefined ? "" : ` The review gave this reason: ${reason}`}`;
}

/**
 * `revise-spec` only when the last two fix rounds were both judged (checks green, review failed) and
 * left the same criteria unmet: another round on the same spec has stopped moving. Otherwise a
 * constrained fix round is the cheaper next step.
 */
export function recommendAskOption(strikes: readonly AskStrike[], remedies: readonly AskRemedy[] = []): ClarificationAsk["recommended"] {
  const last = strikes.at(-1);
  const before = strikes.at(-2);
  if (before && last && [before, last].every((s) => s.ciGreen && s.reviewState === "failure") &&
      sameClaims(before.unmetClaims, last.unmetClaims)) {
    return {
      label: "revise-spec",
      why: `the last two fix rounds left the same ${plural(last.unmetClaims!.length, "criterion", "criteria")} unmet, so another round on this spec has stopped moving`,
    };
  }
  if (!last) {
    return remediesTaken(remedies) > 0
      ? { label: "re-dispatch-with-constraint", why: `${remediesText(remedies)} already ran without an answer from you, so the next round needs your answer as its constraint` }
      : { label: "re-dispatch-with-constraint", why: "no fix round has run yet, so a constrained round is the cheaper first step" };
  }
  if (before && last.unmetCount < before.unmetCount) {
    return { label: "re-dispatch-with-constraint", why: `the fix rounds are still moving (unmet criteria ${before.unmetCount} → ${last.unmetCount})` };
  }
  return { label: "re-dispatch-with-constraint", why: "the fix rounds have not repeated the same failure, so a constrained round can still move it" };
}

export function clarificationAsk(pr: AskPrState, strikes: readonly AskStrike[], remedies: readonly AskRemedy[] = []): ClarificationAsk {
  return { progress: renderAskProgress(strikes, remedies), verification: renderAskVerification(pr), recommended: recommendAskOption(strikes, remedies) };
}

/** The ask's three lines, as the issue detail shows them. */
export function renderClarificationAsk(ask: ClarificationAsk): string {
  return `${ask.progress}\n${ask.verification}\nRecommended: ${ask.recommended.label}, because ${ask.recommended.why}.`;
}
