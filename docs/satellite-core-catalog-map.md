# Satellite plan reads and the core catalog

A strict ops-catalog read can resolve a core record's missing dependency in Remudero's own plan.
The ops catalog supplies the record and its `depends_on` ID. The running
Remudero checkout supplies the core task ID.

## Strict plan reads

In [`src/lib/plan.ts`](../src/lib/plan.ts), each of these paths passes the
plan checkout's root to `validatedPlan`.

| Entry point | Where the plan root comes from |
| --- | --- |
| `loadPlan` | `readMergedPlan` takes the grandparent of the monolith path, so `<checkout>/plan/tasks.yaml` yields `<checkout>`. |
| `loadPlanAtRef` | Passes the supplied checkout as `mergePlanBlobs`'s `planRoot` option. |
| `loadPlanAtRefAsync` | Passes the supplied checkout through `mergePlanBlobsReusingParses`. |
| Direct `mergePlanBlobs` calls | The caller supplies `opts.planRoot` for blobs it already read. Omitting it leaves validation local. |

`validatedPlan` calls `codeCatalogHolds` for a `depends_on` ID missing from
the merged plan in strict mode when a plan root is available and no
`keepsUnseenDependency` predicate was supplied. `codeCatalogHolds` reads both
checkouts' Git origin identities. It looks up the ID only if the task's
`repo` names the running code checkout's repository and the plan checkout's
origin names a different repository.

`codeCatalogIds` collects IDs from the running code checkout's working-tree
`plan/tasks.yaml` and `plan/tasks.d`, even when the satellite plan is read at
a ref. It reuses a successful read for the same checkout and modification
times on the monolith and shard directory. The ID check leaves the returned
plan's task list and index intact. A missing ID, unreadable origin, or
unreadable core plan leaves the original unknown-dependency `PlanError` in
place. `superseded_by` still resolves within the plan being read.

The merged [W1-T16243 regression test](../test/plan/a-satellite-plans-core-records-resolve-their-dependencies-in-the-core-catalog.test.ts)
from [PR #21957](https://github.com/craigoley/remudero/pull/21957) pins the edge
for working-tree, synchronous at-ref, and asynchronous at-ref reads. It also
checks that the working-tree read preserves the dependency without inserting
the core task into the satellite plan.

## Review reads

In [`src/cli/commands/review.ts`](../src/cli/commands/review.ts),
`resolveReviewSubjectCheckout` selects a managed checkout for an explicit
`--repo` target that differs from the reviewer's repository and verifies its
origin. The review enables `keepsUnseenDependency` when the selected target
is explicit and its checkout differs from the reviewer's checkout. That
condition also supplies `satelliteTarget` to `planLintCodeRootFor`.

- **Criteria.** `resolvePlanCriteriaAtHeadAsync` passes the predicate to
  `loadPlanAtRefAsync` for the PR head and the fallback read of `origin/main`.
  The predicate preserves missing dependency IDs for records targeting other
  repositories. The review target's own records still resolve strictly within
  its plan. Supplying the predicate bypasses `codeCatalogHolds` for both.
- **Plan lint.** `planLintCodeRootFor` selects the reviewer checkout when
  `satelliteTarget` is true, the reviewer repository is known, and a task's
  `repo` read from the PR head matches it. The plan-only review path forwards
  that checkout through [`lintPlanForReview`](../src/run-task.ts) as
  `lint-plan --code-root`. Lint reads both plans and checks dependencies against
  the union of their IDs.
- **Reservation ownership.** [`satelliteReservationRead`](../src/lib/review.ts)
  reads reservation anchors from the subject's origin first. A `W1` ID
  confirmed absent there is retried against the reviewer's origin. The result
  feeds task-ID ownership evidence for the PR.

## Worker dependency setup

[`satelliteNodeModulesSource`](../src/lib/worker.ts) is outside the plan-read
path. During worktree setup, it can supply a lockfile-keyed `node_modules`
tree when the clone has no tree of its own and the worktree's package name
differs from the fallback install's package name.

## Terminology

[`MASTER-PLAN.md`](../MASTER-PLAN.md), [`LEARNINGS.md`](../LEARNINGS.md), and
[`DECISIONS.md`](../DECISIONS.md) leave the word “satellite” undefined. The
term needs a ruling before a design relies on it.
