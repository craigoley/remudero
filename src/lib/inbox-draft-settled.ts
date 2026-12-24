/**
 * W1-T14980: an ask whose last draft failed is drafted again only when its draft input or the drafting lane changes
 * (draftsDueOnDaemon, one attempt per cause). Until then the fleet has no next step for it, so it is the operator's:
 * the ask moves to their decision with the reason, where Decline ends it and Ask for changes gives it a new input.
 * No retry count or cap is involved; the operator's answer is the next input.
 *
 * W1-T18636: a fleet finding stays the fleet's when its new draft answers a filing refusal, or holds no task. The operator
 * was never asked about it, and "nothing is left to file" is an answer, not a failure for them to settle.
 */
import { fleetExecutionEligible } from "./inbox-owner.js";
import { draftInputKey, type DraftAttemptCache, type InboxClassification, type Proposal } from "./inbox.js";

const DRAFT_PENDING = /^(?:not-drafted|draft-unclean):/;

/** The classification, marked for the operator's review when its draft is settled as failed for this exact input. */
export function withSettledDraftFailure(classification: InboxClassification, proposal: Proposal,
  attempts: DraftAttemptCache): InboxClassification {
  if (classification.state !== "not_ready" || classification.requiresReview) return classification;
  if (!classification.reasons.some(reason => DRAFT_PENDING.test(reason.detail))) return classification;
  const answered = proposal.filingRefusal !== undefined || classification.reasons.some(reason => reason.detail.includes("[draft-empty]"));
  if (answered && fleetExecutionEligible(proposal)) return classification;
  // An attempt key is `<draft input>::<lane>`; a failure on any lane for this exact input stands until a change.
  const attempt = attempts[proposal.id];
  if (attempt === undefined || !attempt.startsWith(`${draftInputKey(proposal)}::`)) return classification;
  return { ...classification, requiresReview: true, reasons: [...classification.reasons, { predicate: "drafted",
    detail: "draft-failed: the last draft of this ask failed and is not retried until the ask changes; decline it or ask for changes" }] };
}
