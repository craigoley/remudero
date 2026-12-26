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

export const MEMORY_DECISIONS: readonly MemoryDecision[] = [
  { task: "W1-T18963", kind: "daemon", part: "plan-copies", outcome: "accepted", bytes: 350 * 1024 * 1024,
    reason: "Since W1-T18932 each loaded plan counts whole, though plans share most of their tasks: 348 MiB counted on 2026-12-25 where the heap samples held about 100." },
];

/** Whether the loop files tasks. Off, it only records what it would file. The file `EFFICIENCY_OFF` in the state directory stops it without a deploy. */
export const MEMORY_FILES_TASKS: boolean = true;
