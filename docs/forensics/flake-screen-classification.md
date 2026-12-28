# Flake-screen failure classification

Eleven verified flake-screen failures across eight pull requests were races, accounting for 22.1 PR-minutes of observed job time.
The historical 89.3 PR-minute aggregate remains unreconciled.

## Window and evidence

The window starts at `2026-11-28T02:31:19.182Z` inclusive and ends at
`2026-12-28T02:31:19.182Z` exclusive. The staged export contained zero rows and
no matching timestamp. Its summary records one live ledger and 386 gzip archives
read, zero plain archives, and three unread archives. The extractor tests
`row.step` for exact equality, while the gardener constructs `check:flake-screen`
as a pricing key. Its inputs include a gate fire-rate report and rounds derived
from steps such as `fix.dispatch` and `fix.base_refreshed`. The export counts
literal step matches and leaves the failure population unmeasured.
[Export selector](../../src/lib/ledger-evidence.ts#L63)
[Cause key](../../src/lib/ci-friction-gardener.ts#L511)
[Pricing key and aggregation](../../src/lib/ci-friction-gardener.ts#L706)

Commit messages that described screen failures supplied candidate heads and led
to the Actions jobs below. Each row uses the Actions PR head and job timestamps.
The checkout's pull merge ref establishes the PR, and the job's
`FLAKE-SCREEN: … failed after N passing run(s)` line supplies the file and
count. The count is the one captured at failure. Other copies already in flight
can still pass before the screen prints its final totals. The four runner
shutdowns in the prior report occurred on November 25 and 27, before this window.
[Screen](../../scripts/flake-screen.mjs)
[Prior report](followup-w1-t16863-pr-round-evidence.md#shutdown-cause-pull-requests-20917-and-21093)

## Recorded failures

| Failure time (UTC) | PR | Actions job (attempt) | PR head | Repair round | File | Passing runs before failure | Classification | Job seconds |
| --- | --- | --- | --- | --- | --- | --- | ---: | --- | ---: |
| 2026-12-01 06:02:43 | [#21395][pr21395] | [142435542469][job142435542469] (1) | `dce9db0708506787a9e4c4b03212010543648f84` | Missing round ID | `test/daemon/a-sigterm-drains-in-flight-reviews-before-the-daemon-exits.test.ts` | 97 | race | 151 |
| 2026-12-01 21:38:20 | [#21452][pr21452] | [143012878162][job143012878162] (1) | `5a32eeb73c16c778dd027e81110e473235c46fc1` | Missing round ID | `test/daemon/concurrent-pause-readers-wait-for-the-in-flight-read.test.ts` | 243 | race | 101 |
| 2026-12-01 21:43:23 | [#21452][pr21452] | [143016475222][job143016475222] (1) | `d9df710074b4f4eb34da2d4cbb0aee2fe093f39f` | Missing round ID | `test/daemon/concurrent-pause-readers-wait-for-the-in-flight-read.test.ts` | 146 | race | 81 |
| 2026-12-03 23:51:43 | [#21657][pr21657] | [144697789415][job144697789415] (1) | `7794e1e5924b424dcfba2f53f75e5bf7be5a6c31` | Missing round ID | `test/memory/the-daemon-reads-its-live-heap-after-each-major-collection.test.ts` | 90 | race | 66 |
| 2026-12-04 02:39:25 | [#21657][pr21657] | [144772468977][job144772468977] (1) | `b43bd8f425e655e83c893e8845c3ab3d75542b0b` | Missing round ID | `test/memory/the-daemon-reads-its-live-heap-after-each-major-collection.test.ts` | 1446 | race | 228 |
| 2026-12-04 13:59:23 | [#21613][pr21613] | [145096062878][job145096062878] (1) | `ba05cbc21e8334bff6443a3202c445d314410e19` | Missing round ID | `test/inbox/lanes-held-for-headroom-past-their-own-history-page-the-operator.test.ts` | 12 | race | 84 |
| 2026-12-15 22:40:41 | [#22406][pr22406] | [152975109587][job152975109587] (1) | `0c120f797611276b7bc308209f39a4262d0600ec` | Missing round ID | `test/github/a-light-pass-names-where-its-time-went.test.ts` | 4 | race | 83 |
| 2026-12-22 19:32:24 | [#23259][pr23259] | [157964443526][job157964443526] (1) | `a94f868095033965fa84df79f75a6cb2769ccb37` | Missing round ID | `test/infra/a-short-disk-runs-every-cleanup-by-itself.test.ts` | 270 | race | 278 |
| 2026-12-26 21:15:04 | [#24510][pr24510] | [160808071330][job160808071330] (1) | `df8f837c894e39caf4e4f0f9e7f606521d107c10` | Missing round ID | `test/gardeners/a-restart-keeps-each-gardens-measured-cpu-share.test.ts` | 85 | race | 130 |
| 2026-12-27 06:50:02 | [#24643][pr24643] | [161005833413][job161005833413] (1) | `82423cdb0230ca04ba91cc24d0916f365a350382` | Missing round ID | `test/review/a-reviewer-tree-is-cut-off-the-event-loop.test.ts` | 2 | race | 57 |
| 2026-12-27 07:06:00 | [#24643][pr24643] | [161010857204][job161010857204] (2) | `82423cdb0230ca04ba91cc24d0916f365a350382` | Missing round ID | `test/review/a-reviewer-tree-is-cut-off-the-event-loop.test.ts` | 3 | race | 67 |

A **race** has a pass for the same file on the failed head. All eleven rows have
that evidence in the failing attempt. A green result from the sweep's bounded
rerun on the same head also qualifies when the rerun exercised that file.
**Every-run** requires at least five red reruns of the file alone on the recorded
head, using the screen's test invocation. A single red result with zero prior
passes leaves the outcome unknown. **Unknown** records the missing PR, round,
head, file, or passing-run evidence that prevents classification. Here the
passing-run evidence classifies all eleven attempts even though their repair
round IDs are missing. There are no verified every-run or unknown outcomes in
this sample. [File runner](../../scripts/flake-screen.mjs#L77)
[Sweep rerun](../../src/lib/sweep.ts#L35529)

The three available fix-lane comments leave the failure-to-round joins unresolved.
For #21395 and #21613, the comments list different prior heads. For #21657, the
comment lists one failed head as the **output** of an earlier round. The Actions
attempt numbers number the jobs within their workflow runs.
[#21395 fix rounds][round21395] · [#21613 fix rounds][round21613] · [#21657 fix rounds][round21657]

## Reconciliation

| Measure | Verified from the rows | Reported in `anchor.built` | Difference |
| --- | ---: | ---: | --- |
| PR-minutes | 22.1 (1,326 seconds) | 89.3 | 67.2 fewer minutes of observed job time |
| Distinct PRs | 8 | 7 | 1 more observed PR. Membership of the priced cohort is unavailable. |
| Repair rounds | 0 verified joins | 12 | All 12 reported rounds remain unattributed. |

Job seconds are completion minus start from the Actions Jobs API. Applying the
gate fire-rate report's latest-attempt rule within the observed heads drops the
57-second first attempt on #24643. That leaves 10 red check observations across
eight PRs, totaling 1,269 seconds (21.15 minutes), about 68 minutes below the
reported cost. The pricing code can use red
check observations as its round count and can also include proxy repair costs.
The original pricing inputs and PR-to-round identifiers are missing, so neither
job sum reproduces the historical 89.3 PR-minutes, seven PRs, and twelve rounds.
[Gate fire-rate measurement](../../src/lib/gate-fire-rate.ts#L70)
[Historical aggregate provenance](followup-w1-t16863-pr-round-evidence.md#reported-cost-reconciliation)

[pr21395]: https://github.com/craigoley/remudero/pull/21395
[pr21452]: https://github.com/craigoley/remudero/pull/21452
[pr21613]: https://github.com/craigoley/remudero/pull/21613
[pr21657]: https://github.com/craigoley/remudero/pull/21657
[pr22406]: https://github.com/craigoley/remudero/pull/22406
[pr23259]: https://github.com/craigoley/remudero/pull/23259
[pr24510]: https://github.com/craigoley/remudero/pull/24510
[pr24643]: https://github.com/craigoley/remudero/pull/24643
[job142435542469]: https://github.com/craigoley/remudero/actions/runs/46587043941/job/142435542469
[job143012878162]: https://github.com/craigoley/remudero/actions/runs/46750701580/job/143012878162
[job143016475222]: https://github.com/craigoley/remudero/actions/runs/46751512105/job/143016475222
[job144697789415]: https://github.com/craigoley/remudero/actions/runs/47230869324/job/144697789415
[job144772468977]: https://github.com/craigoley/remudero/actions/runs/47252743707/job/144772468977
[job145096062878]: https://github.com/craigoley/remudero/actions/runs/47348929591/job/145096062878
[job152975109587]: https://github.com/craigoley/remudero/actions/runs/49665385259/job/152975109587
[job157964443526]: https://github.com/craigoley/remudero/actions/runs/51148746211/job/157964443526
[job160808071330]: https://github.com/craigoley/remudero/actions/runs/52009398204/job/160808071330
[job161005833413]: https://github.com/craigoley/remudero/actions/runs/52071037889/job/161005833413
[job161010857204]: https://github.com/craigoley/remudero/actions/runs/52071037889/job/161010857204
[round21395]: https://github.com/craigoley/remudero/pull/21395#issuecomment-7313760858
[round21613]: https://github.com/craigoley/remudero/pull/21613#issuecomment-7373232503
[round21657]: https://github.com/craigoley/remudero/pull/21657#issuecomment-7399111847
