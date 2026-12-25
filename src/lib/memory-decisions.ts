/**
 * lib/memory-decisions.ts — W1-T18929: what a task decided about a part of a process's memory that memory-waste.ts named.
 *
 * Each task the memory loop files adds one row here, in the pull request that settles it. `cut` says the part was made
 * smaller, and the loop then measures the saving. `accepted` says the part is worth its size and why: only this row stops
 * the loop from naming it again, up to `bytes` in one process (plus the loop's own margin).
 */
export interface MemoryDecision {
  task: string;
  /** `daemon`, `build`, or the kind of detached work, as `memory_waste.day` names it. */
  kind: string;
  /** The part, as the finding named it. */
  part: string;
  outcome: "cut" | "accepted";
  bytes: number;
  reason: string;
}

export const MEMORY_DECISIONS: readonly MemoryDecision[] = [];

/** Whether the loop files tasks. It starts by recording only: a wrong task on its first day would cost it its readers. Turn it on
 *  once its `memory_waste.found` rows name parts that a person agrees are waste. */
export const MEMORY_FILES_TASKS: boolean = false;
