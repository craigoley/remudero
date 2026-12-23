/**
 * `RunResult` — the terminal outcome of running one task through `rmd run-task`
 * (verdict + PR/cost bookkeeping).
 *
 * Lives in `src/lib`, not `src/run-task.ts`: `rmd drain` (`src/lib/drain.ts`)
 * and the daemon loop (`src/lib/daemon.ts`) both type their injected `runOne`
 * with this shape, and `src/lib` must never import the CLI entrypoint
 * (MASTER-PLAN §5 TIER 3 — enforced by the `lib-no-spike-or-cli`
 * dependency-cruiser rule in `.dependency-cruiser.cjs`). Before this module
 * existed, `daemon.ts`/`drain.ts` imported the type straight off
 * `src/run-task.ts`, which was itself the fitness rule's first violation —
 * moving the type here breaks that backward (and circular) edge.
 * `run-task.ts` re-exports it so existing
 * `import type { RunResult } from "../run-task.js"` call sites keep working.
 */
export interface RunResult {
  taskId: string;
  runId: string;
  prUrl?: string;
  merged: boolean;
  costUsd: number;
  verdict:
    | "merged"
    | "blocked"
    | "blocked_ci"
    | "awaiting_merge"
    | "blocked_review"
    | "blocked_budget"
    | "blocked_containment"
    | "blocked_isolation"
    | "blocked_inflight"
    | "blocked_git_fetch"
    | "blocked_illformed"
    | "no_pr"
    // W1-T272: the sanctioned ALREADY-SATISFIED exit — a worker found the task's acceptance
    // already true on origin/main and named the merged, trailer-anchored PR that did it
    // (verified, never trusted bare — see run-task.ts's `resolveAlreadySatisfied`). Distinct
    // from BOTH `merged` (this run's own PR) and `no_pr` (the drain-halting anomaly): it
    // CREDITS the task and behaves like forward progress, never a block.
    | "already_satisfied"
    // W1-T319 (fb-1784773321502-86793d): a BY-ID `rmd run-task <id>` dispatch refused BEFORE
    // any lock/worktree/spawn because the projection `runTask` already builds reports the
    // TARGET task itself (not a dependency) as merged -- the by-id CLI kick was the one
    // dispatch entry point missing this guard (drain's eligibility filter and the daemon's
    // console-kick loop both already have it). `merged: false` (this run produced no PR of
    // its own) but `costUsd: 0` -- nothing was ever spent. `--rerun` is the explicit,
    // ledgered override.
    | "task_already_merged"
    | "blocked_transient"
    // W1-T4662: the worker yielded an open PR so the daemon can refresh its code. This is
    // neither an API failure nor a completed merge; the next sweep owns the PR.
    | "handed_off"
    | "pr_attribution_failed"
    | "failed";
}

/**
 * W1-T18038: a run that throws has still ENDED once its own `failed` verdict row is written. The run marks the error it
 * rethrows, so a scheduler can tell "this run failed" from a defect of its own and end one lane instead of every lane.
 */
export function markRunEnded(error: unknown): void {
  if (error instanceof Error) (error as Error & { runEnded?: true }).runEnded = true;
}

export function runEndedBy(error: unknown): error is Error {
  return error instanceof Error && (error as Error & { runEnded?: unknown }).runEnded === true;
}
