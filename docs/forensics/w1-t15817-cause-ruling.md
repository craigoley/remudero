# Why W1-T15817 has no public plan shard

Cause class: **`ops-filed-and-merged`**. The W1-T15817 shard is on the private ops catalog's
`main`, and the merged public PR is credited to the task by its trailer. The
`NEVER-MERGED` label is **correct** in the sense its section defines: it is about the public
shard, not the pull request.

## Evidence for the cause

- **Catalog.** [`docs/forensics/w1-t15817-ops-catalog-trace.md`](w1-t15817-ops-catalog-trace.md)
  records an `ok` read of `craigoley/remudero-ops` at
  `f408a3dd5087bd6160afe16714f6b7b5df16f56e`, which was that catalog's `main` before and after
  the reads. It found the shard at
  `plan/tasks.d/W1-T15817-a-runs-token-spend-is-attributed-to-named-waste-patterns.yaml`.
- **Pull request.** [`docs/forensics/w1-t15817-pr-api-trace.md`](w1-t15817-pr-api-trace.md)
  records that PR #21921 merged on 2026-12-09 as `857476726a71f49bd4c17e835a508e6baa20851e`.
  Its body and both commits carry `Remudero-Task: W1-T15817`. Its three changed files are two
  source files and one test, with no plan shard.

The catalog trace reached an `ok` read, so the cause is not left `unread`. Had that read ended
`auth_missing`, `unreadable` or `ref_moved`, the cause would be `unread`, not absent.

## Ruling on the label

The `NEVER-MERGED` label in [`docs/ORIENTATION.md`](../ORIENTATION.md) is **correct**.

Its section, "W1-T15817 history", defines the label as: no commit in the available non-shallow
history added a `plan/tasks.d/W1-T15817*` shard, including the history of `origin/main`. The
section records empty history searches, with positive controls that found other plan records.
The PR API trace also found no W1-T15817 reference or shard filename under the public
`plan/tasks.d/` at `origin/main` `7163d787f421abffcf04bba7b2bd1b990a366972`.

The label does not mean that the task's work never merged: PR #21921 did. The section also
left the filing location unsettled. The catalog trace now supplies it: the private ops catalog.

The section is no longer in the current `docs/ORIENTATION.md`. Commit `2f825e3827` (#22573)
added it and the regeneration in `8e5c70061e` (#22829) removed it. This ruling reads the text
as added.

## Limits

- The history claim covers only the refs available when the section was written. It cannot
  show what an unpublished or deleted ref once held.
- Neither trace dates the shard's first appearance in the ops catalog.
