# Bound the main health escalation recurrence to an evidence-backed cohort review

**Close the common-mechanism hypothesis for this cohort.** The recovered observations share an escalation surface. The first-red CI logs show different failures beneath it, and several incidents have incomplete repair evidence. Existing PR dispositions stand.

## Cohort and corpus coverage

cohort: 31 main.health.escalated rows; trailing window: 2026-10-11T11:46:24Z through 2026-10-16T19:42:59Z; corpus positive control: exact step query in the staged ledger extract for 2026-11-01T10:50:32.112Z inclusive through 2026-12-16T10:50:32.112Z exclusive, scanning live (1 file), plain rotations (0 files), and gzip rotations (492 files), with 0 unread archives reported; known match at 2026-11-02T16:37:42.669Z on main, SHA b07c5d9b690433412058ade0490e4b9ef4c12711, check test-slow, issue #16216.

The October cohort comes from the scout's original seven-day observation. Its filing records 3 rows in the older half and 28 in the newer half. The filing PR opened on October 16 at 20:47:09 UTC. Anchoring the replay to its branch timestamp gives a seven-day search interval from `2026-10-09T20:44:54.464Z` through `2026-10-16T20:44:54.464Z`. The scout's actual inventory-clock instant is unknown. The endpoints above are the oldest and newest recovered GitHub observation timestamps, inclusive, at GitHub's one-second precision. Exact ledger write timestamps and their offsets from GitHub creation times are unknown. [Original scout filing][scout-pr] · [Original count and half-window split][scout-record]

The daemon selected rows where `step == "main.health.escalated"` and the timestamp fell in the staged interval above. Its summary records the three ledger forms and the file counts observed by its union reader. Applying that predicate to the extract yields 143 rows, with the newest at `2026-12-16T08:19:26.548Z`. The staging interval begins after the historical cohort. Coverage of October ledger files is unknown.

For the October reconstruction, the GitHub issue search in `craigoley/remudero` used `is:issue "MAIN-HEALTH" in:title created:2026-10-09..2026-10-16`. A second search by closure date, `closed:2026-10-09..2026-10-17`, returned the same issue set. The search for issues opened before October 9 and updated on or after October 9 returned no additional threads. The filing cutoff excludes [issue #12467][issue-12467], which opened at 22:50:05 UTC. The 12 remaining issue bodies and 19 bot comments reporting another escalation yield 31 chronological observations and reproduce the 3/28 split. Resolution and revalidation comments provide outcome context. The historical emitter records a row after escalation returns its issue URL, and the dedup path can return the same URL after appending a comment. Repeated observations therefore retain their own rows. [Historical main-health emitter][historical-emitter] · [Historical issue dedup path][historical-dedup]

As a cross-check of the GitHub reconstruction, issue #16216 matches the positive-control ledger row's branch, SHA, and check. In another November thread, issue #16247's body and eight bot escalation comments match nine staged rows in order by issue URL, branch, SHA, and check. GitHub creation times precede the matched ledger timestamps by 0.430 to 2.748 seconds in that thread. This control measures the correspondence on a thread covered by both sources. [Issue #16216][issue-16216] · [Issue #16247][issue-16247]

## Per-event evidence

per-event fields for each of 31 rows: timestamp, branch, SHA, failing checks, issue URL, linked PR, final PR disposition, evidence gaps; unavailable evidence: unknown

The SHA is the main head named in the issue narrative. When the observer used a completed run on an older commit, the recorded check can belong to that run. October ledger write timestamps are unknown for every row. Each issue number links to its issue URL. A linked timestamp points to the specific bot comment carrying that observation. PRs named as first red or repair come from the issue history and were verified against GitHub PR metadata. A PR identified by its first-red merge SHA was present when that red was observed. That evidence alone leaves responsibility for the failure unknown.

| Timestamp (UTC) | Branch | Main SHA | Failing checks as reported | Issue URL | Linked PR and role | Final PR disposition | Evidence gaps |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-10-11T11:46:24Z | `main` | `bd10150ae063f2edb8853513942871704401812b` | `ci` | [#10846][issue-10846] | unknown | unknown | Failing test and repair attribution unknown |
| 2026-10-12T13:33:22Z | `main` | `7ad208f5730be5d3b3b44315a165bedc7a129a88` | `ci` | [#11092][issue-11092] | [#11085][pr-11085] (red merge), [#11045][pr-11045] (overlapping merge) | Both merged | Failing test and repair attribution unknown |
| [2026-10-12T13:37:05Z](https://github.com/craigoley/remudero/issues/11092#issuecomment-6125397434) | `main` | `c42bab6ea603ef5d31df0ef851a96fe0d7689b56` | `ci` | [#11092][issue-11092] | [#11085][pr-11085] (red merge), [#11045][pr-11045] (overlapping merge) | Both merged | Failing test and repair attribution unknown |
| 2026-10-13T16:00:54Z | `main` | `e30bac73c3eb21e7d7a98d0044ec462e2a860b4d` | `main-tripwire` | [#11400][issue-11400] | unknown | unknown | Tripwire test or gate and repair attribution unknown |
| 2026-10-13T16:18:16Z | `main` | `a28c3d23a72be5d47e1479c54b5fc285e40d3fdf` | `ci` | [#11408][issue-11408] | [#11394][pr-11394] (red merge), [#11392][pr-11392] (overlapping merge) | Both merged | Failing test and repair attribution unknown |
| 2026-10-14T19:30:51Z | `main` | `abbee334da537bde43eb04dbe60704e3a86908e6` | `ci` | [#11772][issue-11772] | unknown | unknown | Failing test and repair attribution unknown |
| 2026-10-14T22:43:12Z | `main` | `a0175248ec0b3134ac64a55b33b4f685b35df6eb` | `ci` | [#11829][issue-11829] | [#11776][pr-11776] (red merge), [#11779][pr-11779] (overlapping merge) | Both merged | Failing test and repair attribution unknown |
| 2026-10-15T00:58:41Z | `main` | `c386eab771da31a64acdb84d21977de84c7fc489` | `ci` | [#11871][issue-11871] | unknown | unknown | Failing test and repair attribution unknown |
| 2026-10-15T13:19:40Z | `main` | `d857c381972b584d13a9fd0d117b741e94086836` | `ci` | [#12016][issue-12016] | [#12006][pr-12006] (first red), [#12034][pr-12034] (repair) | Both merged | Issue-level repair documented. Per-observation job and attempt unknown |
| [2026-10-15T13:23:37Z](https://github.com/craigoley/remudero/issues/12016#issuecomment-6193127693) | `main` | `d857c381972b584d13a9fd0d117b741e94086836` | `ci` | [#12016][issue-12016] | [#12006][pr-12006] (first red), [#12034][pr-12034] (repair) | Both merged | Issue-level repair documented. Per-observation job and attempt unknown |
| [2026-10-15T13:57:47Z](https://github.com/craigoley/remudero/issues/12016#issuecomment-6193846307) | `main` | `c5a9e8eea50f5ca6ff27261fe98118a6cf4f6e6c` | `ci` | [#12016][issue-12016] | [#12006][pr-12006] (first red), [#12034][pr-12034] (repair) | Both merged | Issue-level repair documented. Per-observation job and attempt unknown |
| [2026-10-15T14:03:14Z](https://github.com/craigoley/remudero/issues/12016#issuecomment-6193957743) | `main` | `f2134da2a676b1b6880b6f1d666037b17f0324d9` | `ci` | [#12016][issue-12016] | [#12006][pr-12006] (first red), [#12034][pr-12034] (repair) | Both merged | Issue-level repair documented. Per-observation job and attempt unknown |
| [2026-10-15T14:08:16Z](https://github.com/craigoley/remudero/issues/12016#issuecomment-6194066527) | `main` | `5c5abf07029a44617c4812841383494f287cb771` | `ci` | [#12016][issue-12016] | [#12006][pr-12006] (first red), [#12034][pr-12034] (repair) | Both merged | Issue-level repair documented. Per-observation job and attempt unknown |
| [2026-10-15T14:15:43Z](https://github.com/craigoley/remudero/issues/12016#issuecomment-6194222825) | `main` | `5c5abf07029a44617c4812841383494f287cb771` | `ci` | [#12016][issue-12016] | [#12006][pr-12006] (first red), [#12034][pr-12034] (repair) | Both merged | Issue-level repair documented. Per-observation job and attempt unknown |
| [2026-10-15T14:22:57Z](https://github.com/craigoley/remudero/issues/12016#issuecomment-6194374962) | `main` | `8cdfaad7bd68d422e15ad76463e6947e6d8c6f48` | `ci` | [#12016][issue-12016] | [#12006][pr-12006] (first red), [#12034][pr-12034] (repair) | Both merged | Issue-level repair documented. Per-observation job and attempt unknown |
| [2026-10-15T15:07:29Z](https://github.com/craigoley/remudero/issues/12016#issuecomment-6195330076) | `main` | `cd482d43658aada3ceefb4c96bde60af261e392f` | `ci` | [#12016][issue-12016] | [#12006][pr-12006] (first red), [#12034][pr-12034] (repair) | Both merged | Issue-level repair documented. Per-observation job and attempt unknown |
| 2026-10-15T16:39:41Z | `main` | `da57f7107adcede60abc6645aebb00768da41f6c` | `ci` | [#12077][issue-12077] | unknown | unknown | Failing test and repair attribution unknown |
| [2026-10-15T16:42:28Z](https://github.com/craigoley/remudero/issues/12077#issuecomment-6197292710) | `main` | `e7f3003a573819d6537e502cf8a5d9dca2f0ab14` | `ci` | [#12077][issue-12077] | unknown | unknown | Failing test and repair attribution unknown |
| 2026-10-16T15:13:22Z | `main` | `77c78f143752d20d2f3b66317f302390842e944a` | `ci` | [#12340][issue-12340] | [#12314][pr-12314] (first red) | Merged | First-red job identified. Why the test file failed and what restored main are unknown |
| [2026-10-16T15:15:29Z](https://github.com/craigoley/remudero/issues/12340#issuecomment-6218580947) | `main` | `4659e4c4d92c8eff141a567ca3920ea33e24a179` | `ci` | [#12340][issue-12340] | [#12314][pr-12314] (first red) | Merged | First-red job identified. Why the test file failed and what restored main are unknown |
| 2026-10-16T17:41:21Z | `main` | `96d49d7e2cee62d28c1a0385f0581395ed3f793d` | `ci` | [#12381][issue-12381] | unknown | unknown | Failing test and repair attribution unknown |
| 2026-10-16T18:29:03Z | `main` | `bd42ca36743dfe242a790b1bf0d64e2f0a9eff0d` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T18:35:59Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6222233825) | `main` | `34b3bf2168975b75d3b2ed4711affbd834629c55` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T18:37:02Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6222252152) | `main` | `fb566039cea98d75e5eded6bf8c191dc18c1ae5f` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T18:48:57Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6222452547) | `main` | `07a4258443a2044719e6e7def82c331878279ee4` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T19:08:58Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6222788575) | `main` | `671da492cd962210fe54d5b10ec95bbc1725c158` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T19:17:05Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6222920527) | `main` | `32dc6614f868959a83713ba9dc5a8645d3262f15` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T19:24:54Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6223046220) | `main` | `c754184485a5875d3d8e446ef7d2c181fb0d7985` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T19:41:43Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6223326772) | `main` | `274e52578272c52d62c95f166e97ea79640d931b` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T19:42:05Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6223332471) | `main` | `d417a694b7949e1af09130c1d445ac61de2b2c6a` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |
| [2026-10-16T19:42:59Z](https://github.com/craigoley/remudero/issues/12399#issuecomment-6223346561) | `main` | `a7362ff5325496d51f9cadf61ee42feac14c0a7d` | `ci` | [#12399][issue-12399] | [#12364][pr-12364] (first red) | Merged | First-red job identified. What restored main is unknown |

## Disposition and falsifier

falsifier: per-PR evidence does not converge on a common mechanism; preserve every existing per-PR disposition; no class-wide repair recommendation from recurrence count alone

Thirty observations name the aggregate `ci` check. The other names `main-tripwire` while required checks were still unregistered. The three issue groups with first-red run evidence show distinct failures:

- **Issue #12016.** The first red was observed on the merge of #12006. Its shard failed the two W1-T9503 fixture cases. The issue's closing note attributes recovery to #12034, which moved the fixture's test reference under its own check after #11997 changed how the owner lookup treats sibling checks. GitHub records #11987, #11997, #12006, and #12034 as merged. The closing note also records three automated repair rounds that produced no repair PR. [First-red job][job-12016] · [Issue closing note][repair-12016] · [Fixture change][pr-11987] · [Owner lookup change][pr-11997] · [Repair PR][pr-12034]
- **Issue #12340.** The first-red run on the merge of #12314 failed in `ci-shard (1/8)` at `test/cli-verbs-mint-the-app-token.test.ts`. The job identifies the failing test file. The underlying cause and the repair that restored main are unknown. [First-red job][job-12340] · [Issue thread][issue-12340]
- **Issue #12399.** The first-red run on the merge of #12364 failed in `ci-shard (4/8)` at the doctrine path reference test. The issue subsequently recorded passing evidence on main. The repair responsible is unknown. [First-red job][job-12399] · [Issue thread][issue-12399]

The three PR pairs named by the observer carried separate overlap evidence. #11085 met #11045 in `src/lib/sweep.ts`, #11394 met #11392 in `src/run-task.ts`, and #11776 met #11779 in `src/lib/sweep.ts`. File overlap identifies what the observer saw across those merges. The exact failing signatures and repair attribution for those pairs are unknown. [Issue #11092][issue-11092] · [Issue #11408][issue-11408] · [Issue #11829][issue-11829]

The different CI failures and the gaps in repair attribution prevent establishing a common failure mechanism. The review closes the class hypothesis and retains the recorded PR outcomes.

[scout-pr]: https://github.com/craigoley/remudero/pull/12446
[scout-record]: https://github.com/craigoley/remudero/blob/e521080d455a1625e0f7c361aea021d6a5b00c5e/plan/tasks.d/W1-T9939-scout-main-health-escalated.yaml
[historical-emitter]: https://github.com/craigoley/remudero/blob/c12dbfc79ae98001451a3e3ad9ac1b64bf52e7c5/src/lib/main-health-rung.ts#L2696-L2710
[historical-dedup]: https://github.com/craigoley/remudero/blob/c12dbfc79ae98001451a3e3ad9ac1b64bf52e7c5/src/lib/escalate.ts#L1207-L1229
[job-12016]: https://github.com/craigoley/remudero/actions/runs/38739320374/job/116439592303
[job-12340]: https://github.com/craigoley/remudero/actions/runs/38915759162/job/117022936079
[job-12399]: https://github.com/craigoley/remudero/actions/runs/38946416242/job/117127924675
[repair-12016]: https://github.com/craigoley/remudero/issues/12016#issuecomment-6196529087
[issue-10846]: https://github.com/craigoley/remudero/issues/10846
[issue-11092]: https://github.com/craigoley/remudero/issues/11092
[issue-11400]: https://github.com/craigoley/remudero/issues/11400
[issue-11408]: https://github.com/craigoley/remudero/issues/11408
[issue-11772]: https://github.com/craigoley/remudero/issues/11772
[issue-11829]: https://github.com/craigoley/remudero/issues/11829
[issue-11871]: https://github.com/craigoley/remudero/issues/11871
[issue-12016]: https://github.com/craigoley/remudero/issues/12016
[issue-12077]: https://github.com/craigoley/remudero/issues/12077
[issue-12340]: https://github.com/craigoley/remudero/issues/12340
[issue-12381]: https://github.com/craigoley/remudero/issues/12381
[issue-12399]: https://github.com/craigoley/remudero/issues/12399
[issue-12467]: https://github.com/craigoley/remudero/issues/12467
[issue-16216]: https://github.com/craigoley/remudero/issues/16216
[issue-16247]: https://github.com/craigoley/remudero/issues/16247
[pr-11045]: https://github.com/craigoley/remudero/pull/11045
[pr-11085]: https://github.com/craigoley/remudero/pull/11085
[pr-11392]: https://github.com/craigoley/remudero/pull/11392
[pr-11394]: https://github.com/craigoley/remudero/pull/11394
[pr-11776]: https://github.com/craigoley/remudero/pull/11776
[pr-11779]: https://github.com/craigoley/remudero/pull/11779
[pr-11987]: https://github.com/craigoley/remudero/pull/11987
[pr-11997]: https://github.com/craigoley/remudero/pull/11997
[pr-12006]: https://github.com/craigoley/remudero/pull/12006
[pr-12034]: https://github.com/craigoley/remudero/pull/12034
[pr-12314]: https://github.com/craigoley/remudero/pull/12314
[pr-12364]: https://github.com/craigoley/remudero/pull/12364
