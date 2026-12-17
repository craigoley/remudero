# Mount exploration resumed after the loader fix

The ledger extract records 16 explorations after the loader fix, 14 from the run child. Strip-only errors ceased, and five sweep timeouts followed.

## What the ledger records

The extract covers 2026-10-18 02:34:00.057 UTC inclusive through
2026-12-17 02:34:00.057 UTC exclusive. Its coverage summary reports one live
file, zero plain rotations, 401 gzip rotations and five unread archives. The
981 parsed rows match the extraction totals for both selected steps, with the
newest selected row at 2026-12-16 22:45:02.998 UTC. The extract selected only
`mount.exploration` and `mount.exploration.error`; the unread archive list and
coverage totals apply to those steps, not to `run.start`.

W1-T13791 (#19652, `4ad987edaf`, 2026-11-19 18:42:13 UTC) replaced the run
child's plain import with the tsx-backed `loadMountHeadroomCells`.
The recommender adopted that loader separately (#20487, `6063956e7d`,
2026-11-23 13:56:52 UTC). The table uses the first commit timestamp as the
cutoff. All 16 successes and all five timeouts also follow the second commit.

| Ledger step and outcome | Before #19652 | From #19652 through the window end |
| --- | ---: | ---: |
| `mount.exploration.error`, strip-only loader error | 960 | 0 |
| `mount.exploration.error`, sweep-child timeout | 0 | 5 |
| `mount.exploration` | 0 | 16 |

The last strip-only error was on November 19 at 17:17:32.827 UTC. The first
exploration was on November 25 at 08:57:22.450 UTC. The cell counts below use
distinct runs grouped by recorded cell and actor.

| Task type | Risk | Class | Cell | Run child | Daemon | Total |
| --- | --- | --- | --- | ---: | ---: | ---: |
| implement | low | src | `implement::low::src` | 12 | 2 | 14 |
| implement | low | docs | `implement::low::docs` | 2 | 0 | 2 |

These are successful exploration decisions recorded before the worker spawn.
All five post-fix errors came from the run child. The error step carries a
reason but lacks task type, risk, class and cell. It cannot supply a count of
implement runs that timed out by cell. The export selects only the two steps
in the first table. Its archive coverage applies to those steps and cannot
establish the size of the implement dispatch population.

## The dispatch decision

`runTaskBody` gets the current mount and routing class from `resolveRunMounts`,
passes the plan task's type and risk and the providers enabled by config, and
loads the sweep cells and mounts table through its production dependencies.
The routing `task_class` supplies the exploration key even when the selected
`mount_class` differs. `resolveMountExplorationDispatch` skips `loadCells` for
high-risk tasks, passes an empty cell array, and still calls `exploreMount`
after loading the mounts table. A load or decision exception logs
`mount.exploration.error` and preserves the current mount and config. An
ordinary refusal also preserves them and emits no exploration row. The
exploration branch logs `mount.exploration` and returns the selected mount and
config. [Dispatch caller](../../src/cli/commands/run-task-verb.ts)

The table lists the guards in `exploreMount` in execution order.

| Refusal | Source condition |
| --- | --- |
| `invalid-policy` | The effective `policy.fraction` is outside `(0, 1]`. The production caller supplies no override, so `MOUNT_EXPLORATION_POLICY` provides a valid fraction of 0.05. |
| `excluded-risk` | `input.risk === "high"` refuses high-risk work before cell lookup. |
| `excluded-lane` | `EXCLUDED_LANES` rejects the `architect` and `judge` task types. An `implement` task passes this guard. |
| `missing-cell` | `cellKeyOf` builds `taskType::risk::taskClass`, and `input.cells.find` cannot find that key in the sweep. |
| `unmatched-arms` | Fewer than two arms remain after `armSummary` recognizes the worker provider and the `enabledProviders` filter admits it. |
| `on-policy-arm-missing` | No arm passes `armMatchesCurrentMount` for the current effort and model or capability mapping. `bySampleThenKey` selects among matching arms by descending sample count, then arm key. |
| `runner-up-unavailable` | After excluding the on-policy arm and sorting with `bySampleThenKey`, no candidate survives `expressArm`. A Claude model must exist in the tier table, a Codex arm must map to a capability and a Claude-side requested model, and `atOrBelowCurrentMount` enforces the tier and applicable capability-rank ceilings. |
| `outside-fraction` | The sample falls outside `[0, 0.05)` at the production default. `stableUnit` hashes the run, task, cell and both selected arm keys into a deterministic unit value. |

Every recorded success passed all eight guards. Each records a 0.05 fraction
and a sample in the admitted interval.
[Decision, sampler and ledger fields](../../src/lib/mount-exploration.ts)

## Expected explorations and proposed follow-up

The expected explorations for this window cannot be stated as a numeric fleet
count from the supplied extract. Its `steps` selection contains no `run.start`
rows, so the distinct implement-start count by risk, class and cell is
unavailable. The numeric observation is 16 recorded explorations: 14
run-child and two daemon rows, all for low-risk implement cells (`src`: 12
run-child and two daemon; `docs`: two run-child). That observed outcome count
is not the expected count for the dispatched implement population.

The numeric expectation for a cohort is 0.05 times its sampler-admitted start
count. The risk refusal admits exactly zero high-risk starts to sampling;
implement starts pass the excluded-lane refusal. The extract does not state
how many high-risk starts there were, nor how many low-risk starts passed the
cell, arm and current-mount guards. Therefore the numeric risk-only ceiling
and the cohort expectation cannot be evaluated. The five unread archives
also mean source coverage is incomplete for the two selected steps. Ordinary
refusals do not emit an exploration row, so the 16 successes cannot supply
either missing denominator.

The finding class is an absent dispatch denominator for an expected-count
claim. The evidence check confirms 981 rows across the two selected steps and
no `run.start` step in the extract; this is a selection check, not a test of
the underlying fleet population. To resolve the criterion, an operator must
provide a same-window aggregate of distinct implement `run.start` runs by
risk, `task_class` and reconstructed cell, plus dispatch-time inputs to count
sampler admissions. Without those inputs, the only branch-level zero that can
be stated is the designed high-risk exclusion; no fleet refusal branch can
be identified as admitting no runs.
