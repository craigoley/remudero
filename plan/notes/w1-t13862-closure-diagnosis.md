# W1-T13862 closure diagnosis (W1-T15561)

Read-only diagnosis of why PR #19769 closed without crediting W1-T13862, and whether its code
reached origin/main by another route. Measured against origin/main `3fe7acf389` on 2026-12-10.

## Verdict

PR #19769 was closed unmerged. Its code did not reach origin/main: its head is not an ancestor.
The feature reached origin/main as a REBUILD, task W1-T13904, PR #20110. No merged PR carries
`Remudero-Task: W1-T13862`, so W1-T13862 was never credited. That is the sweep's closure
design working as built, not a revert.

## 1. PR #19769: state, closing comment, head sha

- Head sha: `32adc5ad94e043619252c68a9f202daa4684e7c5` (`fix(spend): anchor review lane matching
  and correct the cache fixture`, 2026-11-20). `git ls-remote origin refs/pull/19769/head`
  returns exactly that sha. The run branch `run-W1-T13862-1795126442000` is no longer on origin.
- Earlier commit on the same branch: `40d7e1634d`, the CI-red head recorded in the W1-T13916
  record (coverage-shard 12/12, run 44631962397).
- LIVE READ gh pr view 19769 on 2026-12-21T10:09:15.625Z, run by the harness:

  ```sh
  gh pr view 19769 --repo craigoley/remudero --json number,title,state,headRefName,baseRefName,createdAt,closedAt,mergedAt,mergeCommit
  ```

  GitHub returned `state: CLOSED`, `closedAt: 2026-11-20T01:59:27Z`, `mergedAt: null`,
  and `mergeCommit: null`. The closing comment and the reason stated in it remain unmeasured
  because the query omitted `comments`.
- Git and task-record evidence for the closure and rebuild:
  - `git ls-remote origin 'refs/pull/19769/*'` lists only `head`. There is no `merge` ref.
  - origin/main commit `b23b265754` (#21051) says W1-T13904 "asked about #19769 ... closed
    unmerged and their work merged as #20110".
  - The W1-T13904 record says why: "REBUILD of W1-T13862, filed by the sweep (W1-T12709) from
    pull/19769 at 32adc5ad94: the design hold covers 1 red checks and no criterion; a red check
    cannot leave the task, so the pull request is closed and rebuilt as a held task."
- Why it needed the hold: the red check was the W1-T13853 compile-cache expectation in
  `test/a-static-author-admits-its-nested-checks-once.test.ts`. That file was outside
  W1-T13862's `files:`, and the acceptance author gate refused the fix inside the PR as
  `canonical-task-scope-exceeded` (W1-T13916 record). The PR's `needs_input` said: "The fixture
  correction must land separately before this branch can satisfy both the merge-base scope gate
  and the coverage check."

## 2. Ancestry and revert check

```
$ git merge-base --is-ancestor 32adc5ad94e043619252c68a9f202daa4684e7c5 origin/main; echo $?
1
```

Exit 1: the head is NOT an ancestor of origin/main. `git merge-base --is-ancestor` also
excludes the squash route, because the repo squash-merges every PR and the PR was never merged.

```
$ git log origin/main --oneline --grep=W1-T13862 --grep=19769
b23b265754 chore(plan): mark W1-T13904, W1-T13911 and W1-T12526 merged (#21051)
1ee8b2fdae chore(plan): move 14 tasks to the ops catalog (#20962)
67b3951156 feat(spend): record paid spend per merged pr once a utc day, by lane (W1-T13904) (#20110)
675ffa8c82 fix(test): the static-admission test expects the cache its probes enable (W1-T13916) (#19834)
8437ee4e16 docs(plan): file a daily paid spend per merged pr row and three cuts to repeated spend (#19753)
```

None of the five is a squash of #19769 and none is a revert. Each only mentions the task or the
PR: the filing (#19753), the fixture fix (#19834), the rebuild (#20110), the plan move (#20962)
and the status fix (#21051). Revert commit: none exists.

## 3. First commit that put src/lib/spend-per-merged.ts on origin/main

`git log origin/main --diff-filter=A -- src/lib/spend-per-merged.ts` returns one commit:
`67b3951156bb556c3e5b0fdcf4fda8dd0ab6883a`, 2026-11-22, PR #20110,
`feat(spend): record paid spend per merged pr once a utc day, by lane (W1-T13904)`, trailer
`Remudero-Task: W1-T13904`. Its body says: "This rebuilds W1-T13862 (#19769) inside its own
files. The fixture correction that #19769 also carried landed as W1-T13916 (#19834)."

The code is a rebuild, not a copy. `git diff --stat 32adc5ad94 67b3951156` over the five
task files shows 473 insertions and 70 deletions, and #20110 adds two follow-up fix commits
(receipts counted once, full daily history, state path not a directory). The fixture correction
went in first as `675ffa8c82` (#19834, W1-T13916), which unblocked the rebuild's scope gate.

## 4. Commit that removed the W1-T13862 plan record

The record existed. It was filed by `8437ee4e16` (#19753, 2026-11-19) as
`plan/tasks.d/W1-T13862-paid-spend-per-merged-pr-is-recorded-daily.yaml`, with `status: queued`.
`git log --diff-filter=D -- 'plan/tasks.d/W1-T13862*'` shows it was deleted by `1ee8b2fdae`
(#20962, 2026-11-26, `chore(plan): move 14 tasks to the ops catalog`). That was a move, not a
discard: the commit carries `Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a66... W1-T13862
... blob=6ab4ea64924584faefea5c03c76566fce74c3788`. The ops catalog holds it byte for byte, so it is
`status: queued`; no commit in this repo ever marked W1-T13862 merged or superseded (the ops catalog itself was not read).

`git ls-tree -r origin/main --name-only` finds no W1-T13862 file in plan/. The remaining
W1-T13862 text in plan/ is the six proof strings and the rationale of the W1-T13904 record, and
the W1-T13916 record.

## 5. Disposition recommended for W1-T13904

W1-T13904's shard on origin/main is already settled, so no action on it:

- `status: merged`, set by `b23b265754` (#21051).
- The `needs_input` that asked about #19769 was dropped by that same commit. The premise that it
  "still asks about #19769" no longer holds at origin/main `3fe7acf389`.
- Its code is on main from #20110, and the rebuild is the credited route.

Recommendation: leave W1-T13904 as it is, merged, with no reopen and no further rebuild. The
open item is W1-T13862 itself: the ops catalog still holds it `queued`, so a selector could offer
it again and build the feature a second time. A separate task, filed by the Architect, should mark
the ops-catalog W1-T13862 record superseded by W1-T13904 (#20110), or the plan should credit
sweep-rebuilt tasks through the rebuild's `Remudero-Task` trailer. This note does neither.

## Method and limits

The 2026-12-10 diagnosis used Git and `git ls-remote` after the GitHub read cooldown hook
refused its reads. The 2026-12-21 harness read supplied the close state and timestamp (section 1).

This task changed no plan record or source file.
