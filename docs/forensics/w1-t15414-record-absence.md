# W1-T15414 plan record provenance

**Cause class** — never reached origin/main of the public implementation repository.

**Worker base `e04e8582`** — the tree at
`e04e8582fa49f2a0bc9564e812e0a1801fc84047` contains neither a W1-T15414
declaration in `plan/tasks.yaml` nor a W1-T15414 record under `plan/tasks.d/`.
The checkpoint merged public main parent `bfe07362868c2984a4a2912fa9c0b49e1ef9d9ce`
at 12:25:25 UTC on 2026-12-08. That parent also lacks the record.

## Filing and implementation chronology

| Time (UTC) | Commit | Evidence |
| --- | --- | --- |
| 2026-11-30 15:08:49 | `61da4b788430947c61d4745588e6f68cb3815c41` | First addition of the W1-T15414 plan shard, on the ops filing branch. Its parent lacks the shard. |
| 2026-11-30 15:13:39 | `1daefed1237e0a173049cd9266e4bc76b0081dcd` | The filing PR merged the identical shard blob into ops main. The same blob is present in the ops main snapshot immediately before the worker checkpoint. |
| 2026-12-08 10:58:12 | `fe8b9e697c1762c323db9b9853b707c7e7d8c977` | The public worker checkpoint first added the [heartbeat test](../../test/infra/measure-host-wide-memory-high-and-available-ram-in-one-heartbeat.test.ts) and changed `scripts/fleet-heartbeat.sh`. The checkpoint is an ancestor of the worker base. |
| 2026-12-08 13:27:45 | `132909bac2430d6e1bd88c0ad7c9ef267523e4f3` | The heartbeat and test landed on public main. The merged PR touched those two files. [Public PR #21906](https://github.com/craigoley/remudero/pull/21906) |
| 2026-12-08 14:46:59 | `f923c398985e5a97b02af8619935a73bbe050e04` | Ops main updated the shard's status to `merged`. It remains under its original ID. |

## History checks

The public search used all locally available refs. `git log --all --full-history`
over `plan/tasks.yaml` and `plan/tasks.d/` found no change matching the ID or
the slug `measure-host-wide-memory-high-and-available-ram-in-one-heartbeat`.
The equivalent shard search found the W1-T11114 removal at
`5c0bd3abbb27be2f4b9c720ceefa40462060d133`. `git log --all --full-history -S
'W1-T15414' -- plan/ scripts/fleet-heartbeat.sh` found the two public heartbeat
changes above and zero plan changes. At the worker base, the same plan paths
contained W1-T243 in the monolith and W1-T6153 in a shard.

The public `origin/main` inspected on 2026-12-16 was
`b627c437b40797183afc156e47e40befb127ee64`, which matched the advertised remote
tip at lookup. The ops search covered its own local refs and checked the
first-parent history of ops `origin/main`
(`92d356a17cb9ecdd3dc1079cfcee6d8f58b1427c`). The shard exists in that snapshot.
Its additions in the filing branch and ops main account for the record's
presence in the planner's catalog before the worker checkpoint.

## What W1-T16445 would have recorded

The proposed marker would have emitted `task_record_in_base: absent` for this
worker base. The [ops snapshot reader](../../src/lib/ops-catalog-source.ts)
labels shard blobs `tasks.d/<name>`. The [runner](../../src/cli/commands/run-task-verb.ts)
can compose the ops plan into its dispatch context, and `taskRecordPath()`
returns the selected task's `sourcePath` from that context. The prompt keeps
the relative path, which can therefore name a shard in the ops catalog. The
marker described by W1-T16445 checks the path under the worker's own tree.
Both the catalog-relative pointer and the public plan's corresponding shard
path are absent in `e04e8582`. That marker would have measured the missing
worker file while the planner could still read the task contract.
