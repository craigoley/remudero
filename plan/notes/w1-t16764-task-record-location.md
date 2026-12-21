# W1-T16764 task record location

record-location: `craigoley/remudero-ops`, `plan/tasks.d/W1-T16764-worker-home-tests-pin-the-platform-whose-store-shape-they-assert.yaml`, at commit `25d9ad8825b46d1c791a82c77db091d8641a4b71`.

The record exists in the separate ops catalog. Its absence from this code worktree
does not establish that it has not landed. The verified record blob is
`97c67b14c7da0662878e8ba1e8da8fd928917c63`, whose first line is `- id: W1-T16764`.
This note records location evidence without copying the private task fields.

## Sources checked

The lookup follows **Looking up a task ID** in `docs/operator-guide.md`:
search the committed public monolith and shards first, then the separate ops
catalog at a pinned commit, matching the original task ID.

- Public repository: `craigoley/remudero`, code HEAD and local `origin/main` both
  `2b9974e8bd5df69028e2009545cdd1c48add1112`. Searching `plan/tasks.yaml` and
  all 5,350 tracked `plan/tasks.d/` shards for the exact W1-T16764 ID found no
  record. The positive control `- id: NEW-1A` matched its shard in the same tree.
- Ops repository: `craigoley/remudero-ops`, read from the available checkout at
  `/home/node/Remudero/repos/remudero-ops`. At the pinned commit above, the same
  exact-ID search across `plan/tasks.yaml` and `plan/tasks.d/` found the canonical
  shard. Local Git object lookup outcome: **ok**; this is not a live configured
  ops-reader/API outcome.

The following read-only commands reproduce the ops match and blob identity
(run with the ops checkout as the working directory):

```sh
git grep -n 'id: W1-T16764$' 25d9ad8825b46d1c791a82c77db091d8641a4b71 -- plan/tasks.yaml plan/tasks.d
git rev-parse 25d9ad8825b46d1c791a82c77db091d8641a4b71:plan/tasks.d/W1-T16764-worker-home-tests-pin-the-platform-whose-store-shape-they-assert.yaml
```

## Why the worktree path is missing

At the code commit above, `readPass` in `src/lib/ops-catalog-source.ts` reads
the pinned ops commit's root tree, enters `plan`, and then reads `tasks.yaml`
and the `tasks.d` subtree. When it constructs the in-memory blob list, it labels
each shard `tasks.d/${e.path}`. That label is relative to the catalog's plan
directory; it is not a promise that a file exists at that path in the worker's
code checkout. The reader loads blob text, rather than mounting the ops repository
into that checkout. Adding `plan/` to the label alone would still address the
wrong repository here.

P68's R126 entry records W1-T16764's missing-path report. The public miss and
the pinned ops match explain that report as a catalog/worktree location mismatch.
P68's R127 finding links back to this note; locating this record does not resolve
the broader proposal about making task records available to workers.

## Evidence limits

The pinned ops commit proves the record's location in that catalog snapshot.
The precise catalog revision supplied to W1-T16764's original run remains
unverified; this lookup does not reconstruct that run's inputs. Live GitHub merge
state was not checked, and no merge conclusion is drawn from a shard status or
local history. The public absence finding applies to the named local Git tree.
