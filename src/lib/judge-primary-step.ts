/**
 * lib/judge-primary-step.ts — W1-T15908: the ledger step of a judge's primary answer written with no shadow row beside
 * it (the role had no shadow arm, or its arm asked no model). A leaf module, so its writer (judge-shadow.ts) and its
 * readers (judge-calibration.ts, field-trials-judges.ts) share one name without importing each other.
 */
export const JUDGE_PRIMARY_ANSWERED_STEP = "judge_primary.answered";
