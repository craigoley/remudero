# PR #21921 and the W1-T15817 filing record

The pull request body and both PR commits carry the exact task ID in the W1-T15817 ops filing. Neither PR commit names a plan shard path.

## Pull request metadata

GitHub returned these fields on 2026-12-23. [GET pulls/21921](https://api.github.com/repos/craigoley/remudero/pulls/21921)

| Field | API value |
| --- | --- |
| `state` | `closed` |
| `merged` | `true` |
| `merged_at` | `2026-12-09T02:07:38Z` |
| `merge_commit_sha` | `857476726a71f49bd4c17e835a508e6baa20851e` |
| `base.ref` | `main` |
| `head.ref` | `run-W1-T15817-1796772415337` |
| `head.sha` | `06051c41f83d5624ee401105e8aa4c3f383e0185` |

## Exact task trailers

The PR metadata reports two commits. The commits endpoint returned both, including the merge of `main` into the checkpoint branch at the PR head. [GET pulls/21921/commits](https://api.github.com/repos/craigoley/remudero/pulls/21921/commits)

| Source | Trailer as stored |
| --- | --- |
| PR body | `Remudero-Task: W1-T15817` |
| `2832253309458a2e5e7db6ee7cdda4d04251e3b9` commit message | `Remudero-Task: W1-T15817` |
| `06051c41f83d5624ee401105e8aa4c3f383e0185` commit message | `Remudero-Task: W1-T15817` |

All three trailers match the filing's first line, `- id: W1-T15817`. The `remudero-ops` shard returned the same record at pinned revision `f408a3dd5087bd6160afe16714f6b7b5df16f56e` and on the catalog's `main`. [Pinned filing record](https://github.com/craigoley/remudero-ops/blob/f408a3dd5087bd6160afe16714f6b7b5df16f56e/plan/tasks.d/W1-T15817-a-runs-token-spend-is-attributed-to-named-waste-patterns.yaml#L1)

In the public `remudero` repository, a search of all 5,350 tracked files under `plan/tasks.d/` on `origin/main` at `7163d787f421abffcf04bba7b2bd1b990a366972` found no `W1-T15817` reference or shard filename. The same search found the `W1-T10000` control in a shard's ID line and filename.

## Changed files and shard paths

The PR files endpoint returned three entries, matching the PR metadata's `changed_files` count. [GET pulls/21921/files](https://api.github.com/repos/craigoley/remudero/pulls/21921/files)

| Status | Path |
| --- | --- |
| `modified` | `src/lib/digest.ts` |
| `added` | `src/lib/token-waste.ts` |
| `added` | `test/inbox/a-runs-token-spend-is-attributed-to-named-waste-patterns.test.ts` |

Neither PR commit message mentions a `plan/tasks.d/` path. The per-commit file lists also contain zero shard paths. The checkpoint commit lists the three files above, and the head merge lists four files under `plan/feedback/`. [Checkpoint commit API](https://api.github.com/repos/craigoley/remudero/commits/2832253309458a2e5e7db6ee7cdda4d04251e3b9), [Head commit API](https://api.github.com/repos/craigoley/remudero/commits/06051c41f83d5624ee401105e8aa4c3f383e0185)
