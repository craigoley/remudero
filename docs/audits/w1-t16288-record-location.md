# W1-T16288 task record location

The W1-T16288 record is in the private ops catalog. An authenticated GitHub
connector read verified the record in the lowercase shard
`plan/tasks.d/w1-t16288-selector-shadow-miss.yaml` at
`craigoley/remudero-ops@6a30ee93da9ca5a6ec69a18fa1fa8e43c9048557`, blob
`41b21cd85a59605f80886bfde28b7dada2c70ddf`. The shard contains the task ID,
design, and three acceptance criteria. At the same commit the ops monolith
`plan/tasks.yaml` contains `[]`.
[Pinned ops shard](https://github.com/craigoley/remudero-ops/blob/6a30ee93da9ca5a6ec69a18fa1fa8e43c9048557/plan/tasks.d/w1-t16288-selector-shadow-miss.yaml)

## Public checkout

Checkout `HEAD` and the local `origin/main` both resolved to
`6e4f1940f1b7d4da518e70a40f96327e8d314820`. A case-insensitive literal ID
search returned an empty public-plan result. The same search for `Remudero`
returned at least one match on each of the five public surfaces.

| Surface | Result |
| --- | --- |
| `plan/tasks.yaml` | No ID match. |
| `plan/tasks.d/` | No ID match in file contents or among the 5,350 tracked paths under the shard directory. |
| `MASTER-PLAN.md` | No ID match. |
| `DECISIONS.md` | No ID match. |
| `LEARNINGS.md` | No ID match. |
| `git log -S W1-T16288 HEAD` limited to those five surfaces | No commits changed the ID's occurrence count. |
| `git log -S W1-T16288 HEAD` across the checkout history | One commit, `d4ac0b5bd4d7028a7804807f4f29a66d3e68f055` ([#22356](https://github.com/craigoley/remudero/pull/22356)), added the three test titles. |

The three public content matches are test titles in
[`test/the-affected-suite-selector-runs-in-shadow.test.ts`](../../test/the-affected-suite-selector-runs-in-shadow.test.ts).
They contain no task design or acceptance criteria. This note derives neither
from the titles.

## Production catalog reader

One worker-side call to `readOpsCatalogSnapshotAsync` in
[`src/lib/ops-catalog-source.ts`](../../src/lib/ops-catalog-source.ts) used its
production GET-only adapter with an unauthenticated HTTP executor. The reader
returned this exact result.

```json
{"outcome":"unreadable","refusalStage":"repository_identity","counts":{"treeEntries":0,"shards":0,"bytes":0,"passes":0,"fetchedObjects":[],"cachedObjects":0},"httpStatusClass":"4xx"}
```

Recon had recorded this exact result from the same reader with its CLI
executor and without host credential configuration.

```json
{"outcome":"unreadable","refusalStage":"repository_identity","counts":{"treeEntries":0,"shards":0,"bytes":0,"passes":0,"fetchedObjects":[],"cachedObjects":0},"httpStatusClass":"transport"}
```

Both calls stopped at repository identity, before the reader inspected the
catalog tree. The authenticated connector blob read establishes the location.

## What an implement worker is told

[W1-T2631](../../plan/tasks.d/W1-T2631-an-unresolvable-task-record-pointer-renders-nothing-at-all-so-a-spec-bli.yaml)
describes the historical implement-side failure. When the record resolver
provided no worker-visible path, `taskRecordContextLine` returned an empty
string. A worker given only the ID received neither the specification nor a
notice that it was missing.

W1-T15536 changed that fallback to an explicit absence notice
([#22010](https://github.com/craigoley/remudero/pull/22010)). At the measured
checkout, [`renderTaskRecordContext`](../../src/lib/task-record-context.ts)
emits that notice when the record path and inline contract are both missing.
It renders the contract inline when the dispatcher supplies one from the ops
catalog. The original W1-T16288 dispatch prompt was unverified.
