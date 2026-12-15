# Merged-task projection and dependency evidence

The task runner gates prerequisites on merge credit and uses the same projection to build prerequisite context for workers.

## What the projection carries

The original reference for the `StatusProjection` definition was `src/lib/status.ts:219`.
At `915b4827c0`, the definition is at [src/lib/status.ts:282](../../src/lib/status.ts#L282).
[`projectPlan`](../../src/lib/status.ts#L4341) builds a map keyed by task ID. It uses
[`deriveStatus`](../../src/lib/status.ts#L3843) to populate entries from PR precedence and credit
records, or reuses an existing projection.

- `merged` is the task's merge-credit decision.
- `prNumber`, `prUrl`, and `prState` carry the supporting PR's number, URL, and state when available.
- `source` identifies the precedence source that resolved the entry. For example, a
  [manual completion](../../src/lib/status.ts#L2842) can credit a task without a PR.

`StatusProjection` has no merge SHA field and carries no per-dependency `depends_on` outcomes.
Its `revertedCredit.revertSha` refers to the later revert commit.

## What the task runner reads

In [run-task preparation](../../src/cli/commands/run-task-verb.ts#L4863), the runner obtains the
projection from the [daemon's repository state](../../src/cli/commands/daemon.ts#L746), which calls
`projectPlan`, or calls `projectPlan` directly with its GitHub gateway. It passes
`isMerged = (t) => projection.get(t.id)?.merged ?? false` to
[`assertRunnable`](../../src/cli/commands/run-task-verb.ts#L4902).
[`unmetDependencies`](../../src/lib/plan.ts#L1807) uses the task's `depends_on` list to identify
prerequisites and reads each prerequisite's merged flag through that resolver. It skips retired
prerequisites and counts missing entries as unmet. Outcome text, proof references, and commit
ancestry are outside this gate's inputs.

The [prerequisite prompt builder](../../src/cli/commands/run-task-verb.ts#L6231) separately reads
`task.depends_on` from the plan and looks up each ID in the prepared projection. It passes `merged`,
`prNumber`, `prUrl`, `prState`, and `source` to the renderer. The renderer accepts optional
`mergeCommitSha`, `outcomeText`, and `proofRefs`, which this caller leaves unset. For a credited
prerequisite in the same repository, the renderer therefore reports
[`base-applicability-unknown (merge commit unavailable)`](../../src/lib/prompt-render.ts#L1180)
even when the child base SHA is available.

## Where a merge SHA comes from

[`mergeShaNow`](../../src/cli/commands/run-task-verb.ts#L2094) (original reference
`src/cli/commands/run-task-verb.ts:2121`) parses the PR URL and reads the GitHub REST pull-request
record with `ghJson` to get `merge_commit_sha`. It returns `undefined` for an invalid URL, a failed
read, or an absent or empty SHA. The
[auto-merge lost-race escalation](../../src/cli/commands/run-task-verb.ts#L2194) uses this lookup
for the affected PR. The prerequisite prompt builder uses only its prepared projection and plan.
