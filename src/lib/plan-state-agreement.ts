import type { MergedResolver, Plan } from "./plan.js";

type Bucket = "agree" | "open_but_credited" | "closed_but_uncredited" | "unobservable";

export interface PlanStateAgreement {
  counts: Record<Bucket, number>;
  samples: Record<Bucket, string[]>;
}

/** Compare the filed status with observed merge credit for each task in plan order. */
export function planStateAgreement(
  plan: Pick<Plan, "tasks">,
  isMerged: MergedResolver,
  depsUnobservable: (taskId: string) => string | undefined,
): PlanStateAgreement {
  const counts = { agree: 0, open_but_credited: 0, closed_but_uncredited: 0, unobservable: 0 };
  const samples: PlanStateAgreement["samples"] = {
    agree: [], open_but_credited: [], closed_but_uncredited: [], unobservable: [],
  };
  for (const task of plan.tasks) {
    const credited = isMerged(task);
    const closed = task.status === "merged" || task.status === "done";
    let bucket: Bucket = "agree";
    if (depsUnobservable(task.id) !== undefined) bucket = "unobservable";
    else if (credited && !closed) bucket = "open_but_credited";
    else if (closed && !credited) bucket = "closed_but_uncredited";
    counts[bucket]++;
    if (samples[bucket].length < 20) samples[bucket].push(task.id);
  }
  return { counts, samples };
}
