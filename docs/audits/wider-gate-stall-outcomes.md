# GitHub outcomes for replayed stalls and close candidates

GitHub outcomes for 106 replayed PRs and the inferred count of stalls a wider gate would have ended.

The [Per-PR table in wider-gate-stall-replay.md](wider-gate-stall-replay.md#per-pr-table) at `origin/main` (`14d06ab6cfd82ba651a972f081092f3e982e0553`) supplies all 106 PRs, with one row per PR. Each row keeps its first selected timestamp, step, and half.

## GitHub reads and classification

On 2026-12-19 UTC, GitHub's `get_pr_info` returned `state`, `merged`, `merged_at`, and `closed_at` for each linked repository and PR number below. Re-run a row's metadata read with `gh pr view <PR number> --repo <owner/repo> --json state,mergedAt,closedAt`, substituting the values in its first column. GitHub's connector reports merged PRs as `closed` with `merged: true`. The CLI reports their state as `MERGED`.

- **ENDED-MERGED** means the merge is the first terminal event observed strictly after the replay timestamp.
- **ENDED-CLOSED** means a closure without merge is the first terminal event observed strictly after the replay timestamp.
- **STILL-OPEN** means the read reports the PR open and the available evidence shows no earlier terminal event after the replay timestamp.
- **UNOBSERVED** covers a failed, throttled, or unavailable outcome read and a terminal PR whose returned outcome timestamp is at or before the replay timestamp. The per-PR evidence identifies which case applies.

To check for earlier closes and reopens, I inspected the visible conversation timelines for all 99 `craigoley/remudero` PRs using the links below. For nine with no matching terminal event visible in the page, I also read GitHub's paginated `GET /repos/craigoley/remudero/issues/<PR number>/events?per_page=100` endpoint (#22213, #22215, #22268, #22389, #22411, #22417, #22457, #22646, and #22668). The pages or API events corroborated all 99 public PR outcomes, including the three unmerged closures. The supplementary reads showed no close followed by a reopen. The seven ops and sandbox rows use PR metadata.

## Counts by first-row step and half

Each PR contributes once. Steps absent from the input table contribute zero in both halves.

| First-row half | Replay step | ENDED-MERGED | ENDED-CLOSED | STILL-OPEN | UNOBSERVED | PRs |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| older-half | `sweep.repeat_escalated` | 37 | 0 | 0 | 0 | 37 |
| older-half | `automerge.arm_failed` | 5 | 0 | 0 | 0 | 5 |
| older-half | `review.cannot_evaluate_escalated` | 0 | 2 | 0 | 0 | 2 |
| older-half | `review.post_refused` | 13 | 0 | 0 | 10 | 23 |
| older-half | `sweep.plan_resequence_close.held` | 0 | 0 | 0 | 0 | 0 |
| **older-half** | **Subtotal** | 55 | 2 | 0 | 10 | 67 |
| newer-half | `sweep.repeat_escalated` | 5 | 2 | 0 | 0 | 7 |
| newer-half | `automerge.arm_failed` | 12 | 1 | 0 | 2 | 15 |
| newer-half | `review.cannot_evaluate_escalated` | 0 | 0 | 0 | 0 | 0 |
| newer-half | `review.post_refused` | 9 | 0 | 0 | 7 | 16 |
| newer-half | `sweep.plan_resequence_close.held` | 1 | 0 | 0 | 0 | 1 |
| **newer-half** | **Subtotal** | 27 | 3 | 0 | 9 | 39 |
| **Both halves** | **Total** | 82 | 5 | 0 | 19 | 106 |

## Per-PR outcomes

| GitHub PR | First row (UTC) | Replay step | First-row half | GitHub outcome (UTC) | Classification |
| --- | --- | --- | --- | --- | --- |
| [craigoley/remudero-sandbox#25](https://github.com/craigoley/remudero-sandbox/pull/25) | 2026-12-13T08:27:23.091Z | `review.cannot_evaluate_escalated` | older-half | Closed 2026-12-15T20:18:33Z | ENDED-CLOSED |
| [craigoley/remudero-sandbox#26](https://github.com/craigoley/remudero-sandbox/pull/26) | 2026-12-13T17:05:40.328Z | `review.cannot_evaluate_escalated` | older-half | Closed 2026-12-15T20:18:35Z | ENDED-CLOSED |
| [craigoley/remudero-ops#4308](https://github.com/craigoley/remudero-ops/pull/4308) | 2026-12-15T11:35:53.633Z | `review.post_refused` | older-half | Merged 2026-12-15T11:35:51Z (before replay row) | UNOBSERVED |
| [craigoley/remudero-ops#4706](https://github.com/craigoley/remudero-ops/pull/4706) | 2026-12-17T04:47:59.406Z | `review.post_refused` | newer-half | Merged 2026-12-17T04:47:55Z (before replay row) | UNOBSERVED |
| [craigoley/remudero-ops#4894](https://github.com/craigoley/remudero-ops/pull/4894) | 2026-12-18T06:58:17.471Z | `review.post_refused` | newer-half | Merged 2026-12-18T06:58:16Z (before replay row) | UNOBSERVED |
| [craigoley/remudero-ops#4994](https://github.com/craigoley/remudero-ops/pull/4994) | 2026-12-18T19:51:22.127Z | `review.post_refused` | newer-half | Merged 2026-12-18T19:51:21Z (before replay row) | UNOBSERVED |
| [craigoley/remudero-ops#5023](https://github.com/craigoley/remudero-ops/pull/5023) | 2026-12-18T23:43:25.350Z | `review.post_refused` | newer-half | Merged 2026-12-18T23:43:24Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22074](https://github.com/craigoley/remudero/pull/22074) | 2026-12-12T10:43:52.688Z | `review.post_refused` | older-half | Merged 2026-12-12T10:39:04Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22075](https://github.com/craigoley/remudero/pull/22075) | 2026-12-12T10:44:11.172Z | `review.post_refused` | older-half | Merged 2026-12-12T10:35:44Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22099](https://github.com/craigoley/remudero/pull/22099) | 2026-12-12T14:33:09.148Z | `review.post_refused` | older-half | Merged 2026-12-12T14:24:00Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22113](https://github.com/craigoley/remudero/pull/22113) | 2026-12-13T02:23:32.062Z | `review.post_refused` | older-half | Merged 2026-12-13T02:18:24Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22117](https://github.com/craigoley/remudero/pull/22117) | 2026-12-12T21:51:41.120Z | `review.post_refused` | older-half | Merged 2026-12-12T19:58:37Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22120](https://github.com/craigoley/remudero/pull/22120) | 2026-12-12T22:16:07.265Z | `automerge.arm_failed` | older-half | Merged 2026-12-13T00:20:49Z | ENDED-MERGED |
| [craigoley/remudero#22130](https://github.com/craigoley/remudero/pull/22130) | 2026-12-13T05:05:41.538Z | `automerge.arm_failed` | older-half | Merged 2026-12-13T08:02:11Z | ENDED-MERGED |
| [craigoley/remudero#22135](https://github.com/craigoley/remudero/pull/22135) | 2026-12-13T14:13:12.999Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-13T19:30:40Z | ENDED-MERGED |
| [craigoley/remudero#22136](https://github.com/craigoley/remudero/pull/22136) | 2026-12-13T03:23:44.305Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-13T07:33:44Z | ENDED-MERGED |
| [craigoley/remudero#22138](https://github.com/craigoley/remudero/pull/22138) | 2026-12-13T04:10:44.915Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-13T08:12:17Z | ENDED-MERGED |
| [craigoley/remudero#22140](https://github.com/craigoley/remudero/pull/22140) | 2026-12-13T04:38:56.599Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-13T06:04:24Z | ENDED-MERGED |
| [craigoley/remudero#22144](https://github.com/craigoley/remudero/pull/22144) | 2026-12-13T01:45:34.325Z | `review.post_refused` | older-half | Merged 2026-12-13T02:02:08Z | ENDED-MERGED |
| [craigoley/remudero#22145](https://github.com/craigoley/remudero/pull/22145) | 2026-12-13T12:31:37.477Z | `review.post_refused` | older-half | Merged 2026-12-13T12:31:34Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22146](https://github.com/craigoley/remudero/pull/22146) | 2026-12-13T02:32:12.057Z | `review.post_refused` | older-half | Merged 2026-12-13T02:45:07Z | ENDED-MERGED |
| [craigoley/remudero#22153](https://github.com/craigoley/remudero/pull/22153) | 2026-12-13T09:05:34.888Z | `review.post_refused` | older-half | Merged 2026-12-13T08:12:45Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22167](https://github.com/craigoley/remudero/pull/22167) | 2026-12-13T12:47:23.094Z | `review.post_refused` | older-half | Merged 2026-12-13T12:55:31Z | ENDED-MERGED |
| [craigoley/remudero#22168](https://github.com/craigoley/remudero/pull/22168) | 2026-12-13T14:06:25.626Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-13T18:51:43Z | ENDED-MERGED |
| [craigoley/remudero#22173](https://github.com/craigoley/remudero/pull/22173) | 2026-12-13T13:46:41.185Z | `review.post_refused` | older-half | Merged 2026-12-13T14:51:47Z | ENDED-MERGED |
| [craigoley/remudero#22176](https://github.com/craigoley/remudero/pull/22176) | 2026-12-13T14:36:36.059Z | `review.post_refused` | older-half | Merged 2026-12-13T15:38:14Z | ENDED-MERGED |
| [craigoley/remudero#22179](https://github.com/craigoley/remudero/pull/22179) | 2026-12-13T15:13:13.053Z | `review.post_refused` | older-half | Merged 2026-12-13T17:43:03Z | ENDED-MERGED |
| [craigoley/remudero#22189](https://github.com/craigoley/remudero/pull/22189) | 2026-12-13T18:52:04.783Z | `automerge.arm_failed` | older-half | Merged 2026-12-14T22:23:20Z | ENDED-MERGED |
| [craigoley/remudero#22191](https://github.com/craigoley/remudero/pull/22191) | 2026-12-14T02:13:14.222Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T20:45:18Z | ENDED-MERGED |
| [craigoley/remudero#22192](https://github.com/craigoley/remudero/pull/22192) | 2026-12-14T09:21:14.457Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T15:07:33Z | ENDED-MERGED |
| [craigoley/remudero#22193](https://github.com/craigoley/remudero/pull/22193) | 2026-12-14T02:17:57.170Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-15T02:41:34Z | ENDED-MERGED |
| [craigoley/remudero#22194](https://github.com/craigoley/remudero/pull/22194) | 2026-12-14T02:13:29.950Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T22:22:24Z | ENDED-MERGED |
| [craigoley/remudero#22195](https://github.com/craigoley/remudero/pull/22195) | 2026-12-14T02:18:22.531Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T18:43:40Z | ENDED-MERGED |
| [craigoley/remudero#22197](https://github.com/craigoley/remudero/pull/22197) | 2026-12-14T09:21:14.468Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T21:06:42Z | ENDED-MERGED |
| [craigoley/remudero#22198](https://github.com/craigoley/remudero/pull/22198) | 2026-12-14T02:55:01.254Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T22:58:44Z | ENDED-MERGED |
| [craigoley/remudero#22199](https://github.com/craigoley/remudero/pull/22199) | 2026-12-14T09:21:14.469Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T23:52:18Z | ENDED-MERGED |
| [craigoley/remudero#22200](https://github.com/craigoley/remudero/pull/22200) | 2026-12-14T02:06:09.035Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T04:14:03Z | ENDED-MERGED |
| [craigoley/remudero#22203](https://github.com/craigoley/remudero/pull/22203) | 2026-12-14T09:24:40.655Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-15T02:07:56Z | ENDED-MERGED |
| [craigoley/remudero#22205](https://github.com/craigoley/remudero/pull/22205) | 2026-12-14T02:17:57.161Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T22:22:31Z | ENDED-MERGED |
| [craigoley/remudero#22207](https://github.com/craigoley/remudero/pull/22207) | 2026-12-14T02:17:57.161Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T18:43:27Z | ENDED-MERGED |
| [craigoley/remudero#22208](https://github.com/craigoley/remudero/pull/22208) | 2026-12-14T02:17:57.161Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T22:09:54Z | ENDED-MERGED |
| [craigoley/remudero#22210](https://github.com/craigoley/remudero/pull/22210) | 2026-12-14T02:57:01.339Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T22:34:16Z | ENDED-MERGED |
| [craigoley/remudero#22212](https://github.com/craigoley/remudero/pull/22212) | 2026-12-14T02:57:01.339Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T11:43:41Z | ENDED-MERGED |
| [craigoley/remudero#22213](https://github.com/craigoley/remudero/pull/22213) | 2026-12-14T03:46:35.373Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-15T01:44:47Z | ENDED-MERGED |
| [craigoley/remudero#22214](https://github.com/craigoley/remudero/pull/22214) | 2026-12-14T07:39:18.029Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-15T01:16:00Z | ENDED-MERGED |
| [craigoley/remudero#22215](https://github.com/craigoley/remudero/pull/22215) | 2026-12-14T07:39:41.577Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-15T00:31:25Z | ENDED-MERGED |
| [craigoley/remudero#22216](https://github.com/craigoley/remudero/pull/22216) | 2026-12-14T07:46:53.338Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T23:11:00Z | ENDED-MERGED |
| [craigoley/remudero#22217](https://github.com/craigoley/remudero/pull/22217) | 2026-12-14T08:39:31.599Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T14:54:48Z | ENDED-MERGED |
| [craigoley/remudero#22218](https://github.com/craigoley/remudero/pull/22218) | 2026-12-14T08:49:04.971Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T15:02:28Z | ENDED-MERGED |
| [craigoley/remudero#22219](https://github.com/craigoley/remudero/pull/22219) | 2026-12-14T08:58:00.478Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T15:06:09Z | ENDED-MERGED |
| [craigoley/remudero#22220](https://github.com/craigoley/remudero/pull/22220) | 2026-12-14T09:05:31.928Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T15:10:54Z | ENDED-MERGED |
| [craigoley/remudero#22221](https://github.com/craigoley/remudero/pull/22221) | 2026-12-14T09:07:05.435Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T15:16:05Z | ENDED-MERGED |
| [craigoley/remudero#22222](https://github.com/craigoley/remudero/pull/22222) | 2026-12-14T09:13:20.053Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T15:18:19Z | ENDED-MERGED |
| [craigoley/remudero#22223](https://github.com/craigoley/remudero/pull/22223) | 2026-12-14T09:32:06.818Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T20:12:35Z | ENDED-MERGED |
| [craigoley/remudero#22224](https://github.com/craigoley/remudero/pull/22224) | 2026-12-14T09:35:28.540Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T15:35:09Z | ENDED-MERGED |
| [craigoley/remudero#22227](https://github.com/craigoley/remudero/pull/22227) | 2026-12-14T09:21:14.456Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T12:20:55Z | ENDED-MERGED |
| [craigoley/remudero#22228](https://github.com/craigoley/remudero/pull/22228) | 2026-12-14T09:26:11.426Z | `review.post_refused` | older-half | Merged 2026-12-14T07:35:40Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22229](https://github.com/craigoley/remudero/pull/22229) | 2026-12-14T09:21:14.466Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T18:50:08Z | ENDED-MERGED |
| [craigoley/remudero#22230](https://github.com/craigoley/remudero/pull/22230) | 2026-12-14T09:33:56.653Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-14T11:55:48Z | ENDED-MERGED |
| [craigoley/remudero#22239](https://github.com/craigoley/remudero/pull/22239) | 2026-12-14T16:11:38.927Z | `review.post_refused` | older-half | Merged 2026-12-14T17:30:45Z | ENDED-MERGED |
| [craigoley/remudero#22254](https://github.com/craigoley/remudero/pull/22254) | 2026-12-14T21:23:40.345Z | `review.post_refused` | older-half | Merged 2026-12-14T21:23:15Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22255](https://github.com/craigoley/remudero/pull/22255) | 2026-12-14T21:27:10.526Z | `review.post_refused` | older-half | Merged 2026-12-14T22:22:58Z | ENDED-MERGED |
| [craigoley/remudero#22268](https://github.com/craigoley/remudero/pull/22268) | 2026-12-15T03:21:18.325Z | `review.post_refused` | older-half | Merged 2026-12-15T07:14:54Z | ENDED-MERGED |
| [craigoley/remudero#22279](https://github.com/craigoley/remudero/pull/22279) | 2026-12-15T09:01:53.660Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-15T09:52:18Z | ENDED-MERGED |
| [craigoley/remudero#22280](https://github.com/craigoley/remudero/pull/22280) | 2026-12-15T04:50:51.360Z | `review.post_refused` | older-half | Merged 2026-12-15T05:34:46Z | ENDED-MERGED |
| [craigoley/remudero#22288](https://github.com/craigoley/remudero/pull/22288) | 2026-12-15T09:31:40.523Z | `sweep.repeat_escalated` | older-half | Merged 2026-12-15T12:39:45Z | ENDED-MERGED |
| [craigoley/remudero#22302](https://github.com/craigoley/remudero/pull/22302) | 2026-12-15T08:16:19.519Z | `automerge.arm_failed` | older-half | Merged 2026-12-15T09:03:45Z | ENDED-MERGED |
| [craigoley/remudero#22318](https://github.com/craigoley/remudero/pull/22318) | 2026-12-15T11:02:34.181Z | `automerge.arm_failed` | older-half | Merged 2026-12-15T12:53:29Z | ENDED-MERGED |
| [craigoley/remudero#22327](https://github.com/craigoley/remudero/pull/22327) | 2026-12-15T17:49:20.363Z | `automerge.arm_failed` | newer-half | Merged 2026-12-15T20:37:56Z | ENDED-MERGED |
| [craigoley/remudero#22338](https://github.com/craigoley/remudero/pull/22338) | 2026-12-15T14:24:45.880Z | `review.post_refused` | older-half | Merged 2026-12-15T15:28:52Z | ENDED-MERGED |
| [craigoley/remudero#22340](https://github.com/craigoley/remudero/pull/22340) | 2026-12-15T14:42:13.174Z | `review.post_refused` | older-half | Merged 2026-12-16T00:31:06Z | ENDED-MERGED |
| [craigoley/remudero#22348](https://github.com/craigoley/remudero/pull/22348) | 2026-12-15T15:16:58.630Z | `review.post_refused` | older-half | Merged 2026-12-15T15:26:48Z | ENDED-MERGED |
| [craigoley/remudero#22352](https://github.com/craigoley/remudero/pull/22352) | 2026-12-15T19:53:22.286Z | `review.post_refused` | newer-half | Merged 2026-12-15T20:45:18Z | ENDED-MERGED |
| [craigoley/remudero#22353](https://github.com/craigoley/remudero/pull/22353) | 2026-12-15T18:13:13.290Z | `review.post_refused` | newer-half | Merged 2026-12-15T19:21:41Z | ENDED-MERGED |
| [craigoley/remudero#22361](https://github.com/craigoley/remudero/pull/22361) | 2026-12-15T17:57:05.233Z | `review.post_refused` | newer-half | Merged 2026-12-15T19:37:16Z | ENDED-MERGED |
| [craigoley/remudero#22368](https://github.com/craigoley/remudero/pull/22368) | 2026-12-15T19:18:17.819Z | `review.post_refused` | newer-half | Merged 2026-12-15T19:17:17Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22389](https://github.com/craigoley/remudero/pull/22389) | 2026-12-15T21:33:56.079Z | `review.post_refused` | newer-half | Merged 2026-12-15T23:36:36Z | ENDED-MERGED |
| [craigoley/remudero#22402](https://github.com/craigoley/remudero/pull/22402) | 2026-12-15T23:35:31.394Z | `sweep.plan_resequence_close.held` | newer-half | Merged 2026-12-16T05:14:41Z | ENDED-MERGED |
| [craigoley/remudero#22403](https://github.com/craigoley/remudero/pull/22403) | 2026-12-16T07:46:48.316Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T07:41:16Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22404](https://github.com/craigoley/remudero/pull/22404) | 2026-12-15T22:40:34.305Z | `review.post_refused` | newer-half | Merged 2026-12-16T01:20:45Z | ENDED-MERGED |
| [craigoley/remudero#22406](https://github.com/craigoley/remudero/pull/22406) | 2026-12-16T08:08:38.635Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T07:59:29Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22410](https://github.com/craigoley/remudero/pull/22410) | 2026-12-16T00:00:40.134Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T01:23:43Z | ENDED-MERGED |
| [craigoley/remudero#22411](https://github.com/craigoley/remudero/pull/22411) | 2026-12-16T04:37:12.273Z | `review.post_refused` | newer-half | Merged 2026-12-16T06:04:03Z | ENDED-MERGED |
| [craigoley/remudero#22417](https://github.com/craigoley/remudero/pull/22417) | 2026-12-16T03:04:25.981Z | `review.post_refused` | newer-half | Merged 2026-12-16T04:01:41Z | ENDED-MERGED |
| [craigoley/remudero#22434](https://github.com/craigoley/remudero/pull/22434) | 2026-12-16T04:56:18.752Z | `review.post_refused` | newer-half | Merged 2026-12-16T04:52:37Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22457](https://github.com/craigoley/remudero/pull/22457) | 2026-12-16T06:46:57.061Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T08:55:48Z | ENDED-MERGED |
| [craigoley/remudero#22463](https://github.com/craigoley/remudero/pull/22463) | 2026-12-16T07:37:29.827Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T09:03:40Z | ENDED-MERGED |
| [craigoley/remudero#22496](https://github.com/craigoley/remudero/pull/22496) | 2026-12-16T12:12:03.192Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T12:55:33Z | ENDED-MERGED |
| [craigoley/remudero#22506](https://github.com/craigoley/remudero/pull/22506) | 2026-12-16T16:24:49.159Z | `sweep.repeat_escalated` | newer-half | Closed 2026-12-16T18:03:01Z | ENDED-CLOSED |
| [craigoley/remudero#22509](https://github.com/craigoley/remudero/pull/22509) | 2026-12-16T15:38:58.506Z | `sweep.repeat_escalated` | newer-half | Closed 2026-12-16T19:16:24Z | ENDED-CLOSED |
| [craigoley/remudero#22535](https://github.com/craigoley/remudero/pull/22535) | 2026-12-16T17:29:22.279Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T18:14:11Z | ENDED-MERGED |
| [craigoley/remudero#22538](https://github.com/craigoley/remudero/pull/22538) | 2026-12-16T16:26:37.577Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T17:08:17Z | ENDED-MERGED |
| [craigoley/remudero#22555](https://github.com/craigoley/remudero/pull/22555) | 2026-12-16T18:40:11.084Z | `automerge.arm_failed` | newer-half | Merged 2026-12-16T19:22:13Z | ENDED-MERGED |
| [craigoley/remudero#22579](https://github.com/craigoley/remudero/pull/22579) | 2026-12-16T21:22:24.889Z | `automerge.arm_failed` | newer-half | Closed 2026-12-17T00:48:30Z | ENDED-CLOSED |
| [craigoley/remudero#22630](https://github.com/craigoley/remudero/pull/22630) | 2026-12-17T04:53:49.690Z | `sweep.repeat_escalated` | newer-half | Merged 2026-12-17T05:36:32Z | ENDED-MERGED |
| [craigoley/remudero#22646](https://github.com/craigoley/remudero/pull/22646) | 2026-12-17T06:45:03.754Z | `automerge.arm_failed` | newer-half | Merged 2026-12-17T12:20:10Z | ENDED-MERGED |
| [craigoley/remudero#22656](https://github.com/craigoley/remudero/pull/22656) | 2026-12-17T08:28:31.936Z | `automerge.arm_failed` | newer-half | Merged 2026-12-17T09:09:21Z | ENDED-MERGED |
| [craigoley/remudero#22664](https://github.com/craigoley/remudero/pull/22664) | 2026-12-17T10:36:02.385Z | `automerge.arm_failed` | newer-half | Merged 2026-12-17T11:14:28Z | ENDED-MERGED |
| [craigoley/remudero#22668](https://github.com/craigoley/remudero/pull/22668) | 2026-12-17T13:24:45.669Z | `sweep.repeat_escalated` | newer-half | Merged 2026-12-17T21:00:10Z | ENDED-MERGED |
| [craigoley/remudero#22677](https://github.com/craigoley/remudero/pull/22677) | 2026-12-17T13:49:07.467Z | `automerge.arm_failed` | newer-half | Merged 2026-12-17T13:55:43Z | ENDED-MERGED |
| [craigoley/remudero#22685](https://github.com/craigoley/remudero/pull/22685) | 2026-12-17T21:20:13.125Z | `review.post_refused` | newer-half | Merged 2026-12-17T20:59:18Z (before replay row) | UNOBSERVED |
| [craigoley/remudero#22686](https://github.com/craigoley/remudero/pull/22686) | 2026-12-17T17:27:44.085Z | `sweep.repeat_escalated` | newer-half | Merged 2026-12-17T20:20:14Z | ENDED-MERGED |
| [craigoley/remudero#22698](https://github.com/craigoley/remudero/pull/22698) | 2026-12-17T19:43:44.013Z | `review.post_refused` | newer-half | Merged 2026-12-17T19:48:49Z | ENDED-MERGED |
| [craigoley/remudero#22710](https://github.com/craigoley/remudero/pull/22710) | 2026-12-18T13:17:55.415Z | `review.post_refused` | newer-half | Merged 2026-12-18T13:48:54Z | ENDED-MERGED |
| [craigoley/remudero#22733](https://github.com/craigoley/remudero/pull/22733) | 2026-12-18T10:34:48.341Z | `sweep.repeat_escalated` | newer-half | Merged 2026-12-18T13:24:47Z | ENDED-MERGED |
| [craigoley/remudero#22743](https://github.com/craigoley/remudero/pull/22743) | 2026-12-18T11:31:25.341Z | `sweep.repeat_escalated` | newer-half | Merged 2026-12-18T18:49:14Z | ENDED-MERGED |

## OBSERVED

- All 106 outcome metadata reads succeeded. GitHub returned 101 merges and five closures without merge. Of the merges, 82 followed their first replay row and 19 preceded it. Those 19 account for every UNOBSERVED classification. No outcome metadata read failed or was throttled.
- The close candidate, [craigoley/remudero#22402](https://github.com/craigoley/remudero/pull/22402), merged after its replay row and contributes to the ENDED-MERGED total.

## INFERRED

- **The wider-gate counterfactual is 81 stall PRs** under the filed counting rule, with 55 in the older half and 26 in the newer half. The figure counts ENDED-MERGED rows on stall steps. The one ENDED-MERGED row on the close-candidate step is outside that population.

## COULDN'T-VERIFY

- The available reads leave the earlier close-and-reopen history of the seven ops and sandbox PRs unverified. The five ops merges predate their replay rows. The two sandbox classifications use the recorded closure times as the first observed post-row terminal events.
- These outcomes leave the effect of changing the gate unverified, including which stalls it would have resolved and how much earlier it would have acted.
