# Worktree base cut window: how often a dispatched worktree started behind origin/main

Recon only. No source change, no task filed.

## Question

A follow-up harvest asked a worker to rebase its worktree onto origin/main before implementing, because the branch cut was stale.
Rebase is a harness git effect, not a worker action, so the answer has to come from the creation path.
This note measures how often a worktree started behind origin/main and whether the creation-time guard saw it.

## Method and corpus

Source: the host ledger rows for steps `worktree.add`, `worktree.stale_base` and `worktree.base_uncheckable`.
Window: 2026-12-12T22:46:26Z (inclusive) to 2026-12-26T22:46:26Z (exclusive), 14 days. Newest row: 2026-12-26T22:38:05Z.
Coverage: 1 live ledger and 275 gzip archives read, 0 unread archives.
Positive control: all three steps returned rows, so the query saw its corpus.

## (a) Counts over the 14-day window

| Step | Rows |
| --- | --- |
| `worktree.add` | 4887 |
| `worktree.stale_base` | 1 |
| `worktree.base_uncheckable` | 3 |

`worktree.add` rows by lane: daemon 1607, run-task 1364, approve 1234, triage 609, retro 51, main-repair 18, inbox-bakeoff 2, no lane 2.
The 4887 rows cover 3770 distinct run ids. 1032 run ids carry more than one row, so rows are creations, not runs.

The single `worktree.stale_base` refusal:

- 2026-12-26T16:59:54Z, task W1-T18707, run `W1-T18707-1798304312956`, host 7bdebea6fb1c, lane run-task.
- `base` 752a3719e3…, `remote_head` 1790ef6a87…, `behind` 1.
- No `worktree.add` row exists for this run. The refusal fires before the add row is written, and the run ended `failed` at cost 0 (`endRefusedRun` in `src/cli/commands/run-task-verb.ts`).

## (b) Per-row reading: remote_head matched the base, or base_uncheckable

Each `worktree.add` row carries `base`, `local_ref_head`, `remote_head` and `behind`. `remote_head` comes from a fresh `git ls-remote` that is independent of the fetch.

| Class | Rows | Reading |
| --- | --- | --- |
| `remote_head` == `base`, `behind` 0 | 4884 | The guard read the remote and the base matched. |
| `remote_head` is `unreadable`, `behind` `"unknown"` | 3 | The guard logged `worktree.base_uncheckable` and failed open. |
| `behind` > 0 on a `worktree.add` row | 0 | None. A stale base throws before the add row is written. |

Of the 4884 matched rows, 4833 also had `local_ref_head` == `base`. 51 had a `local_ref_head` that differed from `base`.
In those 51 the local tracking ref was stale and the fetch moved the base to the remote head. The guard confirmed the base matched.
They are not stale cuts. They are the case where reading the local ref alone would have been wrong, so the independent `ls-remote` is load-bearing.

The 3 non-integer rows are exactly the 3 `base_uncheckable` rows, one for one by timestamp and run id:

| ts | run id | lane | cause |
| --- | --- | --- | --- |
| 2026-12-18T20:06:59Z | `DAEMON-1797620953602` | daemon | connection refused to github.com:443 |
| 2026-12-18T23:34:56Z | `APPROVE-followup:W1-T16913-…` | approve | SSL connection timeout, repo `remudero-ops` |
| 2026-12-19T02:45:40Z | `W1-T17419-1797647939154` | run-task | SSL connection timeout |

All three failed on `git ls-remote --exit-code origin refs/heads/main` and proceeded without the check.
They are the only worktrees whose currency the guard could not confirm. Whether they were behind is unknown.
Their `base` equalled `local_ref_head` in each, which is evidence only that the local ref was not moved by the fetch.
The three are 0.06% of cuts and all fall in one 6.5-hour span on 2026-12-18/19, which looks like a transient network event.

Run ids where the base was behind origin/main and the guard passed: none found in the ledger.
Every `worktree.add` row with a readable remote has `base` == `remote_head`. The one behind-by-1 case was refused, not passed.
Run ids where the guard could not tell: the three `base_uncheckable` runs above.

## (c) Ruling: already answered at creation, no new harness rung for the cut

`assertWorktreeBaseCurrent` in `src/lib/worker.ts` is the decider. After the worktree is created it reads the remote head independently with `readRemoteHead`.
If the remote head differs from the base it throws `WorktreeBaseStaleError`, with a local-objects-only `countBehind`. `run-task-verb.ts` logs `worktree.stale_base` and refuses the run before any worker spend.
If the remote is unreadable it logs `worktree.base_uncheckable` and proceeds.

The harvest's request to rebase before implementing is answered at creation. In 14 days, 4884 of 4887 cuts were verified current at creation, and the one stale cut was refused. A rebase rung would have had nothing to rebase in that window.

What the guard does not cover, and this ledger cannot measure:

- Drift after creation. The guard compares once, at creation. If main advances during a run, `worktree.add` already logged `behind: 0` and nothing re-checks. That is a merge-time and rebase-at-push concern, not a cut concern. A harvest that saw a stale branch may be describing this case. The three step names here cannot show it.
- The 3 fail-open rows. A durable outage would let every cut proceed unchecked. The consecutive-unreadable breaker documented beside `assertWorktreeBaseCurrent` in `src/lib/worker.ts` exists for that. It has not tripped in this window, since only 3 isolated rows are unreadable.
- Worktrees created by a path that logs none of these steps are invisible here.

Ruling: no new harness rung for the creation-time cut. If a rebase is wanted, it belongs to a separate question about post-creation drift, owned by the harness, not the worker.

## Follow-ups

- research: measure post-creation drift. Compare each run's `worktree.add` `base` with origin/main at push time, to see how often main moves during a run.
- research: check whether any run bypasses `worktreeAdd` and so leaves no `worktree.*` row. The ledger cannot show it.
