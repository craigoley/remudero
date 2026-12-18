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

## DEC-06 SELECTOR — date discrepancy and evidence coverage

Rechecked on December 18 at `7baccce2e1c0cecaa06266844b56370bfcf14d96`.
Local `origin/main` was `e3410070517272a9bab843a9ccf76462b29d9b38`, one commit ahead;
its copy of this document was identical. The three DEC-06 section markers were absent.
The task contract supplied to this worker has no file:line citations and no checkout
task record; the historical filing below is independently readable in git.

**Result: the identifiable 22-row cohort is the November cohort above. A separate
December 6 cohort of 22 has not been established.** GitHub's PR API reports that
[#21730](https://github.com/craigoley/remudero/pull/21730) opened December 5 at
`02:10:40Z`, closed December 6 at `06:45:25Z`, and did not merge. Its body repeats
the 22-row task title. The [closure comment](https://github.com/craigoley/remudero/pull/21730#issuecomment-7453193603)
says the task was retired; it supplies no new ledger selector or measurement cutoff.
Its [last review](https://github.com/craigoley/remudero/pull/21730#issuecomment-7450673636)
records an unmet recurrence criterion despite a passing proof execution. Neither
closing the PR nor passing that proof establishes that the producers recovered.

The original selector is recoverable from
`66a4746443b5f9b235546b49017c9ff79c4baa9b:plan/tasks.d/W1-T12435-scout-gardener-overseer-escalated.yaml`:
`origin: scout:gardener_overseer.escalated`, with 7 older-half and 15 newer-half rows.
At that same commit, `src/lib/scout-gardener.ts` exports `scoutSymptoms` and
`SCOUT_WINDOW_MS = 7 * 24 * 3_600_000`. For this step, the selector accepts finite
row timestamps in `[cutoff - 7 days, cutoff]`, splits at `cutoff - 3.5 days`
(equality belongs to the newer half), and requires `older > 0 && newer >= older`.
Current `scoutSymptoms` additionally excludes `gardener_origin.name === "scout"`;
that exclusion was absent in the filing revision. Do not silently substitute the
current selector for the historical one.

The filing PR's `created_at`, independently retrieved from GitHub, confirms
`2026-11-12T20:21:11Z`. The exact scout cutoff remains unavailable. The interval of
cutoffs and the 22 members reported above are inherited from the prior export replay,
not a new replay in this worker. December 6 `06:45:25Z` is a closure timestamp,
not a recovered measurement cutoff. No December 6 seven-day window was selected here.

| Evidence surface | Coverage checked this run | Positive control and limitation |
| --- | --- | --- |
| Checkout and local main | Read this document at both named SHAs; read the original filing and selector with `git show`. | The filing contains the exact step and 7/15 split; `git grep` finds W1-T16254 in this document. These controls establish readable repository evidence, not readable ledger history. |
| GitHub | Read PRs #18203, #21730 and #22502; read all 21 issue bodies and their first comments pages with `per_page=100`. Each returned only 1–4 comments. | #17298 comment 6738457217 names the repeated delivery and run, and comment 6740824629 reports recovery. The original filing and December closure agree across git and GitHub. |
| Original ledger export | `W1-T16254.ledger.ndjson` and its manifest were not supplied in this checkout. | The preceding report records 74 selected rows, 1 live / 0 plain / 498 gzip sources, 0 unread archives, and newest matching row December 14. Those are prior reported measurements, not freshly verified source coverage or a positive control for this run. |
| Live ledger union | Not accessed: worker policy excludes the host state directory. Live, plain-archive and gzip-archive counts and newest timestamp are unmeasured here. | No live-ledger positive control was possible. This is unavailable evidence, not zero matching rows or zero unread archives. |

The [separate December 9–16 census](../audits/scout-trailing-window-census.md)
reports 3/2 overseer rows, not 22. Its different window cannot settle a December 6
count. Recovering any distinct December 6 measurement still requires its original
selector/cutoff and an authorized export with per-form source counts, unread paths,
newest timestamp, and a known matching row. The accessible evidence does not justify
inventing that cohort or relabelling November timestamps.

## DEC-06 ROW ATTRIBUTION — all 22 identifiable rows

The existing row table supplies escalation timestamps, recorded producer names,
failure patterns and episode evidence. The following join adds independently read
producer-run identities and recovery records for every one of those rows. Run suffixes
abbreviate `GARDEN-overseer-`; they identify the observing overseer, not the failing
child process. Issue bodies report the notice/heal/persistence sequence and name
`<gardener>.gardener_failed` / `<gardener>.scorecard` as the underlying history.
Those raw producer rows, child stderr, and per-row noticed/healed/cleared ledger
records were unavailable. Thus exit 1 is a reported producer failure, not a diagnosed
root cause; silence alone does not prove a producer crashed.

All recovery timestamps below are UTC in 2026, as reported by the linked comment.
They establish what the observer reported, not that its heal caused the recovery.

| Export line | Issue / observing run suffix | Recovery evidence |
| ---: | --- | --- |
| 4 | [#17026](https://github.com/craigoley/remudero/issues/17026) / `1793957221049` | [11-06 12:51:58.986Z](https://github.com/craigoley/remudero/issues/17026#issuecomment-6687651503) |
| 5 | [#17113](https://github.com/craigoley/remudero/issues/17113) / `1794013653640` | [11-07 07:29:27.684Z](https://github.com/craigoley/remudero/issues/17113#issuecomment-6704690627) |
| 6 | [#17126](https://github.com/craigoley/remudero/issues/17126) / `1794021598500` | [No gate episode in state written 11-09 03:46:10.462Z; no passing timestamp](https://github.com/craigoley/remudero/issues/17126#issuecomment-6731770601) |
| 7 | [#17136](https://github.com/craigoley/remudero/issues/17136) / `1794028559077` | [11-07 07:41:10.587Z](https://github.com/craigoley/remudero/issues/17136#issuecomment-6704087049) |
| 8 | [#17298](https://github.com/craigoley/remudero/issues/17298) / `1794113129053` | [11-09 12:16:00.814Z; shared issue closure, first episode recovery unobserved](https://github.com/craigoley/remudero/issues/17298#issuecomment-6740824629) |
| 9 | [#17451](https://github.com/craigoley/remudero/issues/17451) / `1794180795031` | [11-09 05:56:22.920Z](https://github.com/craigoley/remudero/issues/17451#issuecomment-6736610602) |
| 10 | [#17452](https://github.com/craigoley/remudero/issues/17452) / `1794180795031` | [11-09 12:16:00.786Z](https://github.com/craigoley/remudero/issues/17452#issuecomment-6746963011) |
| 11 | [#17298](https://github.com/craigoley/remudero/issues/17298) / `1794222268794` | [11-09 12:16:00.814Z](https://github.com/craigoley/remudero/issues/17298#issuecomment-6740824629) |
| 12 | [#17506](https://github.com/craigoley/remudero/issues/17506) / `1794222268794` | [11-09 09:55:03.087Z; predates escalation](https://github.com/craigoley/remudero/issues/17506#issuecomment-6783501477) |
| 13 | [#17560](https://github.com/craigoley/remudero/issues/17560) / `1794259013087` | [11-10 00:19:37.998Z](https://github.com/craigoley/remudero/issues/17560#issuecomment-6767542980) |
| 16 | [#17570](https://github.com/craigoley/remudero/issues/17570) / `1794271039026` | [11-10 01:11:51.384Z](https://github.com/craigoley/remudero/issues/17570#issuecomment-6782072574) |
| 17 | [#17572](https://github.com/craigoley/remudero/issues/17572) / `1794271039026` | [11-10 01:01:46.504Z](https://github.com/craigoley/remudero/issues/17572#issuecomment-6775721528) |
| 18 | [#17573](https://github.com/craigoley/remudero/issues/17573) / `1794271039026` | [11-09 17:53:52.584Z; predates escalation](https://github.com/craigoley/remudero/issues/17573#issuecomment-6758188411) |
| 19 | [#17589](https://github.com/craigoley/remudero/issues/17589) / `1794281243122` | [11-10 14:17:09.560Z](https://github.com/craigoley/remudero/issues/17589#issuecomment-6772788153) |
| 14 | [#17643](https://github.com/craigoley/remudero/issues/17643) / `1794313981675` | [11-11 07:46:57.051Z](https://github.com/craigoley/remudero/issues/17643#issuecomment-6791512639) |
| 15 | [#17670](https://github.com/craigoley/remudero/issues/17670) / `1794327680896` | [11-11 07:46:57.051Z](https://github.com/craigoley/remudero/issues/17670#issuecomment-6790401910) |
| 20 | [#17873](https://github.com/craigoley/remudero/issues/17873) / `1794383701961` | [11-11 07:49:02.878Z](https://github.com/craigoley/remudero/issues/17873#issuecomment-6800653456) |
| 21 | [#17975](https://github.com/craigoley/remudero/issues/17975) / `1794417012050` | [11-12 01:58:23.648Z](https://github.com/craigoley/remudero/issues/17975#issuecomment-6812397789) |
| 22 | [#17983](https://github.com/craigoley/remudero/issues/17983) / `1794419965451` | [11-11 18:41:48.221Z](https://github.com/craigoley/remudero/issues/17983#issuecomment-6809982460) |
| 23 | [#17984](https://github.com/craigoley/remudero/issues/17984) / `1794419965451` | [11-11 20:44:30.358Z](https://github.com/craigoley/remudero/issues/17984#issuecomment-6806718854) |
| 24 | [#18044](https://github.com/craigoley/remudero/issues/18044) / `1794447747363` | [11-12 01:58:23.648Z](https://github.com/craigoley/remudero/issues/18044#issuecomment-6813682796) |
| 25 | [#18190](https://github.com/craigoley/remudero/issues/18190) / `1794504733379` | [11-13 07:37:11.526Z](https://github.com/craigoley/remudero/issues/18190#issuecomment-6847140381) |

Twenty-one rows have a passing-scorecard closure comment; two rows share the
same #17298 comment, so these are 20 distinct passing comments. The remaining row
(line 6, gate) has only an issue-revalidation closure based on absent episode state.
Line 8 has no independently observed recovery before line 11's repeated delivery.
For lines 12 (redesign) and 18 (hot-file), the reported passing times precede the
escalation times. They cannot prove a later recovery or bound outage duration.
The current overseer can fall back to the latest earlier pass when it finds no
post-heal pass (`runGardenerOverseer`); the missing historical event stream prevents
attributing these two comments conclusively to that branch. No row here establishes
a common producer cause or 22 independent outages.

## DEC-06 FIX ASSESSMENT — no source change justified

Recommend **no source change on this evidence**. This is an evidence-limited
decision, not a finding that the December producers were healthy. The identifiable
cohort contains eleven exit-only failures, eight silences and three different named
failure symptoms. Issue bodies corroborate those patterns, but unavailable producer
rows prevent joining exit-only failures to a specific child failure mechanism.
The recovery join supplies 20 distinct passing comments and one state-only closure,
with the shared-issue and earlier-timestamp limitations above. It does not show
that suppressing escalation, changing cadence, or clearing more state repairs a
producer. Keep escalation behavior while the separate December measurement remains
unverified; a bounded repair requires an attributable producer failure and a
reproducing unhealthy input from that production path.

The prior recommendation therefore remains supported for the reconstructed November
cohort. It must not be promoted into a source-fix verdict for an unobserved December
cohort. The precise missing evidence is the original December selector/cutoff and
its complete row export, followed by matching producer failures and overseer episode
transitions; GitHub closure state alone cannot replace those records.
