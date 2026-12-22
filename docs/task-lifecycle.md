# Task lifecycle

This traces what happens to **one task** from `plan/tasks.yaml` when it is run
through `rmd run-task <task-id>` (`src/run-task.ts`, `runTask`) — the machinery
`rmd drain` and `rmd daemon` both dispatch through unchanged (see
[architecture.md](architecture.md)). Every stage below either advances the
task or returns a terminal `RunResult` with a named `verdict`
(`src/lib/run-result.ts`) — nothing is left ambiguous about *why* a run
stopped.

The task's record can live in either catalog: this repository's `plan/tasks.d/` shards, or the
host's plan destination. The public catalog takes no new record (`catalog.newTasks: closed` in
`plan/policy.yaml`, W1-T14343), so every new task is filed in the destination. See
[Filing in the plan destination](operator-guide.md#filing-in-the-plan-destination).

## Ops plan landing and gateway reads

### Moving a public record into ops

The daemon's `planTaskMoveSwitch` reads `move_public_tasks` and `dispatch_ops_tasks` from
`<config.root>/state/plan-destination.json` on each mover tick. Both must be enabled for the same
destination. `runPlanTaskMoveTick` pins the two catalog heads and checks its last PR before previewing
another step. An open PR holds the tick. A merged PR also holds it until its merge commit is an
ancestor of the corresponding pin. A closed, unmerged PR lets the mover reassess the two catalogs.
The janitor runs at most one `rmd move-task --apply` invocation per tick. It also checks the ops
dispatch hold and catalog availability before applying a copy.
[Daemon wiring](../src/cli/commands/daemon.ts) · [Mover janitor](../src/lib/plan-task-move-janitor.ts)

| Outcome | Module and action |
|---|---|
| `WAIT` | `movePlanTask` in `src/lib/plan-task-move.ts` reports `wait` if either repository has an open `plan-move-*` PR. `src/lib/plan-task-move-janitor.ts` stands down. |
| `CONVERGE` | `src/lib/plan-task-move.ts` plans `remove` in public after verifying the ops copy and checking that the public record can leave. It plans `rollback` in ops if the public record must stay, for example after an amendment or a dispatch claim. If neither catalog holds the record and public removal evidence verifies the original, it plans `restore` in public. Unverifiable records can be held. |
| `PICK` | With no convergence step or hold, `src/lib/plan-task-move.ts` uses `selectPlanTaskMigration` to choose an eligible batch. Its `copy` step preserves each source shard at the same path in ops with one `moved_from: remudero@<public commit>` line added. |
| `COMPLETE` | `src/lib/plan-task-move.ts` derives completion evidence from public removal history and records held only in ops with `moved_from`. It reports whether each reservation is unchanged. With no other step to take it reports `complete`, and `src/lib/plan-task-move-janitor.ts` stands down. A new copy can carry that evidence while moving the next batch. |

On apply, `movePlanTask` preflights the candidate commit, pushes one `plan-move-*` branch, opens one
PR on the selected side, and records `plan.move.step`. The ops copy reaches the destination branch
when its PR merges. The public removal follows in a separate step, so both catalogs can hold the
record in between. [Mover](../src/lib/plan-task-move.ts)

### Reading the landed record through the gateway

The tracked registry maps `ops` to `craigoley/remudero-ops`. For a dedicated target with no explicit
`--plan`, the daemon syncs its target checkout at boot. `dedicatedTargetPlanReloader` fetches and
updates the working tree when it detects a changed plan tree. The serve launcher mounts the
instance's checkout for the gateway. [Registry](../.remudero/daemon-instances.yaml) ·
[Daemon](../src/cli/commands/daemon.ts) · [Target reloader](../src/run-task.ts) ·
[Serve mounts](../deploy/serve-container.sh)

`buildInstanceGatewayRoutes` uses `instanceStateRoot` to resolve the mounted checkout's plan
at `<stateBase>/ops/repos/remudero-ops/plan/tasks.yaml` with the default layout. `instancePlanLoader`
in `src/lib/instance-gateway.ts` reads that file and sibling `tasks.d/` shards. It preserves missing
`depends_on` IDs for records targeting another repository, such as moved core records that still
depend on core tasks. Records targeting the instance keep strict validation. The loader supplies the
plan for board routes such as `/v1/i/ops/status` alongside the ops ledger. `instancePlanReader`
loads at startup and checks the mounted files for changes on requests. A failed refresh can serve
the last good plan with `x-rmd-stale-source`. An unavailable plan or failed state probe returns
HTTP 503. A merge becomes visible to the plan reader after the mounted files reflect it and pass
validation. [Instance gateway](../src/lib/instance-gateway.ts) · [Plan parser](../src/lib/plan.ts)

### Where the plan gardener lands edits

The plan gardener **does reach the ops catalog** through its own task-file landing. The `plan` case
in `buildRegisteredGarden` wires `productionPlanGardenOps` into `planGardenSpec`. Its public inventory
reads `plan/tasks.yaml` and sibling `plan/tasks.d/` by default. For ops it resolves the destination
from the same `plan-destination.json`, reads `plan/tasks.yaml` and `plan/tasks.d/` at the pinned ops
commit through `readOpsCatalogSnapshotAsync`, and reads editable shards with `git show <pin>:<path>`.
If both catalogs hold an ID during a move, the ops read returns `ops-duplicate_task_id`. On a pass
with eligible edits to ops shards, `planGardenSpec.apply` calls `landOpsPlanTaskFiles` through the
production `land` seam. That function submits the edits to the sealed task-files landing for an ops
PR. The mover and the gardener feed the same destination through separate PR paths. The gateway
consumes the resulting checked-out files. [Garden registration](../src/run-task.ts) ·
[Plan gardener](../src/lib/plan-gardener.ts) · [Ops snapshot reader](../src/lib/ops-catalog-source.ts) ·
[Task-files landing](../src/lib/feedback-landing.ts)

### Open questions for the operator

- **OPEN QUESTION — Active destination and switches.** Which repository does the host select in
  `plan-destination.json`, and are both mover and dispatch switches enabled?
- **OPEN QUESTION — Live gateway checkout.** Which ops checkout and revision are mounted in the
  deployed gateway, and is the dedicated target reloader advancing those files after merges?
- **OPEN QUESTION — Mover completion and visibility.** Which recent copy and public removal PRs
  merged, and when did the copied record first appear in `/v1/i/ops/` without a stale-source header?
- **OPEN QUESTION — Gardener landing.** Has a production plan gardener pass landed an ops edit,
  and which `plan.ops_landing` row and PR show its disposition?

## Status shape

The ladder below is the **derived** lifecycle — the stages a run actually moves
through, each named by the `verdict` its `RunResult` carries:

```
queued → recon → prompted → running → review → fixing / diagnosing → blocked | merged → done
```

**The stored `status:` field in `plan/tasks.yaml` does not walk it, and is not
meant to.** `plan/tasks.yaml` annotates the field in place:

```
status: queued           # decorative — real merge-state is DERIVED FROM GITHUB
```

That is W1-T367's ruling, not this document's. Measured across the monolith and
every shard by `loadPlan` (`src/lib/plan.ts`), the stored field takes exactly
three values and never the intermediate ones — no task has ever been observed
stored as `recon`, `prompted`, `running`, `review` or `fixing`.

**Real merge-state comes from GitHub**, resolved by `findMergedByTrailer` and
`findMergedByHeadBranch` (`src/lib/status.ts`) — the `Remudero-Task:` trailer on
a merged PR, and the `run-<taskId>-<epochMs>` head-branch form, which credit
independently. Neither reads the stored field.

`unmetDependencies` (`src/lib/plan.ts`) takes its merge test as an **injected**
`MergedResolver`. Its `yamlStatusMerged` default reads the stored field, but no
production caller uses that default — `drain.ts`, `inbox.ts` and `panel-graph.ts`
each pass a resolver of their own, so a dependency is satisfied by derived
merge-state rather than by anything written in the YAML.

## The guard chain (in order — each one fails closed)

1. **Sync the plan from origin** (`syncPlanFromOrigin`/`syncPlanOrRefuse`) —
   the runner never trusts a stale local checkout of `plan/tasks.yaml`; a sync
   failure is `blocked_git_fetch`, before anything else runs.
2. **`assertRunnable`** — refuses an unmerged dependency, a `blocked` task, or
   a `verify:human` task (no live operator in a headless run, Standing rule
   18/§no-live-operator).
3. **`assertLintClean`** (`src/lib/task-linter.ts`) — the §5C Layer A
   deterministic linter (sizing, headless-fitness, proof-shape, provenance) —
   `blocked_illformed`, **no worker spawned**, if it fails.
4. **Inflight lock** — refuses to double-run the same task concurrently —
   `blocked_inflight`.
5. **Containment probe** (`src/lib/containment.ts`) — spawn-and-verify the
   sandbox actually denies an out-of-tree write — `blocked_containment` if
   unproven.
6. **Isolation probe** (`src/lib/isolation.ts`) — spawn-and-verify no operator
   shell state leaked in — `blocked_isolation` if unproven.

Only once every guard above passes does real work start.

## The work itself

7. **Recon** — a bounded (`maxTurns: 8`), **read-only** worker gathers
   OBSERVED facts about the repo relevant to the task. Each observed line
   becomes a cited `CONTEXT` claim (`reconObservedToContext`) — provenance
   flows from recon into the implement prompt, never invented fresh.
8. **Implement prompt** (`renderImplementPrompt`) — the task's pre-authored
   prompt plus the recon context, rendered once, not vibed per run.
9. **Implement worker** spawns, writes the change, opens (or updates) a PR,
   and ends with a **REPORT** — the pasted proofs the review gate reads next.
   A worker error here is triaged (`workerErrorVerdict`/`noPrVerdict`/
   `isTransientResult`) into `blocked_budget`, `no_pr`, `failed`, or
   `blocked_transient` as appropriate — never silently swallowed.
10. **`ensureTaskTrailer`** stamps the PR body with `Remudero-Task: <id>` so
    later stages (and `rmd review`'s escape hatch) can resolve criteria from
    the PR alone.

## The review gate

11. **`waitForCiGreen`** polls the `ci` status to a terminal green — pending
    is never treated as a pass; red or timeout is `blocked_ci`. Standing rule
    4: a green check is not evidence the *acceptance criteria* were met, only
    that the code typechecks and its own tests pass.
12. **`runReview`** — fetches the PR diff and head sha, optionally spawns a
    **fresh, read-only** advisory reviewer worker (never `resumeSessionId`,
    never the implementer's own session — the maker cannot talk the verifier
    into agreement with its own narrative), and computes the **binding**
    verdict with `judgeReview` (`src/lib/review.ts`) — a pure function over
    the diff, the REPORT, and (optionally) the advisory semantic verdicts. A
    semantic verdict can only **downgrade** a criterion to failure, never
    rescue an unpasted proof. `judgeReview` always posts `remudero-review`,
    even when the advisory worker never ran — a required status nothing posts
    deadlocks every future merge.
13. **The reviewer rubric** (`judgeRubric`, same module) runs alongside: one
    concern per PR, all callers audited, test theater, refactor-phase
    honesty, **docs awareness**, and the `satisfied_by` guard. This is
    *advisory* — the GitHub-enforced `remudero-review` + `ci-gate` checks
    decide (Standing rule 3B) — but every item is independently exported and
    independently falsifiable by a unit fixture in `test/review.test.ts`.

### The docs-awareness item, specifically

`checkDocsAwareness` (`src/lib/review.ts`) is the mechanism this document
itself depends on staying honest: a diff that touches a CLI/config/gate/
verdict-shaped module (`bin/`, `src/run-task.ts`, `src/lib/config.ts`,
`src/lib/review.ts`, `src/lib/run-result.ts`, …) must **also** touch `docs/`
in the same diff, or the REPORT must **state why not** (a bare "no docs
update" with nothing after it does not count — the excuse itself must be
present, not just the phrase). Silence fails the item. This is the Tier-B half
of the awareness layer described in `MASTER-PLAN.md` §12A: "docs are not
evidence unless CI proves they match the code" — Tier A (generated docs,
CI byte-equality) is a separate, later mechanism.

That surface also covers what DEFINES a gate's measurement, not just the gate
code (W1-T212): `.github/workflows/`, `scripts/*-ratchet.mjs`, every
`scripts/*-baseline.json` floor, `scripts/mutation-relevant-paths.json`, and
`stryker.conf.json` all trip the same item — a diff that lowers a ratchet
floor or edits `ci-gate.yml`'s REQUIRED list is exactly as "user-visible" as
editing `review.ts` itself, so it can no longer clear this rung silently.

## Terminal verdicts

Only when `remudero-review=success` (and, once armed, `ci-gate=success`) does
the runner arm auto-merge. The full `RunResult.verdict` space
(`src/lib/run-result.ts`):

| Verdict | Meaning |
|---|---|
| `merged` | CI, review, and the gate aggregator all went green; GitHub merged the PR. |
| `blocked_ci` | `ci` never reached green (or timed out). |
| `blocked_review` | `remudero-review=failure` — an unmet criterion, test theater, or an empty criteria list. |
| `blocked_budget` | The worker's own budget guard tripped. |
| `blocked_containment` / `blocked_isolation` | A safety probe could not be proven on this run. |
| `blocked_inflight` | The task was already running elsewhere. |
| `blocked_git_fetch` | The plan could not be synced from origin before the run started. |
| `blocked_illformed` | The pre-dispatch linter refused the task — no worker was ever spawned. |
| `task_already_merged` | A by-id dispatch found the target already merged; refused at zero cost — no worker was ever spawned. |
| `blocked_transient` | A recoverable environment hiccup, not a genuine failure. |
| `no_pr` | The worker ended without opening a PR. |
| `pr_attribution_failed` | The PR found does not actually belong to this task/run. |
| `failed` | Every other terminal error. |

A `blocked_*` verdict always **names** the gate that stopped it — never a bare
"failed" with the reason buried in a transcript. See
[operator-guide.md](operator-guide.md#reviewing-a-merged-or-blocked-task) for
what to do with each of these day to day, and
[review-gate.md](review-gate.md) for the live-proof evidence that the gate
actually holds.
