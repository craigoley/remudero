# Merged-PR wait attribution (W1-T15532)

Cohort: trailing 24-hour window; UTC capture boundary: 2026-12-19T06:30:00Z (window start 2026-12-18T06:30:00Z).

## Method and evidence limits

- Cohort source: `git log origin/main --since='2026-12-18T06:30:00Z' --format='%cI|%s'` in the run worktree. This repo squash-merges every PR, so each main commit is one merged PR and its committer timestamp is the merge time (normalised to UTC; a few rows were stamped with a -05:00 offset). Newest main commit seen: 2026-12-19T06:23:31Z (#22827). Cohort size: 83 merged PRs.
- NOT observed: PR `createdAt`, review request/approval, check-run start/finish and merge-queue enqueue times. The `gh pr list --json createdAt,mergedAt,reviews,statusCheckRollup` read was blocked this run by the deny-floor cadence guard (180 s floor, W1-T3275; the stamp appeared shared with other workers, and the floor was not overridden). The local worktree also has no `state/` ledger, and `rmd ledger-grep` could not start in the sandbox (tsx IPC socket EPERM).
- Whether a GitHub merge queue is enabled was not established (rulesets API not read). Without it, "merge queue wait" is unknown for every PR, not zero.
- Per the boundary rule, no stage duration is inferred from the merge time alone. Every stage is labelled `unknown` rather than guessed.

## Included merged PRs

Each row: PR, merge timestamp (UTC), task id from the subject (`-` = none), stage attribution. Evidence source for every merge time is the main commit committer date; evidence source for every stage is none (gap).

| PR | Merged (UTC) | Task | Stage attribution |
|----|--------------|------|-------------------|
| #22741 | 2026-12-18T06:43:26Z | W1-T16847 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22742 | 2026-12-18T07:20:20Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22744 | 2026-12-18T07:31:52Z | W1-T17309 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22745 | 2026-12-18T07:34:24Z | W1-T17310 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22747 | 2026-12-18T07:57:28Z | W1-T17313 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22748 | 2026-12-18T08:19:22Z | W1-T17318 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22749 | 2026-12-18T08:19:42Z | W1-T17312 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22753 | 2026-12-18T08:39:50Z | W1-T17323 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22752 | 2026-12-18T09:01:55Z | W1-T17314 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22751 | 2026-12-18T09:04:55Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22750 | 2026-12-18T09:07:15Z | W1-T16428 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22754 | 2026-12-18T10:01:55Z | W1-T17338 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22755 | 2026-12-18T10:05:46Z | W1-T17328 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22756 | 2026-12-18T10:24:19Z | W1-T17332 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22757 | 2026-12-18T11:16:19Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22761 | 2026-12-18T11:42:38Z | W1-T17343 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22762 | 2026-12-18T11:55:03Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22746 | 2026-12-18T11:57:07Z | W1-T17030 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22760 | 2026-12-18T12:04:03Z | W1-T14469 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22763 | 2026-12-18T12:41:01Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22767 | 2026-12-18T13:12:19Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22733 | 2026-12-18T13:24:46Z | W1-T16795 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22730 | 2026-12-18T13:25:28Z | W1-T16840 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22722 | 2026-12-18T13:35:06Z | W1-T16846 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22768 | 2026-12-18T13:46:32Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22710 | 2026-12-18T13:48:53Z | W1-T17049 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22759 | 2026-12-18T14:02:10Z | W1-T16445 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22769 | 2026-12-18T14:25:10Z | W1-T14406 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22723 | 2026-12-18T14:41:59Z | W1-T16843 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22758 | 2026-12-18T15:15:03Z | W1-T15613 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22773 | 2026-12-18T15:54:24Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22774 | 2026-12-18T16:36:00Z | W1-T17363 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22779 | 2026-12-18T17:30:33Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22780 | 2026-12-18T17:49:23Z | W1-T17364 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22782 | 2026-12-18T17:55:44Z | W1-T17371 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22783 | 2026-12-18T17:57:58Z | W1-T17369 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22785 | 2026-12-18T18:17:57Z | W1-T17366 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22765 | 2026-12-18T18:27:06Z | W1-T14462 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22764 | 2026-12-18T18:34:33Z | W1-T14478 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22787 | 2026-12-18T18:41:05Z | W1-T17370 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22781 | 2026-12-18T18:42:21Z | W1-T17367 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22770 | 2026-12-18T18:44:38Z | W1-T14484 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22743 | 2026-12-18T18:49:13Z | W1-T16419 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22775 | 2026-12-18T18:56:28Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22788 | 2026-12-18T18:58:01Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22777 | 2026-12-18T19:13:24Z | W1-T14491 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22771 | 2026-12-18T19:31:45Z | W1-T14488 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22786 | 2026-12-18T20:06:09Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22776 | 2026-12-18T21:12:11Z | W1-T17033 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22794 | 2026-12-18T21:38:13Z | W1-T17386 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22793 | 2026-12-18T21:40:28Z | W1-T17388 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22791 | 2026-12-18T21:43:07Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22795 | 2026-12-18T22:30:11Z | W1-T17389 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22797 | 2026-12-18T22:31:57Z | W1-T17378 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22796 | 2026-12-18T22:40:49Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22798 | 2026-12-18T23:03:35Z | W1-T14465 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22772 | 2026-12-18T23:29:10Z | W1-T14409 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22800 | 2026-12-19T00:44:51Z | W1-T14480 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22790 | 2026-12-19T00:49:32Z | W1-T14588 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22766 | 2026-12-19T01:12:25Z | W1-T14449 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22803 | 2026-12-19T01:20:51Z | W1-T17409 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22807 | 2026-12-19T01:51:09Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22805 | 2026-12-19T02:11:16Z | W1-T17408 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22809 | 2026-12-19T02:22:47Z | W1-T14509 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22802 | 2026-12-19T02:30:33Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22810 | 2026-12-19T02:42:11Z | W1-T17122 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22812 | 2026-12-19T02:45:22Z | W1-T17113 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22811 | 2026-12-19T02:45:26Z | W1-T17410 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22813 | 2026-12-19T03:12:56Z | W1-T14120 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22816 | 2026-12-19T03:35:11Z | W1-T17419 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22815 | 2026-12-19T03:38:20Z | W1-T17414 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22804 | 2026-12-19T03:43:46Z | W1-T17413 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22817 | 2026-12-19T04:11:08Z | W1-T16959 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22821 | 2026-12-19T04:25:05Z | W1-T17429 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22820 | 2026-12-19T04:26:03Z | W1-T17424 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22818 | 2026-12-19T04:30:45Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22823 | 2026-12-19T04:41:20Z | W1-T17422 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22822 | 2026-12-19T05:00:18Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22825 | 2026-12-19T05:17:19Z | W1-T17420 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22826 | 2026-12-19T05:17:33Z | W1-T17425 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22828 | 2026-12-19T06:06:03Z | W1-T14579 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22829 | 2026-12-19T06:14:04Z | - | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |
| #22827 | 2026-12-19T06:23:31Z | W1-T16704 | CI wait: unknown; review wait: unknown; merge queue wait: unknown; other: unknown (no stage timestamps) |

## Observed from merge times alone

- Merges per UTC hour (hour starting): 12-18 06h:1, 07h:4, 08h:3, 09h:3, 10h:3, 11h:4, 12h:2, 13h:6, 14h:3, 15h:2, 16h:1, 17h:4, 18h:9, 19h:2, 20h:1, 21h:4, 22h:3, 23h:2; 12-19 00h:2, 01h:3, 02h:6, 03h:4, 04h:5, 05h:3, 06h:3 (to 06:23).
- Longest gaps between consecutive merges: 75.7 min (#22772 to #22800), 66.0 min (#22786 to #22776), 54.7 min (#22750 to #22754), 54.6 min (#22774 to #22779), 52.0 min (#22756 to #22757), 48.5 min (#22826 to #22828).
- A merge gap is an absence of merges, not a wait: it can equally be an empty queue of ready PRs. It does not identify CI, review or queue.

Slowdown concentration: not determinable. There is no per-stage data and no prior-window cohort to compare against, so no baseline "slowdown" is established. The 24 h merge cadence (83 PRs, 1-9 per hour, no hour at zero) is spread across the day with a peak of 9 at 18:00Z; the six longest gaps are scattered across the window rather than clustered. Nothing here shows the slowdown is concentrated in a time band, a PR class, or a stage.

## Recommendation

Recommendation: none supported by this evidence. The attribution to CI, review or merge queue cannot be made from merge timestamps. A bounded follow-up is to rerun this cohort when the `gh` cadence floor admits one read, joining `createdAt`, `reviews[].submittedAt`, check-run `startedAt/completedAt` and any queue event per PR, and to read `gh api repos/craigoley/remudero/rulesets` to confirm whether a queue exists. Also compare against the previous 24 h window to establish whether a slowdown exists.

## Per-PR join (W1-T18496)

Windows (UTC, start inclusive, end exclusive): current 2026-12-23T02:10:51.542Z to 2026-12-24T02:10:51.542Z; prior 2026-12-22T02:10:51.542Z to 2026-12-23T02:10:51.542Z.

Sources and limits:

- **GitHub: not read.** The deny-floor cadence guard (180 s floor, W1-T3275) refused the run's `gh` command, and as the task requires it was not retried or bypassed. `createdAt`, GitHub review `submittedAt` and check-run start and finish are UNKNOWN for every PR.
- **Ledger:** a daemon extract of 3016 rows (steps `pr.opened`, `pr.terminal`, `review.posted`, `sweep.review_eligible`, `sweep.review_admitted`); 1 live and 124 gzip sources, none unread; newest row 2026-12-24T02:02:23Z. Only `craigoley/remudero` PRs are counted.
- **Cohort:** PRs with a `pr.terminal` row in state `merged` whose `merged_at` falls in the window. `Merged` below is that ledger value. The recon pass for this task counted 273 current-window merges from git history against 270 here; the 3 extra were not named and are not in the main table (see the second table).
- **Head:** the head of the PR's last ledger stage row up to its merge. GitHub did not confirm that it is the final head.
- **Times:** `MM-DD HH:MM:SS` UTC, year 2026. `review_eligible` is the first `sweep.review_eligible` on that head; `review_admitted` is the first later `sweep.review_admitted` with the same `review_key`. `Wait` is the difference. `pr.opened` and `review.posted` are ledger rows, not substitutes for the GitHub columns; they are the first such row for the PR on any head.

| PR | Head | createdAt (GitHub) | First review submit (GitHub) | Check-run start | Check-run finish | pr.opened | First review.posted | review_eligible | review_admitted | Wait (min) | Merged |
|---|---|---|---|---|---|---|---|---|---|---|---|
| #23311 | 0880e2f4dc | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:15:22 | 12-23 00:45:06 | UNKNOWN | UNKNOWN | 12-23 02:18:01 |
| #23312 | d927577457 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:15:23 | 12-23 00:45:06 | UNKNOWN | UNKNOWN | 12-23 02:18:12 |
| #23318 | b72ca10d3a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:15:24 | 12-23 01:25:32 | UNKNOWN | UNKNOWN | 12-23 02:18:26 |
| #23320 | 4bea29915d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:15:30 | 12-23 01:57:15 | UNKNOWN | UNKNOWN | 12-23 02:18:40 |
| #23319 | 935043ac94 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:07:32 | 12-23 02:15:14 | 12-23 02:27:00 | 11.8 | 12-23 02:33:47 |
| #23306 | cd42d4ffc5 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 01:04:08 | 12-23 02:15:14 | 12-23 02:18:06 | 2.9 | 12-23 02:34:33 |
| #23303 | 98ea538dd0 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:05:07 | 12-23 02:15:14 | 12-23 02:23:06 | 7.9 | 12-23 02:36:25 |
| #23330 | 7d53c5b762 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:30:10 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:57:50 |
| #23301 | 5860ffe58f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:07:57 | 12-23 02:30:46 | UNKNOWN | UNKNOWN | 12-23 03:17:25 |
| #23323 | 5055d09926 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:39:09 | 12-23 02:55:57 | UNKNOWN | UNKNOWN | 12-23 03:32:28 |
| #23334 | 8f0fbca7fb | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:36:30 | 12-23 02:55:57 | UNKNOWN | UNKNOWN | 12-23 03:36:50 |
| #23295 | 93218e6168 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:42:24 | 12-23 02:55:57 | 12-23 02:59:34 | 3.6 | 12-23 03:37:36 |
| #23333 | fe27ca45cb | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:29:54 | 12-23 02:55:57 | UNKNOWN | UNKNOWN | 12-23 03:37:37 |
| #23297 | 4a218f857c | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-22 23:40:42 | 12-23 03:32:47 | 12-23 02:55:57 | UNKNOWN | UNKNOWN | 12-23 03:43:27 |
| #23309 | 1403814414 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 01:17:51 | 12-23 01:19:33 | 1.7 | 12-23 03:44:55 |
| #23322 | c22e93c734 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:43:39 | 12-23 02:55:57 | 12-23 03:44:37 | 48.7 | 12-23 03:52:00 |
| #23325 | e26391454b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:23:38 | 12-23 03:25:20 | UNKNOWN | UNKNOWN | 12-23 03:56:39 |
| #23335 | f82b9fbc38 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:59:20 | 12-23 03:14:19 | UNKNOWN | UNKNOWN | 12-23 03:56:42 |
| #23317 | 7bf7e4c6c0 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:45:07 | 12-23 02:32:41 | UNKNOWN | UNKNOWN | 12-23 03:57:04 |
| #23328 | 3ea6ed49c3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:46:08 | 12-23 02:41:27 | UNKNOWN | UNKNOWN | 12-23 03:57:05 |
| #23304 | a99b28e600 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 01:49:43 | 12-23 03:18:04 | UNKNOWN | UNKNOWN | 12-23 04:02:24 |
| #23337 | 01023d20c1 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:25:20 | UNKNOWN | UNKNOWN | 12-23 04:02:27 |
| #23339 | 6f4c639bf4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:48:11 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:10:57 |
| #23316 | 5cd60ed9f7 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:09:58 | 12-23 02:32:41 | 12-23 02:38:36 | 5.9 | 12-23 04:19:57 |
| #23336 | 1c86571491 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:10:05 | 12-23 03:23:29 | UNKNOWN | UNKNOWN | 12-23 04:20:07 |
| #23327 | 443e5111bf | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:10:07 | 12-23 03:25:56 | UNKNOWN | UNKNOWN | 12-23 04:20:13 |
| #23300 | 46234a9d0b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 01:42:21 | 12-23 03:18:04 | UNKNOWN | UNKNOWN | 12-23 04:24:26 |
| #23340 | 044ff41d4b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:24:39 | 12-23 03:54:51 | 12-23 04:20:54 | 26.1 | 12-23 04:26:51 |
| #23342 | db4cebae73 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:58:48 | 12-23 04:24:58 | 12-23 04:05:06 | UNKNOWN | UNKNOWN | 12-23 04:33:00 |
| #23343 | fd0406efd3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:40:54 | 12-23 04:05:06 | UNKNOWN | UNKNOWN | 12-23 04:43:32 |
| #23346 | 645acc8d73 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:13:05 | 12-23 04:40:50 | 12-23 04:17:02 | UNKNOWN | UNKNOWN | 12-23 04:53:53 |
| #23338 | afb692269a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:50:31 | 12-23 03:36:10 | 12-23 04:14:51 | 38.7 | 12-23 04:54:18 |
| #23354 | a726e3234e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:31:18 | 12-23 05:01:24 | 12-23 04:39:04 | UNKNOWN | UNKNOWN | 12-23 05:06:55 |
| #23321 | d819cf355b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 02:15:17 | 12-23 04:21:20 | 12-23 04:24:56 | 3.6 | 12-23 05:07:59 |
| #23324 | 2c09e959a8 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 03:48:33 | 12-23 03:56:14 | UNKNOWN | UNKNOWN | 12-23 05:13:30 |
| #23351 | ba3cc42815 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:16:13 | 12-23 04:29:30 | UNKNOWN | UNKNOWN | 12-23 05:19:41 |
| #23347 | 1a02d51ca2 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:22:53 | 12-23 04:24:43 | UNKNOWN | UNKNOWN | 12-23 05:25:00 |
| #23353 | e85ac5f5e6 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:22:48 | 12-23 04:39:04 | UNKNOWN | UNKNOWN | 12-23 05:26:48 |
| #23348 | 6a349e3a7e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:16:20 | 12-23 04:21:20 | UNKNOWN | UNKNOWN | 12-23 05:27:34 |
| #23350 | 0b8477efed | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:29:13 | 12-23 04:29:30 | UNKNOWN | UNKNOWN | 12-23 05:31:30 |
| #23345 | 69b5bd5b18 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:41:41 | 12-23 04:39:04 | 12-23 04:54:42 | 15.6 | 12-23 05:45:30 |
| #23358 | 77c5f823ea | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:52:30 | 12-23 05:29:08 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:51:13 |
| #23360 | 16e6d19da4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:48:45 | 12-23 05:13:14 | UNKNOWN | UNKNOWN | 12-23 05:53:15 |
| #23349 | bf50a1c8dc | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:22:22 | 12-23 05:18:05 | 12-23 05:30:39 | 12-23 05:37:50 | 7.2 | 12-23 05:53:32 |
| #23363 | 1972622f13 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:07:14 | 12-23 05:30:39 | UNKNOWN | UNKNOWN | 12-23 06:09:10 |
| #23361 | f6dd16d043 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:07:27 | 12-23 05:13:14 | UNKNOWN | UNKNOWN | 12-23 06:09:46 |
| #23362 | 0c79f4779a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:07:20 | 12-23 05:28:55 | UNKNOWN | UNKNOWN | 12-23 06:13:56 |
| #23364 | 714e63c9d7 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:20:29 | 12-23 05:42:56 | UNKNOWN | UNKNOWN | 12-23 06:24:57 |
| #23356 | 442156cbd3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:52:08 | 12-23 05:54:23 | UNKNOWN | UNKNOWN | 12-23 06:26:45 |
| #23367 | e0ab278d05 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:36:04 | 12-23 05:47:52 | UNKNOWN | UNKNOWN | 12-23 06:39:47 |
| #23359 | ed6ad6b933 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:07:32 | 12-23 05:01:01 | UNKNOWN | UNKNOWN | 12-23 06:39:51 |
| #23357 | 535f8d03cc | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:11:28 | 12-23 04:54:23 | 12-23 05:49:18 | 54.9 | 12-23 06:39:54 |
| #23355 | 07ddb1789f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:44:07 | 12-23 04:50:28 | 12-23 05:40:16 | 49.8 | 12-23 06:47:23 |
| #23373 | bd68d0433b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:14:30 | 12-23 06:39:55 | UNKNOWN | UNKNOWN | 12-23 07:16:13 |
| #23370 | e0810c697e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:09:09 | 12-23 06:19:44 | UNKNOWN | UNKNOWN | 12-23 07:27:13 |
| #23377 | b730458f11 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:01:21 | UNKNOWN | UNKNOWN | 12-23 07:34:11 |
| #23371 | f4d5fd3e11 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:32:46 | 12-23 07:23:08 | UNKNOWN | UNKNOWN | 12-23 07:34:14 |
| #23344 | 49fdeda597 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:20:33 | 12-23 06:39:55 | UNKNOWN | UNKNOWN | 12-23 07:34:18 |
| #23380 | 4e1b0a64d6 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:46:05 | 12-23 07:40:55 | 12-23 07:41:48 | 0.9 | 12-23 07:56:28 |
| #23326 | 6d0c3a6af6 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:18:11 | 12-23 07:23:08 | 12-23 07:47:58 | 24.8 | 12-23 08:09:08 |
| #23366 | d1e2da2cb7 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:33:20 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:12:42 |
| #23381 | 60654d6d15 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:19:31 | 12-23 07:40:55 | UNKNOWN | UNKNOWN | 12-23 08:23:58 |
| #23375 | 9195744f8f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:12:28 | 12-23 07:23:08 | UNKNOWN | UNKNOWN | 12-23 08:26:30 |
| #23383 | c6e5a1c24b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:48:33 | 12-23 08:19:37 | 12-23 08:07:16 | UNKNOWN | UNKNOWN | 12-23 08:30:03 |
| #23378 | 26825771d5 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:29:29 | 12-23 08:07:16 | UNKNOWN | UNKNOWN | 12-23 08:34:35 |
| #23329 | 09cbc0a4a2 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:11:02 | 12-23 08:18:50 | 12-23 08:23:38 | 4.8 | 12-23 08:47:17 |
| #23284 | 5705fa5f0a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 04:08:44 | 12-23 08:18:50 | 12-23 08:25:02 | 6.2 | 12-23 08:52:27 |
| #23382 | d5ed752305 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:28:58 | 12-23 08:36:26 | 12-23 08:43:03 | 6.6 | 12-23 08:56:32 |
| #23365 | 5c10a7727f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:29:14 | 12-23 08:18:50 | 12-23 08:33:05 | 14.2 | 12-23 09:01:16 |
| #23384 | 256288dee8 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:41:53 | 12-23 08:47:32 | UNKNOWN | UNKNOWN | 12-23 09:10:01 |
| #23386 | 21188f2b93 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:45:15 | 12-23 09:14:47 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:26:38 |
| #23372 | 2550263d8b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:12:27 | 12-23 08:29:08 | 12-23 09:07:30 | 38.4 | 12-23 09:28:25 |
| #23388 | 9297a013ec | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:35:09 | 12-23 09:03:31 | 12-23 09:30:45 | 27.2 | 12-23 09:37:04 |
| #23391 | 195b403a6b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:06:05 | 12-23 09:37:08 | 12-23 09:12:31 | 12-23 09:33:09 | 20.6 | 12-23 09:38:56 |
| #23390 | 2014fdaf72 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:02:56 | 12-23 09:32:47 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:43:50 |
| #23374 | 675da4c3c0 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 08:35:24 | 12-23 09:27:38 | UNKNOWN | UNKNOWN | 12-23 09:44:32 |
| #23369 | 245f9db761 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 07:48:39 | 12-23 09:09:35 | 12-23 09:22:53 | 13.3 | 12-23 09:47:07 |
| #23368 | 3be4c81de7 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:50:30 | 12-23 07:23:51 | 12-23 09:03:31 | UNKNOWN | UNKNOWN | 12-23 09:49:23 |
| #23394 | fb401127f6 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:20:59 | 12-23 09:49:29 | 12-23 09:27:38 | 12-23 09:45:58 | 18.3 | 12-23 09:50:55 |
| #23387 | 45f4c108b9 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:59:31 | 12-23 08:58:10 | 12-23 09:24:48 | 26.6 | 12-23 10:02:08 |
| #23395 | 02f780c326 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:30:20 | 12-23 09:58:26 | 12-23 09:44:36 | 12-23 09:45:58 | 1.4 | 12-23 10:03:24 |
| #23389 | c5f93aa2de | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 10:13:43 | 12-23 09:03:31 | 12-23 09:45:58 | 42.4 | 12-23 10:15:55 |
| #23392 | 34fa9bc8b9 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:18:35 | 12-23 09:51:27 | 12-23 09:27:38 | UNKNOWN | UNKNOWN | 12-23 10:28:53 |
| #23393 | 373d2ef299 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:20:26 | 12-23 10:16:06 | 12-23 09:27:38 | UNKNOWN | UNKNOWN | 12-23 10:34:12 |
| #23341 | fd4a6443c4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 05:17:44 | 12-23 10:25:39 | 12-23 10:28:12 | 2.5 | 12-23 10:59:04 |
| #23385 | e5cc79edbc | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:08:28 | 12-23 10:25:39 | UNKNOWN | UNKNOWN | 12-23 11:23:22 |
| #23398 | 5eff2e09cb | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 09:46:30 | 12-23 11:10:44 | 12-23 10:42:07 | UNKNOWN | UNKNOWN | 12-23 11:23:48 |
| #23409 | 4b9f93a39a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:09:39 | 12-23 11:18:36 | 12-23 11:18:10 | UNKNOWN | UNKNOWN | 12-23 11:24:23 |
| #23406 | 80383aabae | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:16:51 | 12-23 10:42:07 | UNKNOWN | UNKNOWN | 12-23 11:25:17 |
| #23411 | f25a3d6a41 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:10:37 | 12-23 11:25:41 | 12-23 11:18:10 | 12-23 11:23:03 | 4.9 | 12-23 11:27:03 |
| #23410 | b13ade6409 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:10:33 | 12-23 11:25:53 | 12-23 11:18:10 | 12-23 11:22:46 | 4.6 | 12-23 11:27:06 |
| #23412 | a64bd6ace4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:10:48 | 12-23 11:27:31 | 12-23 11:18:10 | 12-23 11:24:01 | 5.8 | 12-23 11:28:33 |
| #23414 | fead03ce53 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:14:12 | 12-23 11:22:20 | 12-23 11:18:10 | 12-23 11:18:59 | 0.8 | 12-23 11:29:53 |
| #23405 | d5e90ada06 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:16:46 | 12-23 10:42:07 | UNKNOWN | UNKNOWN | 12-23 11:29:59 |
| #23396 | 3c70c0fd4f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:05:44 | 12-23 10:25:39 | 12-23 10:27:31 | 1.9 | 12-23 11:30:44 |
| #23400 | 50b9e265ab | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:15:02 | 12-23 10:44:40 | UNKNOWN | UNKNOWN | 12-23 11:30:47 |
| #23402 | 4b87985f85 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:15:39 | 12-23 10:36:13 | UNKNOWN | UNKNOWN | 12-23 11:30:47 |
| #23413 | 479365715f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:13:25 | 12-23 11:29:14 | 12-23 11:18:10 | 12-23 11:25:05 | 6.9 | 12-23 11:31:57 |
| #23397 | db2584e06d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 10:58:09 | 12-23 11:07:06 | UNKNOWN | UNKNOWN | 12-23 11:33:15 |
| #23404 | 901638930e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:33:22 | 12-23 10:38:49 | 12-23 11:14:30 | 35.7 | 12-23 11:36:09 |
| #23376 | 1f570d1716 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 06:53:15 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:53:11 |
| #23415 | 32774a8660 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:48:57 | 12-23 11:47:21 | 12-23 11:47:32 | 0.2 | 12-23 11:55:50 |
| #23401 | 7a5322166f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:26:50 | 12-23 11:40:46 | 12-23 11:52:27 | 11.7 | 12-23 12:02:39 |
| #23416 | 1fec04567d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:06:41 | 12-23 11:47:21 | UNKNOWN | UNKNOWN | 12-23 12:11:19 |
| #23408 | 5ef3d5ef38 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:08:49 | 12-23 11:47:21 | 12-23 11:51:58 | 4.6 | 12-23 12:12:19 |
| #23417 | e8145d50ad | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:04:15 | 12-23 11:51:31 | 12-23 11:54:32 | 3.0 | 12-23 12:17:04 |
| #23403 | fcebed822b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:05:21 | 12-23 11:51:31 | 12-23 11:53:51 | 2.3 | 12-23 12:17:55 |
| #23418 | 21010ab83a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:25:27 | 12-23 11:54:16 | 12-23 12:00:11 | 5.9 | 12-23 12:30:56 |
| #23399 | c66b1860f0 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:14:36 | 12-23 12:09:50 | 12-23 12:19:33 | 9.7 | 12-23 12:35:30 |
| #23421 | 7a776d732a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:31:52 | 12-23 12:18:13 | 12-23 12:20:06 | 1.9 | 12-23 12:41:27 |
| #23423 | ba1803003c | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:17:31 | 12-23 12:48:17 | 12-23 12:21:41 | UNKNOWN | UNKNOWN | 12-23 12:53:42 |
| #23425 | caf3891da2 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:22:10 | 12-23 12:48:16 | 12-23 12:24:18 | UNKNOWN | UNKNOWN | 12-23 12:53:46 |
| #23419 | 558324576b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:21:08 | 12-23 12:27:17 | 12-23 12:36:14 | 9.0 | 12-23 13:00:32 |
| #23427 | eb47233ef2 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:10:58 | 12-23 12:32:28 | UNKNOWN | UNKNOWN | 12-23 13:12:22 |
| #23429 | 61b8699336 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:15:26 | 12-23 12:46:15 | UNKNOWN | UNKNOWN | 12-23 13:18:14 |
| #23434 | f1ee05e32e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:26:13 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:27:41 |
| #23433 | 8ed1017891 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:27:58 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:28:39 |
| #23430 | 1e54c5d16b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:34:27 | 12-23 12:46:15 | UNKNOWN | UNKNOWN | 12-23 13:37:00 |
| #23407 | 784749de07 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 11:36:37 | 12-23 12:36:24 | UNKNOWN | UNKNOWN | 12-23 13:46:26 |
| #23439 | dfde7faf5e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 14:04:41 | 12-23 13:10:15 | 12-23 14:00:42 | 50.4 | 12-23 14:05:57 |
| #23420 | 3cf6d34a9e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:38:23 | 12-23 13:15:00 | 12-23 13:30:44 | 15.7 | 12-23 14:06:56 |
| #23428 | a66e958351 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:35:23 | 12-23 14:11:41 | 12-23 13:15:00 | 12-23 14:05:16 | 50.3 | 12-23 14:12:11 |
| #23431 | e444f9d570 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 12:51:22 | UNKNOWN | UNKNOWN | 12-23 14:12:43 |
| #23449 | 52bdcce299 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 14:16:56 | 12-23 13:34:00 | UNKNOWN | UNKNOWN | 12-23 14:19:58 |
| #23440 | f472ade2a4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 14:16:57 | 12-23 13:15:00 | UNKNOWN | UNKNOWN | 12-23 14:20:00 |
| #23422 | 2fce541c6d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:34:13 | 12-23 13:49:12 | UNKNOWN | UNKNOWN | 12-23 14:20:02 |
| #23447 | ad571492be | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:18:16 | 12-23 14:54:44 | 12-23 14:27:12 | 12-23 14:35:48 | 8.6 | 12-23 14:56:10 |
| #23448 | 72f9a4e7ee | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:23:28 | 12-23 15:05:51 | 12-23 14:35:27 | 12-23 14:59:51 | 24.4 | 12-23 15:07:02 |
| #23432 | e7687e6a7d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:28:44 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:07:45 |
| #23453 | 084a368d96 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:02:53 | 12-23 15:11:28 | 12-23 15:24:13 | 12.7 | 12-23 15:36:15 |
| #23460 | 5ee4e93157 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:36:17 | 12-23 14:54:57 | UNKNOWN | UNKNOWN | 12-23 15:37:13 |
| #23455 | 35a470c8b6 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:40:24 | 12-23 14:27:12 | UNKNOWN | UNKNOWN | 12-23 15:41:26 |
| #23454 | 85c171e8f3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:48:34 | 12-23 15:03:23 | UNKNOWN | UNKNOWN | 12-23 15:50:18 |
| #23451 | 85e44ae5b4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:29:13 | UNKNOWN | 12-23 14:35:27 | UNKNOWN | UNKNOWN | 12-23 15:57:32 |
| #23461 | 5295bc99b8 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 14:54:57 | UNKNOWN | UNKNOWN | 12-23 15:57:35 |
| #23462 | a4d4d85570 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 14:54:57 | UNKNOWN | UNKNOWN | 12-23 15:57:38 |
| #23459 | 347420d5ea | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:57:26 | 12-23 14:35:27 | UNKNOWN | UNKNOWN | 12-23 16:01:45 |
| #23424 | 37cf567537 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:31:01 | 12-23 15:13:30 | UNKNOWN | UNKNOWN | 12-23 16:06:49 |
| #23445 | 5c0f195bd1 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:40:24 | 12-23 15:50:45 | 12-23 16:06:46 | 16.0 | 12-23 16:20:58 |
| #23442 | fb867d4c12 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:44:29 | 12-23 15:50:45 | 12-23 15:52:21 | 1.6 | 12-23 16:21:01 |
| #23468 | db72d9a2a9 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:24:41 | 12-23 15:30:10 | UNKNOWN | UNKNOWN | 12-23 16:25:06 |
| #23441 | bb197d9026 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:28:13 | 12-23 13:42:22 | UNKNOWN | UNKNOWN | 12-23 16:27:25 |
| #23446 | 11e21d8ab3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:36:06 | 12-23 14:01:37 | UNKNOWN | UNKNOWN | 12-23 16:35:09 |
| #23457 | 86a19f4b4b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:28:17 | 12-23 15:42:25 | UNKNOWN | UNKNOWN | 12-23 16:35:21 |
| #23466 | d6e1c71fac | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:38:41 | 12-23 16:02:37 | UNKNOWN | UNKNOWN | 12-23 16:35:38 |
| #23435 | 59e6e877b6 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:24:47 | 12-23 15:40:07 | UNKNOWN | UNKNOWN | 12-23 16:36:00 |
| #23443 | ede4b8fedf | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 14:05:18 | 12-23 16:24:37 | 12-23 16:26:11 | 1.6 | 12-23 16:42:44 |
| #23472 | 1174180b11 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:29:28 | 12-23 15:48:19 | UNKNOWN | UNKNOWN | 12-23 16:49:17 |
| #23482 | dec4f7fb21 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:58:35 | UNKNOWN | UNKNOWN | 12-23 17:27:35 |
| #23479 | d8a31f7ad2 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:17:32 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:29:57 |
| #23464 | d005880411 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:08:20 | 12-23 17:16:26 | UNKNOWN | UNKNOWN | 12-23 17:46:46 |
| #23477 | 3589a850e3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:56:29 | 12-23 16:24:37 | UNKNOWN | UNKNOWN | 12-23 17:48:28 |
| #23478 | aa7361e82a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:58:35 | UNKNOWN | UNKNOWN | 12-23 17:48:37 |
| #23467 | aed84b1d0e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:45:36 | 12-23 16:58:35 | UNKNOWN | UNKNOWN | 12-23 17:49:02 |
| #23469 | 1b98eccb8a | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:56:35 | 12-23 16:58:35 | UNKNOWN | UNKNOWN | 12-23 17:49:06 |
| #23450 | 49e14ef500 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:03:33 | 12-23 16:58:35 | 12-23 17:01:26 | 2.8 | 12-23 17:49:33 |
| #23487 | c403a1d6f2 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:16:26 | UNKNOWN | UNKNOWN | 12-23 17:49:44 |
| #23426 | 11b954c645 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 13:47:35 | 12-23 17:26:17 | 12-23 17:34:59 | 8.7 | 12-23 17:56:19 |
| #23470 | 2baef9c6f8 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:40:07 | 12-23 17:03:44 | 83.6 | 12-23 18:06:09 |
| #23465 | e5bd70a862 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:16:26 | UNKNOWN | UNKNOWN | 12-23 18:06:17 |
| #23473 | 4d0c9094bf | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:16:26 | UNKNOWN | UNKNOWN | 12-23 18:06:22 |
| #23488 | 211e4c1b5f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:16:26 | UNKNOWN | UNKNOWN | 12-23 18:06:55 |
| #23480 | 7616b59dcc | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:16:26 | UNKNOWN | UNKNOWN | 12-23 18:13:17 |
| #23489 | 2e39ee67ea | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:26:17 | UNKNOWN | UNKNOWN | 12-23 18:15:15 |
| #23490 | bcaf3c6aa8 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:26:17 | UNKNOWN | UNKNOWN | 12-23 18:15:18 |
| #23483 | a2bd7dad98 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:41:41 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:15:22 |
| #23491 | 87c577228f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:21:56 | 12-23 17:26:17 | UNKNOWN | UNKNOWN | 12-23 18:26:29 |
| #23502 | 01db3c7459 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:25:49 | 12-23 18:08:06 | 12-23 18:24:16 | 16.2 | 12-23 18:26:46 |
| #23500 | 73ab9683eb | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:26:14 | 12-23 18:08:06 | 12-23 18:24:16 | 16.2 | 12-23 18:27:16 |
| #23492 | e648d2c77f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:31:01 | 12-23 17:34:14 | UNKNOWN | UNKNOWN | 12-23 18:32:31 |
| #23484 | fd5e380cc5 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:35:10 | 12-23 17:45:23 | 12-23 18:25:16 | 39.9 | 12-23 18:34:15 |
| #23458 | 54cee6ff14 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:37:03 | 12-23 14:53:55 | 12-23 17:01:36 | 127.7 | 12-23 18:38:14 |
| #23503 | 89d5b64ecc | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:45:12 | 12-23 18:21:26 | 12-23 18:24:16 | 2.8 | 12-23 18:48:23 |
| #23456 | 583ad82808 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:36:15 | 12-23 17:45:23 | 12-23 18:25:24 | 40.0 | 12-23 18:54:22 |
| #23504 | d0732115c3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:42:08 | 12-23 18:21:26 | 12-23 18:24:16 | 2.8 | 12-23 19:05:16 |
| #23501 | 3854ca8012 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:59:11 | 12-23 18:08:06 | UNKNOWN | UNKNOWN | 12-23 19:05:54 |
| #23471 | d372ff0fd1 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:17:25 | 12-23 18:08:06 | UNKNOWN | UNKNOWN | 12-23 19:06:11 |
| #23486 | 3faceb185d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:31:51 | 12-23 18:36:43 | 12-23 18:37:31 | 0.8 | 12-23 19:13:20 |
| #23507 | 5bd933f1d8 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:41:23 | 12-23 18:21:26 | UNKNOWN | UNKNOWN | 12-23 19:27:56 |
| #23497 | b8e935bf86 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:38:25 | 12-23 18:35:26 | 12-23 19:01:13 | UNKNOWN | UNKNOWN | 12-23 19:27:59 |
| #23513 | 6277f3e97f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:42:38 | 12-23 19:01:13 | UNKNOWN | UNKNOWN | 12-23 19:28:07 |
| #23498 | 65f2bf4c64 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:47:23 | 12-23 19:01:13 | UNKNOWN | UNKNOWN | 12-23 19:32:20 |
| #23512 | e99fd60686 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:01:13 | UNKNOWN | UNKNOWN | 12-23 19:32:23 |
| #23499 | 1813a28361 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:34:23 | 12-23 18:08:06 | UNKNOWN | UNKNOWN | 12-23 19:38:33 |
| #23505 | 44ebcbfd85 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:34:14 | 12-23 18:21:26 | 12-23 18:24:16 | 2.8 | 12-23 19:38:36 |
| #23514 | bb46a11add | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:45:47 | 12-23 19:01:13 | UNKNOWN | UNKNOWN | 12-23 19:39:41 |
| #23517 | 762e6f1934 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:12:34 | 12-23 19:45:30 | 12-23 19:33:15 | UNKNOWN | UNKNOWN | 12-23 19:39:50 |
| #23481 | b2802e5231 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:38:26 | 12-23 16:38:36 | 12-23 18:59:12 | 140.6 | 12-23 19:40:25 |
| #23463 | 78c58b7e23 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 16:59:03 | 12-23 18:36:43 | UNKNOWN | UNKNOWN | 12-23 19:43:24 |
| #23506 | 174627e571 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:31:52 | 12-23 18:21:26 | 12-23 18:24:16 | 2.8 | 12-23 19:48:01 |
| #23508 | 00090a7b89 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 18:50:02 | 12-23 19:33:15 | UNKNOWN | UNKNOWN | 12-23 19:56:04 |
| #23510 | df015ea21c | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:01:16 | 12-23 18:51:53 | UNKNOWN | UNKNOWN | 12-23 19:56:15 |
| #23494 | 34e279ec91 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:34:58 | 12-23 20:08:20 | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:10:01 |
| #23444 | d97ba3207f | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 15:38:41 | 12-23 18:21:26 | 12-23 20:01:54 | 100.5 | 12-23 20:18:20 |
| #23474 | d08ee0f975 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:57:27 | 12-23 19:44:46 | 12-23 19:46:18 | 1.5 | 12-23 20:18:50 |
| #23516 | 9cc9a463cf | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:05:37 | 12-23 19:33:15 | UNKNOWN | UNKNOWN | 12-23 20:18:55 |
| #23520 | 2fda573d4e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:07:13 | 12-23 19:33:15 | UNKNOWN | UNKNOWN | 12-23 20:18:59 |
| #23496 | 066c528c8b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 19:06:09 | 12-23 18:21:26 | 12-23 18:24:16 | 2.8 | 12-23 20:39:15 |
| #23485 | 9ba3fd6807 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:23:19 | 12-23 19:01:13 | UNKNOWN | UNKNOWN | 12-23 20:39:23 |
| #23509 | 90979fcf1c | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:38:02 | 12-23 19:01:13 | 12-23 20:07:42 | 66.5 | 12-23 20:39:36 |
| #23524 | 20c98a7a45 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:34:43 | 12-23 20:14:40 | UNKNOWN | UNKNOWN | 12-23 20:39:39 |
| #23526 | f668772854 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:44:33 | 12-23 20:05:33 | 12-23 20:34:59 | 29.4 | 12-23 20:46:34 |
| #23495 | 88bb33c5df | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:23:59 | 12-23 20:29:51 | 12-23 20:30:25 | 0.6 | 12-23 21:02:30 |
| #23475 | 0507b14fb3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 17:56:01 | 12-23 20:34:31 | 12-23 20:35:49 | 1.3 | 12-23 21:04:23 |
| #23531 | d72d3070fc | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:58:58 | 12-23 20:14:40 | 12-23 20:41:59 | 27.3 | 12-23 21:14:02 |
| #23525 | 2f2baf32ab | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:05:33 | UNKNOWN | UNKNOWN | 12-23 21:42:52 |
| #23511 | d3b5cca0e9 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:46:04 | 12-23 21:11:27 | UNKNOWN | UNKNOWN | 12-23 21:42:55 |
| #23534 | fd5b6fe722 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:03:16 | 12-23 21:40:27 | UNKNOWN | UNKNOWN | 12-23 21:42:58 |
| #23530 | 1b7d758a39 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:03:06 | 12-23 21:40:27 | UNKNOWN | UNKNOWN | 12-23 21:48:33 |
| #23532 | 132c7daf16 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:39:08 | 12-23 21:11:27 | UNKNOWN | UNKNOWN | 12-23 21:48:36 |
| #23535 | 8b2271396d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:08:41 | 12-23 21:40:27 | UNKNOWN | UNKNOWN | 12-23 21:48:39 |
| #23543 | a8882f4a14 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:54:21 | 12-23 22:27:19 | UNKNOWN | UNKNOWN | 12-23 21:56:10 |
| #23548 | 7d8f2be293 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:04:11 | 12-23 21:54:14 | 12-23 21:56:45 | 2.5 | 12-23 22:05:14 |
| #23529 | 2f8246d323 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:22:13 | 12-23 21:54:14 | 12-23 21:57:48 | 3.6 | 12-23 22:07:43 |
| #23515 | cf1c80d186 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:12:35 | 12-23 21:54:14 | UNKNOWN | UNKNOWN | 12-23 22:11:40 |
| #23523 | 3f7645d167 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:28:53 | 12-23 21:54:14 | 12-23 22:04:29 | 10.3 | 12-23 22:15:18 |
| #23538 | 45bdd6709b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:15:06 | 12-23 21:54:14 | 12-23 22:09:20 | 15.1 | 12-23 22:16:47 |
| #23533 | bd588749d8 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:04:13 | 12-23 21:40:27 | 12-23 22:04:29 | 24.0 | 12-23 22:17:26 |
| #23549 | 7b24a1fd87 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:17:28 | 12-23 21:54:14 | 12-23 21:56:45 | 2.5 | 12-23 22:20:25 |
| #23544 | 1b337633cb | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:23:47 | 12-23 21:54:14 | 12-23 21:56:45 | 2.5 | 12-23 22:26:17 |
| #23553 | 989562862e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:47:31 | 12-23 22:08:03 | UNKNOWN | UNKNOWN | 12-23 22:35:13 |
| #23527 | ebb807158c | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:21:05 | 12-23 21:54:14 | UNKNOWN | UNKNOWN | 12-23 22:42:40 |
| #23539 | 13b06372f8 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:23:15 | 12-23 21:54:14 | 12-23 22:07:05 | 12.8 | 12-23 22:42:42 |
| #23542 | 5d14cdf66c | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:19:42 | 12-23 21:54:14 | 12-23 21:56:45 | 2.5 | 12-23 22:44:58 |
| #23518 | 8729077f92 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:45:00 | 12-23 22:29:39 | 12-23 22:31:31 | 1.9 | 12-23 22:47:54 |
| #23558 | 519f766e5e | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:23:48 | 12-23 22:53:11 | 12-23 22:39:32 | UNKNOWN | UNKNOWN | 12-23 22:56:40 |
| #23557 | 266fbc6aa5 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:22:16 | 12-23 22:56:08 | 12-23 22:39:32 | UNKNOWN | UNKNOWN | 12-23 22:56:43 |
| #23556 | 11a17bd2ac | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:08:40 | 12-23 22:39:32 | 12-23 22:48:03 | 8.5 | 12-23 23:01:13 |
| #23521 | f8d74a6678 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:51:36 | 12-23 22:45:42 | 12-23 22:46:51 | 1.2 | 12-23 23:02:58 |
| #23555 | 199a3f37ed | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:08:42 | 12-23 22:39:32 | 12-23 22:55:48 | 16.3 | 12-23 23:04:10 |
| #23493 | 223b3fcdc3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:40:26 | 12-23 22:29:39 | UNKNOWN | UNKNOWN | 12-23 23:06:55 |
| #23547 | 6a194bef01 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:08:38 | 12-23 22:45:42 | UNKNOWN | UNKNOWN | 12-23 23:10:42 |
| #23536 | 2e68c39c16 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:34:20 | 12-23 21:54:14 | 12-23 21:57:56 | 3.7 | 12-23 23:10:45 |
| #23562 | 03536335c4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:12:16 | 12-23 23:03:36 | UNKNOWN | UNKNOWN | 12-23 23:12:11 |
| #23545 | 31713cd892 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:17:28 | 12-23 22:39:32 | 12-23 22:47:26 | 7.9 | 12-23 23:15:57 |
| #23564 | 2dd54fb466 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:10:09 | UNKNOWN | UNKNOWN | 12-23 23:21:38 |
| #23565 | 79a08d06c6 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:19:02 | 12-23 23:22:51 | 12-23 23:35:22 | 12.5 | 12-23 23:44:43 |
| #23552 | 3ef2ce7c41 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:50:30 | 12-23 23:35:08 | 12-23 23:35:41 | 0.6 | 12-23 23:47:47 |
| #23563 | 89c2307909 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:47:03 | 12-23 23:35:08 | 12-23 23:39:42 | 4.6 | 12-23 23:50:26 |
| #23576 | bca53542cb | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:49:39 | 12-23 23:39:24 | 12-23 23:42:12 | 2.8 | 12-23 23:51:55 |
| #23560 | f62de7bea2 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:21:23 | 12-23 23:35:08 | 12-23 23:35:39 | 0.5 | 12-23 23:52:36 |
| #23551 | db4a15e9a7 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:28:25 | 12-23 23:35:08 | 12-23 23:35:45 | 0.6 | 12-24 00:03:51 |
| #23561 | 9f323b3f4b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:00:34 | 12-23 23:35:08 | UNKNOWN | UNKNOWN | 12-24 00:05:01 |
| #23541 | 901e908334 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 21:55:11 | 12-23 23:42:24 | 12-23 23:43:28 | 1.1 | 12-24 00:12:50 |
| #23559 | 30fda7c1e9 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:42:48 | 12-23 23:46:20 | UNKNOWN | UNKNOWN | 12-24 00:14:33 |
| #23546 | 5793ad8a87 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:25:11 | 12-23 23:46:20 | UNKNOWN | UNKNOWN | 12-24 00:23:30 |
| #23568 | 674c790a9b | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:37:37 | 12-23 23:46:20 | 12-23 23:50:22 | 4.0 | 12-24 00:24:56 |
| #23537 | 6e6e66ea31 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:48:19 | 12-23 23:46:20 | 12-23 23:50:26 | 4.1 | 12-24 00:26:44 |
| #23583 | a7a528617d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:14:01 | 12-24 00:27:05 | 12-24 00:21:56 | 12-24 00:22:29 | 0.6 | 12-24 00:28:56 |
| #23566 | 76bac26b42 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:06:09 | 12-23 23:35:04 | 12-23 23:46:20 | 12-23 23:50:24 | 4.1 | 12-24 00:33:09 |
| #23578 | 36c7393c94 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:34:59 | 12-24 00:05:23 | UNKNOWN | UNKNOWN | 12-24 00:37:50 |
| #23580 | 8f4ca65635 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:00:00 | 12-24 00:40:28 | 12-24 00:10:06 | UNKNOWN | UNKNOWN | 12-24 00:43:25 |
| #23579 | f9066ec687 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:56:51 | 12-24 00:40:11 | 12-24 00:05:23 | UNKNOWN | UNKNOWN | 12-24 00:44:32 |
| #23575 | c3068e887d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:09:01 | 12-24 00:21:56 | 12-24 00:22:56 | 1.0 | 12-24 00:44:54 |
| #23550 | 44aa07f5a6 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 22:19:02 | 12-23 23:46:20 | 12-24 00:34:58 | 48.6 | 12-24 00:45:58 |
| #23582 | 976c983dab | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:06:49 | 12-24 00:40:25 | 12-24 00:10:06 | UNKNOWN | UNKNOWN | 12-24 00:48:53 |
| #23554 | 3584d06732 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:10:06 | 12-23 23:35:08 | UNKNOWN | UNKNOWN | 12-24 00:49:01 |
| #23522 | 2c713094af | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:00:16 | 12-24 00:05:23 | 12-24 00:06:16 | 0.9 | 12-24 00:50:24 |
| #23567 | a6286043a3 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:10:36 | 12-24 00:38:51 | 12-24 00:39:26 | 0.6 | 12-24 00:51:41 |
| #23584 | 85b5153154 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:52:11 | 12-24 00:21:56 | UNKNOWN | UNKNOWN | 12-24 00:55:28 |
| #23577 | 8b93a585c5 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:57:17 | 12-24 00:10:06 | 12-24 00:47:25 | 37.3 | 12-24 01:00:03 |
| #23587 | a36beb62e0 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:01:27 | 12-24 01:14:31 | 12-24 01:14:47 | 0.3 | 12-24 01:24:48 |
| #23572 | a15f659673 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:03:50 | 12-24 01:19:50 | 12-24 01:20:39 | 0.8 | 12-24 01:31:03 |
| #23569 | ca4a974e22 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:13:50 | 12-24 00:58:54 | 12-24 01:08:21 | 12-24 01:12:07 | 3.8 | 12-24 01:34:19 |
| #23528 | 055d9938f9 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 20:00:12 | 12-23 22:41:59 | 12-24 01:08:21 | 12-24 01:32:24 | 24.1 | 12-24 01:39:08 |
| #23581 | dbdd81ab91 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:42:17 | 12-24 01:08:21 | 12-24 01:31:17 | 22.9 | 12-24 01:43:26 |
| #23570 | 71e894e596 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:07:53 | 12-24 01:14:31 | 12-24 01:15:57 | 1.4 | 12-24 01:44:55 |
| #23586 | ef1311a4ed | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:15:50 | 12-24 01:32:18 | 12-24 01:42:14 | 9.9 | 12-24 01:54:44 |
| #23574 | 6de85b94c2 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:40:33 | 12-24 01:08:21 | 12-24 01:31:22 | 23.0 | 12-24 01:56:56 |
| #23571 | 697d1c1a19 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 00:04:52 | 12-24 01:18:26 | UNKNOWN | UNKNOWN | 12-24 02:02:23 |

PRs the ledger saw before the current window end with no merged or closed row by then. Their merge state is UNKNOWN (at least #23588 was on main at this run's HEAD according to the recon pass), so they are treated as right-censored:

| PR | Head | createdAt (GitHub) | First review submit (GitHub) | Check-run start | Check-run finish | pr.opened | First review.posted | review_eligible | review_admitted | Wait (min) | Merged |
|---|---|---|---|---|---|---|---|---|---|---|---|
| #23540 | ed655714ac | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-23 23:05:34 | 12-24 01:32:18 | UNKNOWN | UNKNOWN | UNKNOWN |
| #23573 | ccad87b385 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:02:24 | 12-24 01:46:03 | UNKNOWN | UNKNOWN | UNKNOWN |
| #23585 | bc24b5af50 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:13:04 | 12-24 01:59:08 | UNKNOWN | UNKNOWN | UNKNOWN |
| #23588 | 980066df12 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:32:37 | 12-24 01:39:30 | 12-24 01:42:28 | 3.0 | UNKNOWN |
| #23589 | 3dc5100746 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:34:46 | 12-24 01:39:30 | 12-24 01:42:36 | 3.1 | UNKNOWN |
| #23590 | 499e2e2fae | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:58:04 | 12-24 01:39:30 | 12-24 01:51:13 | 11.7 | UNKNOWN |
| #23591 | f123c811e7 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:59:08 | 12-24 01:59:56 | 0.8 | UNKNOWN |
| #23592 | b3627a435d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:48:29 | 12-24 01:59:56 | 11.5 | UNKNOWN |
| #23593 | 8018a9c4a4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:59:08 | 12-24 01:59:56 | 0.8 | UNKNOWN |
| #23594 | 3f6c99e39d | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:59:08 | 12-24 01:59:56 | 0.8 | UNKNOWN |
| #23595 | f6c09149d4 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:59:08 | 12-24 01:59:56 | 0.8 | UNKNOWN |
| #23596 | e59ce21601 | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | UNKNOWN | 12-24 01:59:08 | UNKNOWN | UNKNOWN | UNKNOWN |

## Prior-window comparison (W1-T18496)

`review_queue_wait` in minutes, from the join above. The percentile is linearly interpolated.

| Window | Merged PRs | Count (final head) | p50 | p90 | Right-censored, excluded |
|---|---|---|---|---|---|
| Prior 24 h | 189 | 85 | 26.7 | 126.3 | 17 |
| Current 24 h | 270 | 115 | 6.2 | 41.5 | 12 |

Right-censored means open at that window's end, so the wait was not yet complete (see W1-T11111).

- Excluded from the prior window: #23284, #23295, #23297, #23300, #23301, #23303, #23304, #23306, #23309, #23311, #23312, #23316, #23317, #23318, #23319, #23320, #23321.
- Excluded from the current window: #23540, #23573, #23585, #23588, #23589, #23590, #23591, #23592, #23593, #23594, #23595, #23596.

Merged PRs without a pair are not counted. In the current window 13 had no eligible row on the final head and 142 had one with no later admission under the same key. In the prior window those figures are 21 and 83. The ledger rows here do not say why.

Two checks on the direction of the change:

| Variant (count / p50) | Prior | Current |
|---|---|---|
| Any head: first eligible row that has a matching admission | 107 / 40.2 | 144 / 13.2 |
| Final head, only PRs first seen 6 h or more into the window | 46 / 25.2 | 92 / 4.7 |
| Any head, only PRs first seen 6 h or more into the window | 59 / 27.5 | 113 / 8.3 |

The second and third rows test the extract's edge: rows before the prior window are absent, so early prior-window PRs may have lost their first eligible row. "First seen" means the PR's first row in the extract.

## Slowdown verdict (W1-T18496)

**DOES NOT EXIST** for `review_queue_wait`, current window against the prior one. p50 fell from 26.7 to 6.2 minutes and p90 from 126.3 to 41.5, while merged PRs rose from 189 to 270. All three checks above move the same way.

The verdict covers only that stage and those two windows. It rests on fewer than half of each cohort (85 of 189 and 115 of 270). Whether open-to-merge, review-submit or CI time slowed is UNKNOWN, because no GitHub timestamp was read. Nothing here shows why the wait fell.

Earlier readings, checked as claims and not re-filed. Each is a light-surface `review_queue_wait` p50 over an older 24 h window. Light-surface p50 here is 26.0 then 6.2 minutes (final head, n 79 and 101) or 39.5 then 13.2 (any head, n 100 and 130), over all PR classes together.

| Claim | Claimed p50 against its baseline (min) | Record state | Checked here |
|---|---|---|---|
| W1-T10316 (code PRs) | 9.8 against 0.3 | withdrawn, superseded by W1-T11149 | Not reproducible for its own window. The current p50 is still above its baseline. |
| W1-T11435 (gardener PRs) | 96.9 against 0.2 | retired | Not reproducible for its own window. The current p50 is far below 96.9 but above its baseline. |
| W1-T13092 (code PRs) | 48.3 against 2.4 | retired | Not reproducible for its own window. The current p50 is below 48.3 but above its baseline. |

Those baselines are rolling figures from their own filing dates and were not re-derived, and the code and gardener classes were not separated. "Above its baseline" is therefore not a finding of a slowdown now.
