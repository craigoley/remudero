# W1-T16399 task record location

W1-T16399’s authoritative record is in the ops catalog. Its acceptance criteria
are held in the record’s `acceptance` field.

## Public catalog search

```sh
git grep -n -e W1-T16399 -e w1-t16399 a722a3aa759863b6fb6cdd1b089ce2c44ecf163f -- plan/tasks.yaml plan/tasks.d/
git grep -n -e W1-T16399 -e w1-t16399 origin/main -- plan/tasks.yaml plan/tasks.d/
```

Both searches exited 1 with no matches. The local `origin/main` resolved to
`c6b001e22460ec4c8f0df0a032db38e302eb26a1` when inspected. A control search
found the W1-T2631 declaration at both revisions. The explicit Git paths
cover the public monolith and shards, even though `.rgignore` excludes
`plan/tasks.d/` from root-level `rg` searches.

## Catalog lookup

[`findTaskInCatalogs`](../../src/lib/task-lookup.ts) returned `found` with
`catalog: ops` using the public `byId` map from the pinned public head and
a snapshot built from the committed record in the local ops catalog. The
returned task held three acceptance criteria. This was a local snapshot read.
An unreadable ops read without a retained hit leaves the record’s existence
unresolved.

W1-T2631 owns the worker-facing empty-pointer defect. This lookup filed no
duplicate task.
