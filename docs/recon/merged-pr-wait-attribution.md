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
