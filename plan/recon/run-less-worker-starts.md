# Census of worker starts that carry no run id

A worker start is run-less here when the arguments a `src` caller hands towards `spawnWorker`
(`src/lib/worker.ts`) have no `runId`. A receipt identity (`withReceiptIdentity`) does not count
as one: `spawnWorker` never reads it. Lines are those of commit `7e03a6f42a`.

Window: `2026-12-12T09:27:54.005Z` (inclusive) to `2026-12-26T09:27:54.005Z` (exclusive).

## Method and coverage

**Static census.** In a scratch copy, `SpawnWorkerArgs.runId` was made required and
`tsc --noEmit` was run. Each `src` error marks arguments built without a run id. Each was then
traced to the call that sends them on.

- The check also flags the `spawn({...})` calls in `src/cli/commands/run-task-verb.ts`. They are
  **not** run-less: the wrapper there adds `runId` (line 4656) before the worker starts.
- The check sees declared types only. It does not execute any caller.

**Ledger rows.** The host extract holds 40,349 rows: 20,193 `worker.assignment`, 20,155
`worker.attempt` and 1 `worker.spawn_withheld`. It read 1 live file and 277 gzip rotations, with
no plain rotations and no unread archives. The newest row is `2026-12-26T09:19:14.349Z`.

## Run-less callers

A lane is the `lane` field on a receipt row. "Default" means the lane applies when no spawn is
injected.

| Caller (file:line of the call) | Lane | Notes |
|---|---|---|
| `src/lib/risk-judge.ts:1729` | `risk-judge` | `spawnRiskJudgeWorker`; no `src` caller found |
| `src/lib/risk-judge.ts:1817` | `risk-judge` | the merge gate reaches it from `src/run-task.ts`; the machine judge is listed on its own below |
| `src/run-task.ts:37900` | `risk-judge` | machine judge; adds a `machine-judge-` receipt identity |
| `src/lib/sweep.ts:2788`, `:2808` | `risk-judge` | fix progress judge and its one re-ask |
| `src/lib/sweep.ts:2865` | `risk-judge` | dispatch break judge |
| `src/lib/quiet-worker-watchdog.ts:587` | `risk-judge` | quiet worker judge |
| `src/run-task.ts:26794` | `inbox-draft` | same-or-distinct judge |
| `src/run-task.ts:36239` | `inbox-draft` | escalated redraft |
| `src/run-task.ts:36371` | `inbox-draft` | draft rung |
| `src/run-task.ts:36536` | none | inbox bake-off; calls the raw spawn, so it writes no receipt rows |
| `src/lib/containment.ts:1074` | `containment` | containment probe |
| `src/lib/containment.ts:1790` | `worker-smoke` | worker smoke test |
| `src/lib/isolation.ts:448` | `isolation` | isolation probe |
| `src/lib/ci-escalation-judge.ts:499` | `ci-judge` | |
| `src/lib/refresh-value.ts:369` | `refresh-judge` | |
| `src/lib/feedback.ts:330` | `feedback-summary` | |
| `src/lib/inbox-recommendation.ts:496` | `feedback-summary` | |
| `src/lib/feedback.ts:507` | `feedback-judge`, or `serve-feedback` from `rmd serve` | |
| `src/lib/inbox-responder.ts:754` | `inbox-response` | |
| `src/run-task.ts:23639`, `:23810` | `retro` | draft and preflight repair |
| `src/run-task.ts:34749`, `:35074` | `triage` | |
| `src/run-task.ts:35849` | `plan` | |
| `src/run-task.ts:40334` | `alert-fix` | |
| `src/run-task.ts:40558` | `main-repair-fix` | |
| `src/run-task.ts:41734` | `onboard-synthesis` | |
| `src/lib/onboard/recon.ts:427` | `onboard-recon` | |
| `src/lib/typed-judgment.ts:214` | `typed-judgment`; `head-rehome` or `sweep-fix` from the sweep | see the note on `sweep-fix` |
| `src/lib/flight-judge.ts:558` | `flight-judge` | no `src` caller of `spawnFlightJudgeWorker` found |
| `src/lib/specialist-panel.ts:437` | `specialist` | no `src` caller of `spawnSpecialistWorker` found |
| `src/lib/ruling-judge.ts:369` | `ruling-judge` | |
| `src/lib/escalate.ts:1102` | `escalation-summary` | adds an `escalation-summary-` receipt identity |
| `src/lib/issue-revalidation-garden.ts:1848` | `escalation-summary` | adds an `issue-revalidation-` receipt identity |
| `src/lib/verify-human-judge.ts:512` | `verify-human-judge`, `verify-human-shadow` | adds a `verify-human-` receipt identity |
| `src/lib/inbox-gardener-runtime.ts:35` | `inbox-gardener` | adds an `inbox-gardener-` receipt identity |
| `src/lib/model-adoption-gardener.ts:494` | `model-adoption` | adds a `model-adoption-probe-` receipt identity |
| `src/spike.ts:89`, `:117`, `:148`, `:192`, `:232` | `spike` | the `npm run spike` script |
| `src/lib/judge-shadow.ts:178` | the primary judge's lane | relays a judge's run-less arguments to its shadow |
| `src/lib/worker.ts:3314` | the originating caller's lane | `spawnWorker` calls itself: fallback to another provider after a blocked auction |
| `src/lib/worker.ts:3624` | the originating caller's lane | `spawnWorker` calls itself: subscription retry of a refused cash draft |
| `src/lib/worker.ts:3693` | the originating caller's lane | `spawnWorker` calls itself: ordinary cash deferral |
| `src/lib/worker.ts:3842` | the originating caller's lane | `spawnWorker` calls itself: cash fallback after a refused Sonnet deployment |

The four `src/lib/worker.ts` calls spread the arguments they were given and add no `runId`, so a
run-less start stays run-less through them.

Several of these reach `spawnWorker` through `benchmarkNonDispatchSpawn`
(`src/lib/benchmark-run.ts`), which adds a lane and no `runId`.

**The `sweep-fix` rows.** `rmd sweep` with a git credential socket passes one `sweep-fix` spawn as
`spawnImpl` (`src/cli/commands/sweep.ts:1445`). The head-rehome judgment at
`src/lib/sweep.ts:4761` then uses it, so its rows say `sweep-fix`. Its arguments have no task or
run id. The two window assignments with a `sweep-fix-<id>` run id each request one turn of
`haiku`, and one names itself a `head-rehome` shadow. That the four other `sweep-fix-unassigned`
attempts came from the same caller is an inference: they were never assigned. The fix rung's own
adapter (`src/lib/sweep.ts:6595`) forwards arguments that the static check did not flag.

## Refusal rows per caller

The two counted steps are `worker.spawn_withheld` and `worker.attempt`. An attempt row is not by
itself a refusal. "Not started" is the subset whose `terminal_evidence.invocation` is
`not-started`; `success: false` is a failed call and is shown separately.

**Withheld rows were not supplied for any run-less caller.** `spawnWorker` writes that row to the
ledger only when the caller passes `logWorkerSpawnWithheld`, which only `src/cli/commands/fix.ts`
does. Otherwise the row goes to stderr, and stderr was not supplied. The one
`worker.spawn_withheld` row in the window has a run id (`work-fix-dispatch-W1-T14478-…`, a fleet
pause), so it belongs to no caller here. A zero in that column means no ledger row, not that
nothing was withheld.

A row names a lane, not a line. Where callers share a lane and nothing else tells them apart,
their count is given once and the split is not supplied.

| Caller or group | `worker.spawn_withheld` rows | `worker.attempt` rows | Not started | `success: false` |
|---|---:|---:|---|---:|
| `src/run-task.ts:37900` (`machine-judge-`) | 0 | 176 | 0 | 0 |
| All other `risk-judge` callers, shared | 0 | 2,300 | 3 admission abandoned | 24 |
| `inbox-draft`: `:26794`, `:36239`, `:36371`, shared | 0 | 1,884 | 0 | 20 |
| `src/run-task.ts:36536` (bake-off) | not supplied | not supplied | not supplied | not supplied |
| `src/lib/containment.ts:1074` | 0 | 1,263 | 0 | 15 |
| `src/lib/isolation.ts:448` | 0 | 1,236 | 0 | 2 |
| `src/lib/ci-escalation-judge.ts:499`, with its shadow | 0 | 1,090 | 0 | 26 |
| `src/lib/issue-revalidation-garden.ts:1848` | 0 | 890 | 0 | 11 |
| `feedback-summary`: `feedback.ts:330`, `inbox-recommendation.ts:496`, shared | 0 | 865 | 0 | 4 |
| `triage`: `:34749`, `:35074`, shared | 0 | 439 | 0 | 2 |
| `src/lib/refresh-value.ts:369`, with its shadow | 0 | 357 | 0 | 0 |
| `src/lib/escalate.ts:1102` | 0 | 278 | 0 | 9 |
| `src/lib/verify-human-judge.ts:512`, primary lane | 0 | 64 | 0 | 0 |
| `src/lib/verify-human-judge.ts:512`, shadow lane | 0 | 1 | 0 | 0 |
| `retro`: `:23639`, `:23810`, shared | 0 | 47 | 1 admission abandoned | 1 |
| `src/lib/containment.ts:1790` | 0 | 34 | 0 | 0 |
| `src/run-task.ts:40558` | 0 | 15 | 1 fleet hold | 0 |
| Run-less `sweep-fix` starts (head rehome, see above) | 0 | 6 | 4 fleet hold | 0 |
| `src/run-task.ts:40334`, `:35849`, `:41734` | 0 | 0 each | 0 | 0 |
| `onboard-recon`, `typed-judgment`, `head-rehome`, `flight-judge`, `specialist`, `ruling-judge` | 0 | 0 each | 0 | 0 |
| `feedback-judge`, `serve-feedback`, `inbox-response`, `inbox-gardener`, `model-adoption`, `spike` | 0 | 0 each | 0 | 0 |
| `src/lib/worker.ts:3314`, `:3624`, `:3693`, `:3842` | not supplied | not supplied | not supplied | not supplied |

The self-calls' rows are not supplied separately: a receipt row names the lane of the wrapper
outside `spawnWorker`, so their starts are inside the originating caller's counts above.

The rows with a `<lane>-…` stand-in run id total 9,536 attempts. Receipt identities add 1,409
(176 + 890 + 278 + 64 + 1).

## Synthesized run ids

A run-less start is given a different id in different places.

### `<lane>-<assignmentId>` or `<lane>-unassigned`

Written by `benchmarkNonDispatchSpawn` (`src/lib/benchmark-run.ts:978`) when neither the arguments
nor a receipt identity has a run id. `ledgerNonDispatchAssignment` (`src/run-task.ts:10153`) has
the same `<lane>-<assignmentId>` fallback. Its only installer is `buildInboxDraftSpawnArgs`, and
each caller of that builder found here overrides the observer with `undefined`.

`-unassigned` is shared by every start in a lane that never got an assignment, so a reader that
groups by run id merges them.

| Reader that joins or groups on `run_id` | What a stand-in does there |
|---|---|
| `src/lib/usage-telemetry.ts:437` | finds the run's earlier `worker.assignment` and counts assignments per run |
| `src/lib/usage-telemetry.ts:355` | does the same for runs whose assignment carries routing markers |
| `src/lib/usage-telemetry.ts:372` | joins a `verdict` to a marked run; stand-ins have none, so the run gets no outcome |
| `src/lib/repo-dashboard-route.ts:293`, `:339` | drops other cost rows of a run that has a `worker.attempt` |
| `src/lib/work-integrity.ts:168`, `:250` | groups assignments by run to attribute later rows |
| `src/lib/analytics-timeseries.ts:202`, `src/lib/analytics-route.ts:1018` | enters the assigned-run set; consulted for `verdict` rows only, which stand-ins lack |
| `src/lib/analytics-route.ts:1362`, `:1364` | looks up the `run.start` class, risk and type; none, so the type reads `unknown` |
| `src/lib/cash-trial.ts:192`, `:212`, `:260` | counts the assignment; finds no `verdict` or `pr.merged`, so no run, PR or merge |
| `src/lib/field-trials-cohorts.ts:92` | requires an assignment and its attempt to carry the same run id; `<lane>-<assignmentId>` does |
| `src/lib/field-trials-flow.ts:866`, `:982` | counts distinct run ids as retries, and keys guardrail rounds by host, task and run |
| `src/lib/benchmark-verified-outcome.ts:131` | looks the run up in the task's case file; a lane name is not a plan task |
| `src/lib/benchmark-cohort.ts:1023` | counts each stand-in as a run (`runsWithId`, `eventsPerRun`) |
| `src/lib/quiet-worker-watchdog.ts:75` | pairs `worker.state` rows with assignments by run |
| `src/lib/gardener-spend.ts:104` | puts the run id in a duplicate-row signature for gardener rows |
| `src/lib/flow-snapshot.ts:240` | puts the run id in an event's de-duplication key |
| `src/lib/ledger-projector.ts:260` | keeps the newest time per task and run; the task is the lane name |
| `src/lib/evidence-coverage-gardener.ts:176` | joins to `run.start`; never matches |
| `src/lib/task-case-file.ts:224`, `:313` | keeps only rows owned by a plan task's run, which a stand-in is not |
| `src/lib/cost-anomaly.ts:406` | groups by run, then skips groups with no `run.start` |
| `src/lib/benchmark-run.ts:1083` (`unreceiptedAssignments`) | is asked for real run ids only, so this orphan path does not receipt a run-less worker |

This list comes from a text search of `src` for run id uses in files that read worker rows. A
reader that takes the id through a renamed field could be missing from it.

### Receipt identities

These name the receipt rows only; the worker still starts with no run id.

| Id | Written at |
|---|---|
| `escalation-summary-<task>-<digest>` | `src/lib/escalate.ts:1089` |
| `issue-revalidation-<issue>-<digest>` | `src/lib/issue-revalidation-garden.ts:1780` |
| `verify-human-…` | `src/lib/verify-human-judge.ts:497` |
| `machine-judge-<ms>` | `src/run-task.ts:37864` |
| `inbox-gardener-<digest>` | `src/lib/inbox-gardener-runtime.ts:35` |
| `model-adoption-probe-<model>` | `src/lib/model-adoption-gardener.ts:494` |

The readers in the table above see these ids too. One join does real work:
`repo-dashboard-route.ts:339` uses the shared id to avoid adding a `machine_judge.attempt_spend`
or `issue_revalidation.attempt_spend` row on top of the same run's `worker.attempt`.

### Placeholders inside `spawnWorker` and the adapters

| Placeholder | Written at | Readers that join on it |
|---|---|---|
| `no-run` | `src/lib/worker.ts:2204`, the auction draw's `attempt` key | none as a `run_id` |
| `unattributed` | `src/lib/worker-tool-lineage.ts:323` (`worker.tool_lineage` rows) | none found in `src` |
| `unattributed` | `src/lib/worker-provider.ts:1355`, `:1448`, `:4408`, `:6629`, `:6828`, `:7835` | not traced |
| `unattributed` | `src/lib/routing-experiments.ts:374` | not traced |
| a random UUID | `src/lib/worker-home.ts:993`, the worker home directory name | not a ledger join |

With no run id, `spawnWorker` also records no flight signals (`src/lib/worker.ts:4759`).
