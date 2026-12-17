# Mount exploration resumed after the loader fix

The ledger extract records 16 explorations after the loader fix, 14 from the run child. Strip-only errors ceased, and five sweep timeouts followed.

## What the ledger records

The extract covers 2026-10-18 01:32:55.435 UTC inclusive through
2026-12-17 01:32:55.435 UTC exclusive. Its coverage summary reports one live
file, zero plain rotations, 404 gzip rotations and zero unread archives. The
981 parsed rows match the extraction totals for both selected steps, with the
newest selected row at 2026-12-16 22:45:02.998 UTC.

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

The denominator is distinct `run.start` runs with `type == "implement"`
from the #19652 cutoff through the extract's exclusive end. `runTaskBody`
writes `type` and `risk` from the task and `task_class` from
`resolveRunMounts`. Group by those three fields to reconstruct `cellKeyOf`.
The start row precedes the exploration call and the `scopeWait` early return,
so the denominator can include runs that never call the resolver.

With `N` implement starts and `H` high-risk starts, the risk exclusion leaves
`N − H` potential sampler inputs. The lane exclusion removes zero from an
implement-only cohort. Let `A` count starts that actually reached `stableUnit`
after the caller's early return, input loading and the pre-sample guards.
Under a uniform-hash model, expected explorations are `0.05 × N × (A / N)`,
with a risk-only ceiling of `0.05 × (N − H)`. Each cell contributes `0.05`
times its own sampler-input count, including both exploration and
`outside-fraction` decisions.

The supplied extract has zero `run.start` rows by selection. It supplies
neither `N` nor `H`, and ordinary refusals leave no exploration row. The 16
successes directly contradict the zero-exploration premise. They confirm
that the low-risk `src` and `docs` cells reached and passed the sampler, but
their outcome-selected counts cannot establish a fleet admitted share or
point estimate.

The proposed follow-up is one operator-side aggregate for the same cutoff
and end time. Read the live and rotated ledger with `run.start` selected and
publish the distinct implement-start counts by risk, class and cell. For
each cohort, count starts that skipped the resolver and the first decision
for those that entered it using dispatch-time inputs where recoverable.
Report unknown outcomes as a count and use them to bound the admitted share.
If historical cell arms or other inputs are missing, carry the same
aggregate prospectively to measure sampler inputs and refusals directly.
