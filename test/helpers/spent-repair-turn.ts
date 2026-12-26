import { REPEAT_REVIEW_HELD_STEP } from "#src/lib/repeat-review-hold.js";

/** W1-T18830: a failed commit goes to the repair lane before its repeat review. A test about the repeat itself appends this row
 *  after the failure: the repair had its turn and none is running. */
export function spentRepairTurn(delivered: { run_id: string; task_id: string; head_sha: string; ts?: string }, prNumber: number) {
  return { ...(delivered.ts === undefined ? {} : { ts: delivered.ts }), run_id: "sweep-before", task_id: delivered.task_id,
    step: REPEAT_REVIEW_HELD_STEP, pr_number: prNumber, head_sha: delivered.head_sha, delivered_run_id: delivered.run_id, cause: "repair-turn" };
}
