# PR status of the stale run branch

Recon note for W1-T18234, 2026-12-23. The stale branch is `run-W1-T13375-1795413854633`, an earlier build of W1-T13375.

## PR-verdict

PR-verdict: **none**. No pull request, open, closed or merged, was ever opened from this branch.

- `gh pr list --state all --head run-W1-T13375-1795413854633` returns nothing. The same query for the later branch
  `run-W1-T13375-1797083510644` returns #22104, so the query does find merged pull requests.
- A search of all pull requests for W1-T13375 finds only #22104.

## merge-or-close-reason

merge-or-close-reason: **no PR exists**, so there is none to merge or close. The branch stopped earlier, when its run
tried to open one.

| Time (UTC) | What happened | Source |
| --- | --- | --- |
| 2026-11-23 06:04 | The run starts. | fleet ledger |
| 2026-11-23 06:45:35 | The branch is pushed. Its one commit is `81452c0c80`. | GitHub branch activity |
| 2026-11-23 06:46:14 | The harness refuses to open the pull request (`pr.open_refused`): the proof of criterion 1 "did not pass against merge base". | fleet ledger |
| 2026-12-07 07:17 | The fleet deletes the branch. | GitHub branch activity |
| 2026-12-12 14:50 | A new build of W1-T13375 merges as #22104 (`7fd24e77e3`). | GitHub |

## Rebase or redo

Neither is needed: the redo has merged.

A rebase would not have fitted. The old commit changes a `flattenChildCoverage` that takes `removeChildDir` and
`createChildDirLink`, removes the folder and retries when that fails. Before #22104, main had already moved to a version
that swaps a link instead and has no such parameters. #22104 builds on that version: it scans the folder again until a
pass finds no new report, and fails loudly if reports still arrive after five passes.
