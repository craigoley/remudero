# Mount exploration resumed after the loader fix

The ledger extract records 16 explorations after the loader fix, 14 from the run child. Strip-only errors ceased, and five sweep timeouts followed.

## What the ledger records

The extract covers 2026-10-18 02:34:00.057 UTC inclusive through
2026-12-17 02:34:00.057 UTC exclusive. Its coverage summary reports one live
file, zero plain rotations, 401 gzip rotations and five unread archives. The
981 parsed rows match the extraction totals for both selected steps, with the
newest selected row at 2026-12-16 22:45:02.998 UTC. A second read-only
pass over the same archives and the same window counted `run.start`, and it
returned the same 16 and 965 rows for the two exploration steps.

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
implement runs that timed out by cell. The size of the implement dispatch
population comes from `run.start`, counted in the last section.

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

The expected explorations are 22.9 for the implement runs started since the
loader fix, and 16 were recorded. `runTaskBody` writes one `run.start` row with
the task's type, risk and class. Counting distinct runs, so a resumed run counts
once, gives 3,279 implement starts in the window: 2,465 before #19652 and 814
from it. A start is admitted by the risk and lane guards when its risk is not
`high`, and 0.05 of admitted starts are sampled.

| Risk and class | Starts since #19652 | Expected at 0.05 | Recorded |
| --- | ---: | ---: | ---: |
| low, `src` | 284 | 14.2 | 14 |
| medium, `src` | 98 | 4.9 | 0 |
| low, `docs` | 52 | 2.6 | 2 |
| low, `plan-lint` | 21 | 1.1 | 0 |
| low, `design` | 2 | 0.1 | 0 |
| All admitted by risk | 457 | 22.9 | 16 |
| high, any class | 357 | 0 | 0 |

The share of starts those guards admit is 457 of 814, or 56%. Over the whole
60-day window it is 1,387 of 3,279, or 42%, which would give 69.4. That larger
figure was never reachable: 930 of those starts came before #19652, when the
loader failed, and the 960 strip-only errors above are from the same period.

These are expectations before the `missing-cell`, `unmatched-arms`,
`on-policy-arm-missing` and `runner-up-unavailable` guards, which leave no row
when they refuse. They can only lower the figure, as can the five timeouts and the
days before the fix was running: from the first recorded exploration on, 347
admitted starts give 17.4. The `run.start` count read the live file and all 404
rotations in the window, and none was unreadable.

**What refuses the runs.** No branch refuses every run any more. Before #19652 a
load error stopped every admitted start. Since then `excluded-risk` refuses the
357 high-risk starts by design, and the two low-risk cells with the most starts
explore at the sampled rate, so `outside-fraction` explains their other runs.

Medium-risk `src` is the exception. If all 98 starts had reached the sampler,
none would be picked with a chance of 0.95^98, or 0.7%. One of the four silent
guards therefore probably refuses that cell, and the ledger cannot say which.
Zero is within the sampling expectation for `plan-lint` (34%) and `design` (90%).

The proposed follow-up: write one `mount.exploration.refused` row, with the
refusal reason and cell, whenever a guard other than `excluded-risk`,
`excluded-lane` or `outside-fraction` refuses a dispatch. The next
medium-risk `src` run would then name its branch.
