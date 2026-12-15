# Merged projection phase seams

The merged projection turns plan tasks, ledger rows, and PR evidence into a task-keyed status map used for dispatch eligibility.

## Status projection

| Seam | Owner and source | What crosses it |
| --- | --- | --- |
| Prior status | `projectPlan`, `readCachedProjections` in [`src/lib/status.ts`](../../src/lib/status.ts) | A caller-supplied `previousProjection`, or the prior `cachePath` snapshot when supplied without that callback, provides the last known result if GitHub cannot be read. |
| Ledger and credit inputs | `projectPlan`, `readLedgerLines`, `buildLedgerIndex`, `defaultCreditStorePath`, `loadCreditStore` in [`src/lib/status.ts`](../../src/lib/status.ts) | One pass shares the live ledger rows and their index across tasks. The default store is the ledger's sibling `merge-credit.json`. Its task-keyed `CreditStore` carries trailer and head-branch credit, corrections, invalidations, and backfill receipts. Pairing override rows load lazily and are shared for the pass. |
| PR evidence | `projectPlan`, `buildBatchedGithub` in [`src/lib/status.ts`](../../src/lib/status.ts) | Merged and open PR batches supply task-keyed branch lookups. The merged snapshot also supplies the captured trailer lookup. A failed batch stays distinguishable from a successful empty batch. The open batch is also exposed as full rows through `observeOpenPrCount`. |
| Per-task merge decision | `derivePrPrecedence`, `applyCreditOverride`, `deriveStatus`, `StatusProjection` in [`src/lib/status.ts`](../../src/lib/status.ts) | Corrections, durable credit, manual completion, linked PRs, anchored trailer evidence, and structured run heads feed the precedence walk. Pairing exclusions can subtract credit. The result carries `taskId`, `merged`, `status`, `source`, and available PR provenance and uncertainty. An unreadable or truncated GitHub view can carry forward prior precedence with `indeterminate` set. `deriveStatus` returns a merged row before deriving in-flight state. |
| Worker lifecycle | `deriveRunState`, `Phase`, `deriveStatus` in [`src/lib/status.ts`](../../src/lib/status.ts) | A lane start such as `run.start` resets the run to `recon`. `recon.done` or `implement.resumed` moves it to `implement`, `implement.done` or `pr.opened` to `review`, and `fix.dispatch` or `fix.review` to `fix-rung`. `fix.resolved` returns it to `review`, and a lane terminal ends the in-flight run. For an unblocked row, an open PR, recent activity, or a live lock allows `deriveStatus` to attach `phase` and available start and elapsed times. An open PR alone sets `processUnevidenced` and suppresses worker state and telemetry. |
| Projection timing | `projectPlan`, `ProjectPlanPhases`, `DeriveDeps.observePhases` in [`src/lib/status.ts`](../../src/lib/status.ts) | One pass emits four `{ ms, records }` samples when an observer is supplied. The boundaries and counts are listed below. |
| Projection output | `projectPlan`, `saveCreditStore` in [`src/lib/status.ts`](../../src/lib/status.ts) | After sampling, the pass flushes changed credit once through the configured writer, adds optional supersession evidence and eligible taskless escalations, and returns a `Map<string, StatusProjection>`. With `cachePath`, it also atomically replaces the status snapshot. |

| `ProjectPlanPhases` field | Timed work and record count |
| --- | --- |
| `ledger_credit_reads` | Reads and indexes the live ledger, obtains the starting credit store, and sets up the shared override reader. Counts ledger rows plus task records in the starting store. The override file itself is read on demand during derivation. |
| `github_reads` | Times the merged and open batch-list calls. Counts returned PR rows. Subsequent grouping of the rows falls outside those calls. |
| `credited_merged` | Times task derivation that returns `merged: true` and counts those tasks. |
| `open` | Times task derivation that returns `merged: false` and counts those tasks, including rows without an open PR. |

Per-task GitHub fallbacks are timed in the bucket for the task's resulting `merged` value. A reused projection contributes a record to that bucket without adding a derivation duration. The credit flush, final decorations, and snapshot write occur after the sample.

## Tick-read worker

The daemon constructs `TickReadOptions` from the target owner and repository, config, ledger path, checkout root, and optional shared GitHub installation budget. The worker bootstrap and the daemon's inline fallback both reach `tickReadProducer`, which wraps **`createTickReadProducer`** in [`src/lib/tick-read-worker.ts`](../../src/lib/tick-read-worker.ts). A `TickReadRequest` supplies a plan or a revision resolved through a `PlanRevisionStore`. The producer receives the resolved plan, optional prior projection tuples, and optional `catalog-reselection` purpose. The revision wrapper omits the plan from the returned facts for revision requests. [`src/cli/commands/daemon.ts`](../../src/cli/commands/daemon.ts), [`src/run-task.ts`](../../src/run-task.ts), [`src/lib/read-plane.ts`](../../src/lib/read-plane.ts)

The stages below are consecutive elapsed-time laps owned by `createTickReadProducer` in [`src/lib/tick-read-worker.ts`](../../src/lib/tick-read-worker.ts). Each value in `readStageMs` measures the interval ending at the named lap.

| Stage | What crosses it |
| --- | --- |
| `before_open_pr_list` | Resets generation-local GitHub memoization and the open changed-file cache, then initializes the head-read sweep on the normal path. The lap marks the start of the explicit open PR list read. |
| `open_pr_reads` | Captures the explicit open PR rows or a read error on the normal path and records head-read counts. Catalog reselection skips that explicit list and the preceding lap. |
| `prior_reads` | Builds the previous-status map from request tuples or `state/status.json` and loads durable credit. Both projection passes use an in-memory credit reader and writer plus the override path from the target checkout. |
| `projection_warm` | Runs `projectPlan` to start changed-file lookups. |
| `projection_file_settle` | Waits for the terminal and open PR changed-file caches. |
| `projection_settled` | Resets credit to its value before the warm pass and reruns `projectPlan` with the available file evidence. This pass supplies the projection tuples, open branch batch, and final `projectionPhases` sample. |
| `open_pr_views` | Builds review views from the explicit open PR rows and the settled projection and maintains the plan-filing file cache. |
| `credit_warm` | Runs `buildCreditCandidates` with the credit state left by the settled projection and starts additional changed-file lookups. |
| `credit_file_settle` | Waits for both changed-file caches again. |
| `credit_settled` | Resets credit to its value before the candidate pass and reruns candidate derivation with the available file evidence. |
| `escalation_reads` | Reads escalation reconciliation candidates and intake and attaches escalation conditions. |
| `board_and_gate_views` | Builds board items from open PR rows and the settled projection, and derives stale gate workflows from the review views. |
| `behind_main_probes` | Produces behind-main counts and base changed-file evidence by PR. |
| `ci_failure_reads` | Collects merged fix PR numbers and CI failure evidence for post-fix verification. |
| `assembly` | Computes task-keyed credit deltas with `before` and `after` records and collects closed PR facts before returning `TickReadFacts`. |

Catalog reselection returns immediately after `projection_settled` with projection facts and empty review and credit reconciliation outputs. The full read carries those later findings alongside the same settled projection and timings. The explicit open PR REST rows used by review are distinct from the branch batch observed inside `projectPlan`, which can still run on reselection.

`buildDaemonReadRefresher` turns the tuples into the `isMerged` predicate for selection. On the normal path it applies each credit delta whose `before` record still matches and atomically replaces the status snapshot. Catalog reselection supplies a supplemental dispatch view while the normal generation remains available to review and repair. The daemon can attach the settled inner pass as `refresh_merged_phases` and the wider read laps as `tick_read_stages_ms` on the selection timing row. A task's `StatusProjection.phase` continues to describe its worker lifecycle. [`src/run-task.ts`](../../src/run-task.ts), [`src/cli/commands/daemon.ts`](../../src/cli/commands/daemon.ts), [`src/lib/daemon.ts`](../../src/lib/daemon.ts)
