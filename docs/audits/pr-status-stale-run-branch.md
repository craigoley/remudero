# PR status of the stale run branch

Recon note for W1-T18234. Observed at origin/main `9cffcaa326`, 2026-12-23.

## PR-verdict

PR-verdict: **unknown (not verifiable in this run)**.

The GitHub read path was unavailable. `rmd gh -- pr list` was refused by the
180 s read cadence floor (W1-T3275), and the sandbox hides the `gh` credentials.
No PR state (open, closed or none) was read for any branch.

The task record names no branch, so "the stale run branch" is unidentified.
The two candidates that sit behind `origin/main` are listed below. For both,
`git log --oneline main..origin/<branch>` prints nothing.

| Branch | Tip | Commits ahead of main |
| --- | --- | --- |
| `origin/run-W1-T18429-1798043563481` | `6a0fcef877` (#23442) | 0 |
| `origin/run-W1-T18395-1798041622242` | `e65b4eff10` (#23462) | 0 |

Both tips are already contained in main. Neither carries unmerged work, so
there is nothing to rebase and nothing to redo.

## merge-or-close-reason

merge-or-close-reason: **not established**. A PR was not looked up. For the two
candidates, the git evidence shows the tips are reachable from main, which fits
a squash-merge or a fast-forward. It does not show whether a PR was merged,
closed or never opened.

## Next step

Run `gh pr list --state all --head <branch> --json number,state,mergedAt,closedAt`
for each candidate once the read floor allows it, then replace the two
**unknown** and **not established** values above.
