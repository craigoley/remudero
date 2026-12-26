import { createHash } from "node:crypto";

/** The row a refused PR open writes for the finished branch it left on origin, with the contract it was refused under. */
export const REFUSED_HEAD_KEPT_STEP = "implement.refused_head_kept";

export interface RefusedBuildContract {
  title: string;
  /** A criterion credited to an earlier PR carries `satisfied_by` and may carry no proof at all. */
  acceptance?: readonly { claim: string; proof?: string; kind?: string; satisfied_by?: string }[];
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** What the build had to deliver, and separately how it is proven: only a change to the second leaves the build valid.
 *  A criterion's `kind` is part of the second, as `guard` drops the merge-base half of its proof, and so is `satisfied_by`. */
function contractDigests(task: RefusedBuildContract): { claims_digest: string; proofs_digest: string } {
  const criteria = task.acceptance ?? [];
  return {
    claims_digest: digest([task.title, criteria.map((criterion) => criterion.claim.trim())]),
    proofs_digest: digest(criteria.map((criterion) => [(criterion.proof ?? "").trim(), criterion.kind ?? "", (criterion.satisfied_by ?? "").trim()])),
  };
}

export function refusedHeadKeptRow(taskId: string, task: RefusedBuildContract, branch: string, headSha: string): Record<string, unknown> {
  return { task_id: taskId, source_branch: branch, head_sha: headSha, ...contractDigests(task) };
}

/** A finished build to re-check and open: the shape of the daemon's own worker checkpoint, already past its worker. */
export interface RefusedBuildCheckpoint {
  branch: string;
  headSha: string;
  resumePhase: "preopen";
}

/**
 * The finished build of `taskId` whose PR open was refused and whose record has since had its proofs corrected.
 * Undefined while the proofs are unchanged (the open would be refused the same way), once the claims change (the
 * build answers a different contract), and after a later run opened a PR or the head was dropped.
 */
export function refusedBuildToReopen(
  rawLines: readonly string[],
  taskId: string,
  task: RefusedBuildContract,
): RefusedBuildCheckpoint | undefined {
  const needle = JSON.stringify(taskId);
  const rows: Record<string, unknown>[] = [];
  for (const raw of rawLines) {
    if (!raw.includes(needle)) continue;
    try { rows.push(JSON.parse(raw)); } catch (error) { /* a torn row names no refused build */ }
  }
  return refusedBuildInRows(rows, taskId, task);
}

/** {@link refusedBuildToReopen} over rows that are already parsed. */
export function refusedBuildInRows(
  rows: Iterable<Record<string, unknown>>,
  taskId: string,
  task: RefusedBuildContract,
): RefusedBuildCheckpoint | undefined {
  let refused: Record<string, unknown> | undefined;
  for (const row of rows) {
    if (row?.task_id !== taskId) continue;
    if (row.step === REFUSED_HEAD_KEPT_STEP) refused = row;
    else if (row.step === "implement.checkpoint_dropped") {
      if (row.source_branch === refused?.source_branch && row.head_sha === refused?.head_sha) refused = undefined;
    } else if (row.step === "pr.opened" || (row.step === "verdict" && row.pr_url)) refused = undefined;
  }
  if (refused === undefined) return undefined;
  const { source_branch: branch, head_sha: headSha } = refused;
  if (typeof branch !== "string" || !branch.startsWith(`run-${taskId}-`) || typeof headSha !== "string" || !/^[a-f0-9]{40}$/.test(headSha)) {
    return undefined;
  }
  const now = contractDigests(task);
  if (refused.claims_digest !== now.claims_digest || refused.proofs_digest === now.proofs_digest) return undefined;
  return { branch, headSha, resumePhase: "preopen" };
}
