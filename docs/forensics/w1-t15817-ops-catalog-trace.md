# Ops catalog trace for W1-T15817

The W1-T15817 task record was **found** in the private `craigoley/remudero-ops` catalog.

- Catalog commit read was `f408a3dd5087bd6160afe16714f6b7b5df16f56e`. The catalog's `origin/main` resolved to `refs/heads/main` at that commit before and after the pinned reads.
- Reader outcome was `ok` for the targeted trace.
- Shard path is `plan/tasks.d/W1-T15817-a-runs-token-spend-is-attributed-to-named-waste-patterns.yaml`.
- Blob SHA is `a99d8d03cac781a36d2e627a052ff946bab60d65`.

## Search at the pinned commit

1. Followed the authenticated GitHub Git API ref, commit and tree paths used by [the ops catalog reader](../../src/lib/ops-catalog-source.ts). The `plan/tasks.d/` tree was complete and listed 3,719 YAML shards. Filtering shard filenames for the exact `W1-T15817-` prefix returned one candidate.
2. Read that candidate by its blob SHA. Ran `readOpsRecordAsOf` against the authenticated GET responses, including the commit lookup, and confirmed the shard parsed as a record for `W1-T15817`. Its first line matched the exact ID-line search, `/^\s*-\s+id:\s+W1-T15817\s*$/` applied to each line.
3. Read `plan/tasks.yaml` by its blob SHA, `fe51488c7066f6687ef680d6bfaa4f7768ef205c`, from the same plan tree. The bytes matched the SHA and parsed as an empty list (`[]`). The same ID-line search returned zero matches there.

A completed `ok` read with no record in either location would support `absent-from-catalog-main`. An `auth_missing`, `unreadable`, or `ref_moved` outcome would yield `unread`.
