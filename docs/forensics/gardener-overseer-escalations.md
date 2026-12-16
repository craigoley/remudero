# Gardener overseer escalations

The scout's November 12, 2026 filing counted **22 escalation rows** across seven days.
Queue judge accounted for 9 under two recorded labels, followed by ci-friction with 3,
redesign and flake_incident with 2 each, and six gardeners with 1 each. The rows comprise
14 persistent failures and 8 silences. GitHub recorded 21 issues. One issue received two
escalations from separately tracked overseer episodes.

## Reconstructing the scout window

The original W1-T12435 filing records 7 rows in the older half and 15 in the newer
half of a trailing seven-day window. The filing PR opened at
`2026-11-12T20:21:11Z`. Replaying
[`scoutSymptoms`](../../src/lib/scout-gardener.ts#L378) from the checked-out source
at that timestamp selects 7 rows in `[2026-11-05T20:21:11Z, 2026-11-09T08:21:11Z)`
and 15 in `[2026-11-09T08:21:11Z, 2026-11-12T20:21:11Z]`.
Scanning every timestamp at which a row enters, changes halves, or leaves the window
yields the same 22 members for every cutoff that reproduces 7/15. Those cutoffs run from
`2026-11-12T17:33:49.596Z` inclusive to `2026-11-12T23:04:40.505Z` exclusive.
The exact scout clock reading is unavailable. The row membership is reconstructed from
the archived count, the filing time, and the supplied rows.
[Original scout filing and merge](https://github.com/craigoley/remudero/pull/18203/files)

The supplied W1-T16254 export contains 74 rows of `gardener_overseer.escalated` from
`2026-11-01T12:32:24.357Z` inclusive to `2026-12-16T12:32:24.357Z` exclusive.
Its coverage summary reports 1 live source, 0 plain archives, 498 gzip archives,
0 unread archives, and a newest matching timestamp of `2026-12-14T15:19:09.969Z`.
The other 52 rows fall outside the reconstructed scout window. The December 6 closure
of the build PR came after the original scout measurement.
[Closed build PR](https://github.com/craigoley/remudero/pull/21730)

## Row evidence

**row-level attribution table: 22/22** reconstructed scout rows. Line numbers are
one-based in `W1-T16254.ledger.ndjson`. Times are UTC in 2026. The episode column
gives the persisted start time reported by issue revalidation when available. A
recovery comment supplies a passing observation when revalidation omitted the start.
Failure streaks and silence durations come from the issue titles. The second
`#17298` row uses the dedup comment because the title describes the first delivery.

| Export line | Escalated (UTC) | Recorded gardener | Failure pattern | Episode evidence |
| ---: | --- | --- | --- | --- |
| 4 | 11-06 09:28:29.864 | `scout` | 7 failures. Landing PR did not open. Specific refusal or timeout unknown. | Since 11-06 03:47:06.042 [#17026](https://github.com/craigoley/remudero/issues/17026#issuecomment-6681735185) |
| 5 | 11-07 01:12:48.704 | `queue_judge` | 15h silence | Since 11-06 18:54:19.091 [#17113](https://github.com/craigoley/remudero/issues/17113#issuecomment-6700986532) |
| 6 | 11-07 03:21:51.263 | `gate` | 6h silence | Since 11-07 01:08:02.451 [#17126](https://github.com/craigoley/remudero/issues/17126#issuecomment-6702265471) |
| 7 | 11-07 05:18:50.373 | `ci-friction` | 6 failures. Exit 1. | Since 11-07 01:08:02.490 [#17136](https://github.com/craigoley/remudero/issues/17136#issuecomment-6703796958) |
| 8 | 11-08 05:00:26.206 | `queue-judge` | 3 failures. Exit 1. Initial issue delivery. | Since 11-08 03:10:49.478 [#17298](https://github.com/craigoley/remudero/issues/17298#issuecomment-6717982286) |
| 9 | 11-08 23:39:29.911 | `ci-friction` | 6 failures. Exit 1. | Since 11-08 14:59:25.572 [#17451](https://github.com/craigoley/remudero/issues/17451#issuecomment-6735014165) |
| 10 | 11-08 23:43:35.593 | `queue_judge` | 17h silence | Since 11-08 14:59:25.602 [#17452](https://github.com/craigoley/remudero/issues/17452#issuecomment-6735012682) |
| 11 | 11-09 11:04:40.504 | `queue-judge` | Exit 1. Repeat delivery to the open issue. | Since 11-09 05:09:46.522 [#17298](https://github.com/craigoley/remudero/issues/17298#issuecomment-6739626639) |
| 12 | 11-09 11:06:30.791 | `redesign` | 4 failures. Exit 1. | Since 11-08 03:10:49.478 at first revalidation [#17506](https://github.com/craigoley/remudero/issues/17506#issuecomment-6739121985) |
| 13 | 11-09 21:20:30.785 | `flake_incident` | 6 failures. Exit 1. | Since 11-09 12:34:48.612 [#17560](https://github.com/craigoley/remudero/issues/17560#issuecomment-6752269485) |
| 16 | 11-10 00:40:18.014 | `knowledge` | 3h silence | Since 11-09 17:33:31.633 [#17570](https://github.com/craigoley/remudero/issues/17570#issuecomment-6756139200) |
| 17 | 11-10 00:45:12.528 | `host_resource` | 3h silence | Since 11-09 17:33:31.700 [#17572](https://github.com/craigoley/remudero/issues/17572#issuecomment-6756136604) |
| 18 | 11-10 00:50:27.450 | `hot-file` | 3h silence | Since 11-09 17:33:31.691 [#17573](https://github.com/craigoley/remudero/issues/17573#issuecomment-6756135300) |
| 19 | 11-10 03:36:34.779 | `backlog` | 4 failures. Exit 1. | Start unknown. Passing observation 11-10 14:17:09.560 [#17589](https://github.com/craigoley/remudero/issues/17589#issuecomment-6772788153) |
| 14 | 11-10 12:44:36.891 | `queue_judge` | 24h silence | Since 11-09 21:20:30.837 [#17643](https://github.com/craigoley/remudero/issues/17643#issuecomment-6776597026) |
| 15 | 11-10 16:25:21.030 | `queue-judge` | 6 failures. Exit 1. | Since 11-10 12:34:00.787 [#17670](https://github.com/craigoley/remudero/issues/17670#issuecomment-6776588361) |
| 20 | 11-11 07:57:02.756 | `redesign` | 4 failures. Exit 1. | Since 11-11 02:13:19.329 [#17873](https://github.com/craigoley/remudero/issues/17873#issuecomment-6791701098) |
| 21 | 11-11 17:11:03.121 | `queue-judge` | 10 failures. Exit 1. | Since 11-11 12:59:30.360 [#17975](https://github.com/craigoley/remudero/issues/17975#issuecomment-6802742547) |
| 22 | 11-11 18:01:45.368 | `flake_incident` | 5 failures. Latest reason `sizing`. Specific check unknown. | Since 11-11 15:59:25.206 [#17983](https://github.com/craigoley/remudero/issues/17983#issuecomment-6803568929) |
| 23 | 11-11 18:04:33.163 | `ci-friction` | 5 failures. Exit 1. | Since 11-11 15:59:25.210 [#17984](https://github.com/craigoley/remudero/issues/17984#issuecomment-6803567913) |
| 24 | 11-12 01:44:39.349 | `queue_judge` | 14h silence | Start unknown. Passing observation 11-12 01:58:23.648 [#18044](https://github.com/craigoley/remudero/issues/18044#issuecomment-6813682796) |
| 25 | 11-12 17:33:49.596 | `queue-judge` | 13 failures. Malformed judge answer. | Since 11-12 14:26:10.384 [#18190](https://github.com/craigoley/remudero/issues/18190#issuecomment-6832300313) |

## Rows, deliveries, and episodes

The overseer records a new unhealthy state for each gardener and kind, applies a
heal on a later pass, then escalates once when the condition persists past the heal.
For a failure, the streak must grow. For a silence, it must persist for another
cadence. Recovery clears episode state and can close the issue. Issue revalidation
reads the currently persisted episode. Its comment can therefore describe a later
episode if the state has changed while the issue remains open.
[`runGardenerOverseer` liveness loop](../../src/lib/gardener-overseer.ts#L773) ·
[`livenessVerdictFromOverseerState`](../../src/lib/issue-revalidation-garden.ts#L1210)

Lines 8 and 11 share issue #17298 but have different overseer run IDs and different
persisted episode starts about 26 hours apart. The second delivery explicitly says
it appended to the open issue and names the same run as line 11. A recovery comment
then cites the November 9 12:16 pass. Issue reuse explains the difference between
22 escalation rows and 21 issues. The two state observations support two tracked
episodes on that issue. They leave open whether one underlying outage spanned both.
[#17298 repeated delivery](https://github.com/craigoley/remudero/issues/17298#issuecomment-6738457217) ·
[#17298 recovery](https://github.com/craigoley/remudero/issues/17298#issuecomment-6740824629)

Three ci-friction escalations went to separate issues with a reported recovery
between successive escalations.
[#17136 recovery](https://github.com/craigoley/remudero/issues/17136#issuecomment-6704087049) ·
[#17451 recovery](https://github.com/craigoley/remudero/issues/17451#issuecomment-6736610602)

Queue judge has 5 failure rows under `queue-judge`
and 4 silence rows under `queue_judge`. The registered name and scorecard prefix
use those different spellings. For two failure/silence pairs, closure comments
cite exactly the same passing timestamp, evidence of a shared recovery. Treat
the pairs as overlapping observations of the same gardener when judging impact.
The export has escalation events only, so an exact count of underlying outages
across both labels, hosts, and gardeners is unavailable.
[Registry](../../src/lib/garden-registry.ts#L88) ·
[Queue judge telemetry](../../src/lib/queue-judge-gardener.ts#L42) ·
[#17670 recovery](https://github.com/craigoley/remudero/issues/17670#issuecomment-6790401910) ·
[#17643 recovery](https://github.com/craigoley/remudero/issues/17643#issuecomment-6791512639) ·
[#17975 recovery](https://github.com/craigoley/remudero/issues/17975#issuecomment-6812397789) ·
[#18044 recovery](https://github.com/craigoley/remudero/issues/18044#issuecomment-6813682796)

## Source decision

**source-fix recommendation: none.** Eleven failures carry the same exit-only
diagnostic across five gardeners. The overseer emits that fallback when the latest
failed registry pass supplies no error, reason, or heap-exhaustion indication.
The eight silence rows report elapsed time without observed activity. The remaining
three failures name different symptoms. The scout's landing did not open, flake
incident reported sizing, and one queue-judge episode reported an unreadable answer.
The current queue-judge reader already distinguishes missing JSON from a missing
moves list and reports its answer-shape failures. The garden child now also emits
its first logged failure to stderr so the parent can retain a cause. These records
give no basis to assign the eleven older exit-only rows to any of those paths or
to pick a further source change. The episode and issue evidence supports keeping
the notice, heal, and escalation behavior.
[`judgeHealth`](../../src/lib/gardener-overseer.ts#L370) ·
[`readQueueJudgeAnswer`](../../src/lib/queue-judge-gardener.ts#L412) ·
[`gardenFailureObserver`](../../src/run-task.ts#L28700) ·
[Parent pass ledger writer](../../src/lib/garden-registry.ts#L586)
