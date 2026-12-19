# Replay the stall and close-candidate steps over both halves of the trailing window from the staged extract

The staged seven-day ledger extract contains 150 selected rows across 106 distinct PR numbers.

## UTC window

Each start is inclusive and each end is exclusive. Each row is assigned by its own timestamp, with the midpoint assigned to the newer-half.

| Half | Start (UTC, inclusive) | End (UTC, exclusive) | Selected rows |
| --- | --- | --- | ---: |
| older-half | 2026-12-12T03:47:36.103Z | 2026-12-15T15:47:36.103Z | 99 |
| newer-half | 2026-12-15T15:47:36.103Z | 2026-12-19T03:47:36.103Z | 51 |

## Staged coverage

- `sourcesRead` records 1 live ledger, 0 plain archives, and 92 gzip archives.
- `unreadArchives` is empty (0 unread).
- `newestTs` is `2026-12-18T23:43:25.350Z`, 4 hours, 4 minutes, and 10.753 seconds before the exclusive end.

All counts are complete under the staged coverage rule for these selected steps. Every count would be incomplete if any archive were unread or if the newest staged row were more than 24 hours before the window end. A zero means no row for that step and half in the covered extract.

## Counts by step

**INFERRED working definitions.** A close candidate is a row whose exact step appears under **Close candidate** in the table. A stall is a row whose exact step appears under **Stall**.

The distinct PR counts use the numeric `pr_number` or, when absent, the number after `/pull/` in the row's `pr_url`. A PR can contribute to multiple steps. The total PR counts deduplicate across steps within each half.

| Working definition | Step | older-half rows | older-half distinct PRs | newer-half rows | newer-half distinct PRs |
| --- | --- | ---: | ---: | ---: | ---: |
| Close candidate | `sweep.close.error` | 0 | 0 | 0 | 0 |
| Close candidate | `sweep.supersession_close.stood_down` | 0 | 0 | 0 | 0 |
| Close candidate | `sweep.resequence_close.dropped` | 0 | 0 | 0 | 0 |
| Close candidate | `sweep.resequence_close.not_kept` | 0 | 0 | 0 | 0 |
| Close candidate | `sweep.plan_resequence_close.held` | 0 | 0 | 5 | 1 |
| Stall | `sweep.armed_stalled` | 0 | 0 | 0 | 0 |
| Stall | `sweep.repeat_escalated` | 54 | 38 | 10 | 8 |
| Stall | `automerge.arm_failed` | 8 | 7 | 17 | 16 |
| Stall | `review.cannot_evaluate_escalated` | 3 | 3 | 0 | 0 |
| Stall | `review.post_refused` | 34 | 27 | 19 | 18 |
| **Total** | | 99 | 67 | 51 | 40 |

## Per-PR table

The join key is the PR number. Each line records the earliest timestamp among that PR's selected rows across both halves. Equal timestamps use the first occurrence in the staged file. The table is sorted by PR number.

The staged URLs identify 25 and 26 as sandbox PRs and 4308, 4706, 4894, 4994, and 5023 as ops PRs. These numbers are unique across the repositories represented in this extract.

| PR number | First row timestamp (UTC) | Step | Half |
| ---: | --- | --- | --- |
| 25 | 2026-12-13T08:27:23.091Z | `review.cannot_evaluate_escalated` | older-half |
| 26 | 2026-12-13T17:05:40.328Z | `review.cannot_evaluate_escalated` | older-half |
| 4308 | 2026-12-15T11:35:53.633Z | `review.post_refused` | older-half |
| 4706 | 2026-12-17T04:47:59.406Z | `review.post_refused` | newer-half |
| 4894 | 2026-12-18T06:58:17.471Z | `review.post_refused` | newer-half |
| 4994 | 2026-12-18T19:51:22.127Z | `review.post_refused` | newer-half |
| 5023 | 2026-12-18T23:43:25.350Z | `review.post_refused` | newer-half |
| 22074 | 2026-12-12T10:43:52.688Z | `review.post_refused` | older-half |
| 22075 | 2026-12-12T10:44:11.172Z | `review.post_refused` | older-half |
| 22099 | 2026-12-12T14:33:09.148Z | `review.post_refused` | older-half |
| 22113 | 2026-12-13T02:23:32.062Z | `review.post_refused` | older-half |
| 22117 | 2026-12-12T21:51:41.120Z | `review.post_refused` | older-half |
| 22120 | 2026-12-12T22:16:07.265Z | `automerge.arm_failed` | older-half |
| 22130 | 2026-12-13T05:05:41.538Z | `automerge.arm_failed` | older-half |
| 22135 | 2026-12-13T14:13:12.999Z | `sweep.repeat_escalated` | older-half |
| 22136 | 2026-12-13T03:23:44.305Z | `sweep.repeat_escalated` | older-half |
| 22138 | 2026-12-13T04:10:44.915Z | `sweep.repeat_escalated` | older-half |
| 22140 | 2026-12-13T04:38:56.599Z | `sweep.repeat_escalated` | older-half |
| 22144 | 2026-12-13T01:45:34.325Z | `review.post_refused` | older-half |
| 22145 | 2026-12-13T12:31:37.477Z | `review.post_refused` | older-half |
| 22146 | 2026-12-13T02:32:12.057Z | `review.post_refused` | older-half |
| 22153 | 2026-12-13T09:05:34.888Z | `review.post_refused` | older-half |
| 22167 | 2026-12-13T12:47:23.094Z | `review.post_refused` | older-half |
| 22168 | 2026-12-13T14:06:25.626Z | `sweep.repeat_escalated` | older-half |
| 22173 | 2026-12-13T13:46:41.185Z | `review.post_refused` | older-half |
| 22176 | 2026-12-13T14:36:36.059Z | `review.post_refused` | older-half |
| 22179 | 2026-12-13T15:13:13.053Z | `review.post_refused` | older-half |
| 22189 | 2026-12-13T18:52:04.783Z | `automerge.arm_failed` | older-half |
| 22191 | 2026-12-14T02:13:14.222Z | `sweep.repeat_escalated` | older-half |
| 22192 | 2026-12-14T09:21:14.457Z | `sweep.repeat_escalated` | older-half |
| 22193 | 2026-12-14T02:17:57.170Z | `sweep.repeat_escalated` | older-half |
| 22194 | 2026-12-14T02:13:29.950Z | `sweep.repeat_escalated` | older-half |
| 22195 | 2026-12-14T02:18:22.531Z | `sweep.repeat_escalated` | older-half |
| 22197 | 2026-12-14T09:21:14.468Z | `sweep.repeat_escalated` | older-half |
| 22198 | 2026-12-14T02:55:01.254Z | `sweep.repeat_escalated` | older-half |
| 22199 | 2026-12-14T09:21:14.469Z | `sweep.repeat_escalated` | older-half |
| 22200 | 2026-12-14T02:06:09.035Z | `sweep.repeat_escalated` | older-half |
| 22203 | 2026-12-14T09:24:40.655Z | `sweep.repeat_escalated` | older-half |
| 22205 | 2026-12-14T02:17:57.161Z | `sweep.repeat_escalated` | older-half |
| 22207 | 2026-12-14T02:17:57.161Z | `sweep.repeat_escalated` | older-half |
| 22208 | 2026-12-14T02:17:57.161Z | `sweep.repeat_escalated` | older-half |
| 22210 | 2026-12-14T02:57:01.339Z | `sweep.repeat_escalated` | older-half |
| 22212 | 2026-12-14T02:57:01.339Z | `sweep.repeat_escalated` | older-half |
| 22213 | 2026-12-14T03:46:35.373Z | `sweep.repeat_escalated` | older-half |
| 22214 | 2026-12-14T07:39:18.029Z | `sweep.repeat_escalated` | older-half |
| 22215 | 2026-12-14T07:39:41.577Z | `sweep.repeat_escalated` | older-half |
| 22216 | 2026-12-14T07:46:53.338Z | `sweep.repeat_escalated` | older-half |
| 22217 | 2026-12-14T08:39:31.599Z | `sweep.repeat_escalated` | older-half |
| 22218 | 2026-12-14T08:49:04.971Z | `sweep.repeat_escalated` | older-half |
| 22219 | 2026-12-14T08:58:00.478Z | `sweep.repeat_escalated` | older-half |
| 22220 | 2026-12-14T09:05:31.928Z | `sweep.repeat_escalated` | older-half |
| 22221 | 2026-12-14T09:07:05.435Z | `sweep.repeat_escalated` | older-half |
| 22222 | 2026-12-14T09:13:20.053Z | `sweep.repeat_escalated` | older-half |
| 22223 | 2026-12-14T09:32:06.818Z | `sweep.repeat_escalated` | older-half |
| 22224 | 2026-12-14T09:35:28.540Z | `sweep.repeat_escalated` | older-half |
| 22227 | 2026-12-14T09:21:14.456Z | `sweep.repeat_escalated` | older-half |
| 22228 | 2026-12-14T09:26:11.426Z | `review.post_refused` | older-half |
| 22229 | 2026-12-14T09:21:14.466Z | `sweep.repeat_escalated` | older-half |
| 22230 | 2026-12-14T09:33:56.653Z | `sweep.repeat_escalated` | older-half |
| 22239 | 2026-12-14T16:11:38.927Z | `review.post_refused` | older-half |
| 22254 | 2026-12-14T21:23:40.345Z | `review.post_refused` | older-half |
| 22255 | 2026-12-14T21:27:10.526Z | `review.post_refused` | older-half |
| 22268 | 2026-12-15T03:21:18.325Z | `review.post_refused` | older-half |
| 22279 | 2026-12-15T09:01:53.660Z | `sweep.repeat_escalated` | older-half |
| 22280 | 2026-12-15T04:50:51.360Z | `review.post_refused` | older-half |
| 22288 | 2026-12-15T09:31:40.523Z | `sweep.repeat_escalated` | older-half |
| 22302 | 2026-12-15T08:16:19.519Z | `automerge.arm_failed` | older-half |
| 22318 | 2026-12-15T11:02:34.181Z | `automerge.arm_failed` | older-half |
| 22327 | 2026-12-15T17:49:20.363Z | `automerge.arm_failed` | newer-half |
| 22338 | 2026-12-15T14:24:45.880Z | `review.post_refused` | older-half |
| 22340 | 2026-12-15T14:42:13.174Z | `review.post_refused` | older-half |
| 22348 | 2026-12-15T15:16:58.630Z | `review.post_refused` | older-half |
| 22352 | 2026-12-15T19:53:22.286Z | `review.post_refused` | newer-half |
| 22353 | 2026-12-15T18:13:13.290Z | `review.post_refused` | newer-half |
| 22361 | 2026-12-15T17:57:05.233Z | `review.post_refused` | newer-half |
| 22368 | 2026-12-15T19:18:17.819Z | `review.post_refused` | newer-half |
| 22389 | 2026-12-15T21:33:56.079Z | `review.post_refused` | newer-half |
| 22402 | 2026-12-15T23:35:31.394Z | `sweep.plan_resequence_close.held` | newer-half |
| 22403 | 2026-12-16T07:46:48.316Z | `automerge.arm_failed` | newer-half |
| 22404 | 2026-12-15T22:40:34.305Z | `review.post_refused` | newer-half |
| 22406 | 2026-12-16T08:08:38.635Z | `automerge.arm_failed` | newer-half |
| 22410 | 2026-12-16T00:00:40.134Z | `automerge.arm_failed` | newer-half |
| 22411 | 2026-12-16T04:37:12.273Z | `review.post_refused` | newer-half |
| 22417 | 2026-12-16T03:04:25.981Z | `review.post_refused` | newer-half |
| 22434 | 2026-12-16T04:56:18.752Z | `review.post_refused` | newer-half |
| 22457 | 2026-12-16T06:46:57.061Z | `automerge.arm_failed` | newer-half |
| 22463 | 2026-12-16T07:37:29.827Z | `automerge.arm_failed` | newer-half |
| 22496 | 2026-12-16T12:12:03.192Z | `automerge.arm_failed` | newer-half |
| 22506 | 2026-12-16T16:24:49.159Z | `sweep.repeat_escalated` | newer-half |
| 22509 | 2026-12-16T15:38:58.506Z | `sweep.repeat_escalated` | newer-half |
| 22535 | 2026-12-16T17:29:22.279Z | `automerge.arm_failed` | newer-half |
| 22538 | 2026-12-16T16:26:37.577Z | `automerge.arm_failed` | newer-half |
| 22555 | 2026-12-16T18:40:11.084Z | `automerge.arm_failed` | newer-half |
| 22579 | 2026-12-16T21:22:24.889Z | `automerge.arm_failed` | newer-half |
| 22630 | 2026-12-17T04:53:49.690Z | `sweep.repeat_escalated` | newer-half |
| 22646 | 2026-12-17T06:45:03.754Z | `automerge.arm_failed` | newer-half |
| 22656 | 2026-12-17T08:28:31.936Z | `automerge.arm_failed` | newer-half |
| 22664 | 2026-12-17T10:36:02.385Z | `automerge.arm_failed` | newer-half |
| 22668 | 2026-12-17T13:24:45.669Z | `sweep.repeat_escalated` | newer-half |
| 22677 | 2026-12-17T13:49:07.467Z | `automerge.arm_failed` | newer-half |
| 22685 | 2026-12-17T21:20:13.125Z | `review.post_refused` | newer-half |
| 22686 | 2026-12-17T17:27:44.085Z | `sweep.repeat_escalated` | newer-half |
| 22698 | 2026-12-17T19:43:44.013Z | `review.post_refused` | newer-half |
| 22710 | 2026-12-18T13:17:55.415Z | `review.post_refused` | newer-half |
| 22733 | 2026-12-18T10:34:48.341Z | `sweep.repeat_escalated` | newer-half |
| 22743 | 2026-12-18T11:31:25.341Z | `sweep.repeat_escalated` | newer-half |

## OBSERVED

- The 150 staged rows reconcile with the summary by step. The half totals cover 67 and 40 distinct PR numbers respectively, with PR 22340 appearing in both halves.
- All five close-candidate rows are newer-half `sweep.plan_resequence_close.held` rows for PR 22402. Each names open PR 22407 for the unmet dependency as the reason for the hold.
- `sweep.repeat_escalated` fell from 54 rows across 38 PRs to 10 rows across eight PRs, with zero PR overlap for that step. All 64 rows recorded a streak of 50.
- `automerge.arm_failed` rose from 8 rows to 17. Rows reporting missing CodeQL configuration rose from 2 to 9. `review.post_refused` fell from 34 rows to 19, and changed-input refusals accounted for 11 rows in each half.

## INFERRED

- The five close-candidate rows record repeated holds on one PR. The [sweep producer](../../src/lib/sweep.ts) describes the hold as leaving the candidate open while the dependency remains unresolved.
- The stall tally measures occurrences of the five selected ledger steps. Repeated events on the same PR contribute to the row counts.

## COULDN'T-VERIFY

- The staged extract leaves the eventual disposition of PR 22402 and the current PR states unverified.
- The ten selected steps supply neither the population of eligible PRs for a stall rate nor a census of successful closures. Coverage comes from the staging summary for the sources it read.
