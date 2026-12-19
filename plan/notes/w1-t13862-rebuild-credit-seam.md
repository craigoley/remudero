# Which catalogs reach the status projection and the dispatcher (W1-T16704)

Read-only recon for the W1-T13862 / W1-T13904 case (see `w1-t13862-closure-diagnosis.md`): a task
that was REBUILT under a new id is credited under the new id only. Measured at origin/main
`192ee33315`, 2026-12-19. Line numbers are at that sha.

"Rebuild credit" is not a term in `src/`, `plan/`, `docs/`, `doctrine/` or `MASTER-PLAN.md` (a
case-insensitive grep finds none). It is used here as: credit that makes the ORIGINAL id of a
rebuilt task read as merged.

## 1. Paths that build the projection `projectPlan` returns

`projectPlan(plan, deps, cachePath?)` is `src/lib/status.ts:4341`. It projects exactly the `Plan`
it is handed; it never reads a catalog itself. So which catalog's tasks are projected is decided
by each caller's argument.

| Caller | Plan it passes |
|---|---|
| `src/cli/commands/daemon.ts:1976` (`refreshMerged`) | `planOverride`, default `activePlanRef.current` (public) |
| `src/cli/commands/daemon.ts:749` (`project`, dispatch port) | the plan its caller gives it |
| `src/lib/tick-read-worker.ts:397` (`derive`) | the `plan` the tick read was started with |
| `src/run-task.ts:26182` (`drainCommand` `refreshMerged`) | the public plan; `drainCommand` never composes (no `composeSecondaryPlan` in `run-task.ts`) |
| `src/run-task.ts:23801`, `23991`, `34194` | public plan loaded from `plan/tasks.yaml` |
| `src/cli/commands/run-task-verb.ts:4852` | the run's public plan |
| `src/lib/status-board.ts:2521` (`projectPlanOnce`) | `catalog?.plan ?? plan`: the COMPOSED plan when `opsBoardCatalog` is set |
| `src/lib/panel-graph.ts` (923, 1433, 1864, 2230), `now-view.ts`, `board.ts`, `board-projection.ts`, `task-card.ts`, `workstreams-view.ts`, `reader-agreement.ts` | read-side views, public plan |

The board reads the ops catalog through `readBoardCatalogs` (`src/lib/serve-plan-reload.ts:223`),
which returns `undefined` when the destination flag is off. `readCatalogStatusContext`
(`src/lib/status.ts:80`) pins one ops snapshot for the status reconcile at `src/run-task.ts:18797`.

## 2. Paths that give the dispatcher its merged check

- Daemon: `refreshMerged` (`src/cli/commands/daemon.ts:1966`) returns `id => proj.get(id)?.merged`
  from the `projectPlan` call at line 1976. The async tick path
  (`tickRefresher`, `daemon.ts:2803`, `refreshMergedAsync` at 2860) and the lane refill
  (`refreshMergedForRefill`, 2863) get the same answer from `tick-read-worker.ts:397`.
- Daemon loop: `src/lib/daemon.ts:9696` calls `refreshMergedAsync(planForBatch)` or
  `refreshMerged(planForBatch)`. `planForBatch` is the plan `captureOpsDispatchPlan`
  (`daemon.ts:7096`, called at 9654) returns. `daemon.ts:10641` re-reads with `latest.plan` for
  catalog reselection, and `daemon.ts:11694`/`11849` do the same for a refill.
- Drain: `drainCommand` (`src/run-task.ts:26182`) builds its own `refreshMerged` over the public
  plan only.
- Run-task: `run-task-verb.ts:4852` builds `isMerged` from the public plan's projection.

## 3. Is an ops-catalog task in the plan `projectPlan` sees on the live path?

Yes in the daemon, only when the host flag is on. The gate is `dispatch_ops_tasks` in
`<state>/plan-destination.json`, read by `planDestinationFlag` (`daemon.ts:1308`) through
`opsDispatchSelection` (`daemon.ts:1331`). The live path is:

1. `readOpsTaskDispatch` (`daemon.ts:2722`) returns `{outcome: "off"}` when the flag is absent or
   false, and `unavailable` when it is unreadable or the snapshot is not ok. In both cases
   `captureOpsDispatchPlan` returns the PUBLIC plan unchanged (`daemon.ts:7096-7104`, `lib/daemon.ts`).
2. When it is `selected`, `judgeOpsDispatch` runs `composeSecondaryPlan(primary, input.plan)`
   (`src/lib/task-lookup.ts:167`); the composed plan (public tasks plus ops tasks) becomes
   `planForBatch` and is what `refreshMerged(planForBatch)` hands to `projectPlan`.

So with the flag on and the ops snapshot ok, an ops task IS projected, and its `merged` answers the
dispatcher. With the flag off, or on `drain`, or on a held ops read, it is NOT in the projection at
all, and `refreshMerged(id)` answers `false` for an id the projection does not hold.

Not on this path: `daemon.ts:10906-10911` feeds the ops snapshot to the shadow row only, so it
does not enter selection. Dispatch selection dates ops tasks through
`dispatch-filing-catalogs.ts` (W1-T14214) and holds through `task-dispatch-hold.ts`.

## 4. How credit reaches a task id

`projectPlan` credits per task id, in `deriveStatus` (`status.ts:~2830-3860`). The sources are the
merged-PR trailer, the `run-<id>-<digits>` head branch, `credits.json` (the credit store), and a
ledger `manual.completed` row (rung b2, `status.ts:2842`), which is DECLARED credit and needs no
PR. `plan/credit-overrides.yaml` (`status.ts:659`, `loadCreditOverrides`) may only SUBTRACT: a row
that grants is refused at load, so it cannot carry a rebuild credit. The override path is
`planCreditOverridePath(targetCheckoutRoot)` (`daemon.ts:1979`), a PUBLIC checkout file.

All of the granting sources are keyed by task id and read from host state (ledger, `credits.json`)
or from GitHub. None reads a catalog. So a credit for id X reaches the projection whenever X is a
task of the plan `projectPlan` was given, public or composed.

## Recommendation

Attach a rebuild credit at the ledger/credit-store seam, keyed by the ORIGINAL task id, not at
`plan/credit-overrides.yaml` and not inside either catalog:

- Use the ledger `manual.completed` row (`latestManualCompletion`, `status.ts:1557`; rung b2 at
  2842) naming the rebuild PR, or a `credits.json` entry via `recordCredit`. Both are read by
  `projectPlan` for any id in the plan it is given, so the credit works for a public task and for
  an ops task alike, and it needs no ops-catalog write.
- Do not use `credit-overrides.yaml`: it is subtract-only and lives in the public checkout.
- Do not edit the ops catalog: the daemon reads it only behind `dispatch_ops_tasks`, and `drain`
  never reads it.

Caveat: for an ops task the credit is visible to the dispatcher only while `dispatch_ops_tasks` is
on and the ops snapshot is ok, because only then is the id in the projected plan. The board and
`status-board.ts` see it whenever `readBoardCatalogs` returns a context. This note did not check
whether a `manual.completed` row may be written for a rebuilt id by policy; that is the next
question for the task that builds the credit.
