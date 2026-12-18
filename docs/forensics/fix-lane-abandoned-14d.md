# Fix-lane fixtures that crossed the 14-day abandonment boundary

Two fix-lane fixtures failed on November 28, 2026 because their November 14 activity stamps aged against the wall clock. Both were subsequently repaired in [PR #21225](https://github.com/craigoley/remudero/pull/21225), merge `40f1f4755f9a4dde63ce61b02cde97d048bcf772`. This note attributes the historical failures and distinguishes them from the fixtures at checkout `30e65fd4f2388be989decd525d9bd2263ef5aef5`.

## Source task record

The source is [W1-T15771's ops-catalog record](https://github.com/craigoley/remudero-ops/blob/19600cafd43934f1e63a9b543ff4096bdb4eb483/plan/tasks.d/W1-T15771-name-every-fixture-that-lets-the-14-day-stale-row-fire-on-the-wall-clock.yaml), read on December 18, 2026 at the pinned ops commit `19600cafd43934f1e63a9b543ff4096bdb4eb483` (record blob `34e02cd22d17a1333dc6777af938d37633bdd9bb`). Its title is “Name every fixture that lets the 14-day stale row fire on the wall clock, and the CI run each failure came from”. The record was located in a recursive tree response with `truncated: false` and then read at that same commit. [PR #22435](https://github.com/craigoley/remudero/pull/22435) is the merged historical implementation, `65f457f24dd0422fa71e6e7a33375ecbe8f48881`; it is not the source of the requested scope.

The source acceptance criteria require:

1. Every fix-lane test file reaching the stale row on the wall clock, its CI run, literal stamp and fourteen-day crossing date.
2. Each listed fixture's clock injection and disposition reachability, with the cleared examples named.
3. A per-fixture census verdict and the related R56-3(ii) and W1-T4739 references.
4. A final follow-up implementation specification naming files and fixes, with no source, test or plan changes.

The inspected evidence below reconciles “every” with the original failures: **two stale fixture files recur in both run inventories**, with three and five failed tests respectively, rather than six stale fixtures in the first run or four in the second. The other failed shards and aggregate jobs must retain their separate attributions. The existing Clock source, Census verdict and final Follow-up implement sections address the other requested distinctions; the fixture repair had already landed in #21225. This is exhaustive attribution of stale-fixture assertion failures in these two inspected runs, not a claim that every repository fixture or future calendar date is clock-safe.

## Failing fixtures

The evidence is the original failed-job logs from two runs of PR #21229: [run `46168665551`](https://github.com/craigoley/remudero/actions/runs/46168665551), created November 28 at 17:06:07Z, and [run `46173768848`](https://github.com/craigoley/remudero/actions/runs/46173768848), created at 18:03:32Z. On December 18, both complete job inventories and every failed job's log were retrieved again. Each `GET /repos/craigoley/remudero/actions/runs/<run>/jobs?per_page=100` returned `total_count: 56` and 56 entries; the default 30-entry page is insufficient. Failed assertions and terminal summaries, including the uninstrumented retries, identify the two fix-lane files below.

### Complete inspected failed-job inventories

First run inspected failed jobs: 141051914771, 141051914781, 141051914738, 141051914774, 141060684476, 141060779691.

| Run `46168665551` job | Inspected failure and attribution | Instrumented summary; isolated retry |
| --- | --- | --- |
| [141051914771 — coverage 13/16](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914771) | Progress-judgment stale fixture, W1-T12701 criteria 2–4; assertion mapping below. | 327/327 files, 2,720 tests, 3 failures; 1/1 file, 7 tests, 3 failures. |
| [141051914781 — coverage 11/16](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914781) | Run-branch stale fixture, W1-T12702 criteria 1, 3 and 4; assertion mapping below. | 339/339 files, 2,650 tests, 5 failures; 1/1 file, 10 tests, 5 failures. |
| [141051914738 — coverage 15/16](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914738) | Unrelated: `test/worker/spawn/compress-src-lib-worker-provider-ts.test.ts`; both W1-T10918 cases, “current provider retains the maintained comment reduction” and “comment compression preserves executable code: current PR-base comparison”, fail `comment bytes must decrease; rewrapping alone is insufficient` (expected true, actual false). | 317/317 files, 2,277 tests, 2 failures; 1/1 file, 3 tests, 2 failures. |
| [141051914774 — coverage 6/16](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914774) | Unrelated: `test/worker/the-cash-served-model-comments-describe-the-latest-wins-rule.test.ts`, W1-T14389 criterion 3; `worker-provider.ts comment bytes 105030 stay below 104858` fails (expected true, actual false). | 353/353 files, 2,715 tests, 1 failure; 1/1 file, 3 tests, 1 failure. |
| [141060684476 — coverage-ratchet](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141060684476) | Aggregate consequence: `SHARD_RESULT: failure`; reports a failed shard matrix and exits 1. | No additional fixture assertion. |
| [141060779691 — ci-gate](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141060779691) | Aggregate consequence: after its grace window, names the four failed shards and coverage-ratchet, holds merge and exits 1. | No additional fixture assertion. |

Second run inspected failed jobs: 141098330694, 141098331666, 141102627831, 141102723930.

| Run `46173768848` job | Inspected failure and attribution | Instrumented summary; isolated retry |
| --- | --- | --- |
| [141098330694 — coverage 4/16](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098330694) | Progress-judgment stale fixture, the same W1-T12701 criteria 2–4 and assertions. | 328/328 files, 2,863 tests, 3 failures; 1/1 file, 7 tests, 3 failures. |
| [141098331666 — coverage 14/16](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098331666) | Run-branch stale fixture, the same W1-T12702 criteria 1, 3 and 4 and assertions. | 331/331 files, 2,691 tests, 5 failures; 1/1 file, 10 tests, 5 failures. |
| [141102627831 — coverage-ratchet](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141102627831) | Aggregate consequence: failed shard matrix, exits 1. | No additional fixture assertion. |
| [141102723930 — ci-gate](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141102723930) | Aggregate consequence: names coverage 4/16, coverage 14/16 and coverage-ratchet as failed after the grace window, exits 1. | No additional fixture assertion. |

**Unrelated failed jobs are excluded from stale-fixture attribution.** The first run's two provider-comment shards are independent failures; the aggregate gates propagate the shard failures and do not add stale fixtures. The second run has no unrelated failed shard. Embedded diagnostic output from tests of deliberately failing child runs is not an additional top-level failure: the inventories above use actual failing TAP cases and the completed shard/retry summaries.

### Fixture, run, job and assertion mapping

| Fixture | Literal activity stamp in the failing tree | Instant it reached 14 days (UTC) | CI run and failed job |
| --- | --- | --- | --- |
| `test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts` | `STAMP = "2026-11-14T16:53:54.000Z"` | **2026-11-28T16:53:54.000Z** | `46168665551`, [coverage 13/16, job `141051914771`](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914771); `46173768848`, [coverage 4/16, job `141098330694`](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098330694) |
| `test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts` | `STAMP = "2026-11-14T16:41:24.000Z"` | **2026-11-28T16:41:24.000Z** | `46168665551`, [coverage 11/16, job `141051914781`](https://github.com/craigoley/remudero/actions/runs/46168665551/job/141051914781); `46173768848`, [coverage 14/16, job `141098331666`](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098331666) |

The literals are retained in the tested merge's [progress-judgment fixture](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts#L22) and [run-branch fixture](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts#L17).

Both first-run stale shards checked out `511bb4298c620babf89cf892b980499fa4aa8cf1`; both second-run stale shards checked out `279fd2a8ed013d24c612aa72cc84da0b74640258`. The two fixture files were read at both merge SHAs and are byte-identical across the runs. The following mappings apply to both instrumented execution and each file's uninstrumented retry:

| Fixture and jobs in the two runs | Failed assertion at the historical source | Observed result |
| --- | --- | --- |
| Progress-judgment: `46168665551/141051914771` and `46173768848/141098330694`, W1-T12701 criterion 2 | `judged?.verdict === "unavailable"`, [line 173](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts#L173). | Actual `undefined`: “the production judge ran and failed” assertion fails. |
| Same progress-judgment jobs, criterion 3 | Verdict line must begin `### rmd fix — PR #18422 is not fixable: no fix round ran: fix progress judgment failed: `, [line 189](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts#L189). | Actual verdict says `abandoned — no activity in 14d (>= 14d threshold)` and `No spawn.` |
| Same progress-judgment jobs, criterion 4 | `rungRows.includes("fix.dispatch")`, [line 204](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts#L204). | Actual false; diagnostic steps are `["ci_gate.required_unreadable"]`, so the expected round did not run. |
| Run-branch: `46168665551/141051914781` and `46173768848/141098331666`, W1-T12702 criterion 1 | `assert.ok(o.dispatched)`, [line 113](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts#L113). | Actual false: “the router reached the dispatch” assertion fails. |
| Same run-branch jobs, criterion 3's two children | Refusal must include `criteria unrecoverable (no Remudero-Task: trailer to resolve them from)`, [line 151](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts#L151). | Both children instead report the fourteen-day abandonment refusal; their parent fails as well. |
| Same run-branch jobs, criterion 4 | The same criteria-unrecoverable refusal, [line 163](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts#L163). | Actual refusal is abandonment rather than criteria unrecoverable. |

The log `location` fields name each test declaration (progress criteria at lines 168, 184 and 194; run-branch criteria at 107, 139 and 158, with children at 146). The links above name the assertions inside those tests, rather than treating declaration lines as assertion locations.

The progress-judgment file failed these three cases in both attempts:

- `W1-T12701 criterion 2: the verb refuses, never fixed, when the judge throws ProviderCapacityBlockedError`
- `W1-T12701 criterion 3: the verb prints one no-round line with the provider cause, never dispatched`
- `W1-T12701 criterion 4: a verb run whose rung wrote fix.dispatch still reads fixed and exits 0`

The run-branch file failed criterion 1 (the trailerless run branch), criterion 3 (including its two nested cases, `the emitter's plan-only row` and `changed paths all in plan scope`), and criterion 4 (a branch naming no task). Node's failure count includes the failed parent of the nested cases. Its isolated retry reported **10 tests, 5 failures**; the progress file's retry reported **7 tests, 3 failures**. Both files failed instrumented execution and the uninstrumented retry, with the literal reason:

```text
abandoned — no activity in 14d (>= 14d threshold)
```

For the later run, the job listing contains 56 jobs and four failures: the two coverage shards, `coverage-ratchet`, and `ci-gate`. The two aggregate failures are consequences of the shard failures. The shard summaries reported 328/328 files, 2,863 tests, 3 failures, and 331/331 files, 2,691 tests, 5 failures, respectively. These complete summaries and the isolated retries bound the fixture attribution; an occurrence of `abandon` in an unrelated test title is not counted as this row firing.

Both later shards fetched merge tree `279fd2a8ed013d24c612aa72cc84da0b74640258`, whose parents are base `aaf57091469bbcb297ee43d0df49950b2a3253ab` and head `6136d19bf1f13a8c98a7bd6bdafb1a6e7cc4fe97`. The GitHub file contents for both fixtures are identical at all three SHAs. The PR changed only `src/lib/worker-provider.ts` and its deployment test. Thus the calendar crossed inherited fixtures; that PR did not introduce their stamps. The [earlier main comparison](../fix-lane-abandonment-at-main.md) separately records both files passing after the repair.

## Clock source

The activity producer in each failing fixture is its REST response to `fixCommand`: `updated_at: STAMP`. The production path is `mapRestPr` (`updated_at → updatedAt`), then `fixCommand` (`lastActivityAt: raw.updatedAt`), then `routeFix`, which invokes `deriveDisposition(pr, policy)` without a `now` argument. The tested merge retains both [the historical router](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/src/cli/commands/fix.ts#L2114) and [the activity mapping](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/src/cli/commands/fix.ts#L6875). At this checkout the corresponding locations are [the router](../../src/cli/commands/fix.ts#L2233) and [the activity mapping](../../src/cli/commands/fix.ts#L8453). Neither fixture supplies `created_at`, so a young PR lifetime does not cap its activity age.

| Fixture / case | Is `now` pinned? | Disposition entry point and result |
| --- | --- | --- |
| Progress-judgment file, failing verb criteria 2–4 | **No.** The actual verb/router reads the default clock. | `fixCommand → routeFix → deriveDisposition`; the fixed activity stamp reaches the stale row before the intended fix-rung behavior. |
| Run-branch file, failing verb criteria 1, 3, 4 | **No.** Its injected `route` calls the real `routeFix`; holding only `dispatchFix` does not bypass disposition. | `fixCommand → routeFix → deriveDisposition`; stale refusal replaces the dispatch or criteria-unrecoverable refusal that the cases expect. |
| Progress-judgment file, criterion 5 | **Yes**, `now: () => Date.parse(at)`, with `at = "2026-11-14T16:54:00.000Z"`. | Calls `runSweep` with matching activity and clock. This separate case is safe; it must not be used to infer that the verb cases pin time. |

The stale row is now at [the abandonment rule](../../src/lib/sweep.ts#L15488), rather than the older line reference near 14171. Its predicate remains `ageDays >= policy.staleDays`; [policy](../../plan/policy.yaml#L291) supplies 14. [The selector](../../src/lib/sweep.ts#L16340) takes the minimum of activity age and lifetime age, measured in 86,400,000-millisecond days; [the default argument](../../src/lib/sweep.ts#L16353) is `Date.now()`. The cutoff calculation above is therefore the literal stamp plus exactly fourteen 24-hour days.

Cleared examples:

- `test/sweep/a-dependency-hold-on-unchanged-inputs-is-not-judged-again.test.ts`: at the incident merge, activity was `2026-11-15T01:44:21Z` and `deps.now` was pinned to `2026-11-15T12:00:00Z`. It reaches `runSweep`, with an age below one day regardless of the calendar. The hosted census actually reran it with a +2-day shift and reported **18/18 pass**. The current [fixture](../../test/sweep/a-dependency-hold-on-unchanged-inputs-is-not-judged-again.test.ts#L47) retains the injection and derives both times from yesterday's UTC midnight.
- `test/fix-lane/a-fix-child-rereads-the-fleet-hold-at-its-claim-and-its-worker-start.test.ts`: its historical `2026-11-13T11:00:00Z` activity would nominally reach fourteen days on November 27 at 11:00Z. It tests `buildFixDispatchEnvelope` and `runFixDispatchChild`, reaching neither `runSweep` nor `deriveDisposition`. It supplies no disposition clock because no disposition is evaluated. The current [PR view](../../test/fix-lane/a-fix-child-rereads-the-fleet-hold-at-its-claim-and-its-worker-start.test.ts#L27) uses relative activity; the historical stamp was already harmless to this row.
- `test/fix-lane/fix-rounds-with-no-progress-on-one-criterion-get-a-different-remedy.test.ts`: `NOW = Date.parse("2026-11-14T12:00:00Z")` supplies both activity and `deps.now`; its `runSweep` calls are safe.
- `test/fix-lane/a-needs-design-outcome-is-sorted-by-kind-and-gets-its-remedy.test.ts`: the November 14 `nowIso` literal stamps an amendment comment. Its sweep activity and injected `now` share a real-clock sample; that comment stamp is not the stale-row input.
- `test/fix-lane/manual-fix-collects-independent-red-evidence.test.ts`: the October 25 `updated_at` is captured by a replacement `route` that returns before the disposition ladder.

Current state: the progress file now derives `ACTIVITY_MS` from `systemClock.now() - 3_600_000`, including the earlier round's timestamp and run identifier; the run-branch file derives `STAMP` from `Date.now() - 3_600_000`. Neither verb pins `now`, but both supply activity one hour behind the clock it reads. The progress file's separate pinned criterion 5 remains unchanged. The [December 15 fixture report](../recon/fix-lane-fixture-clock.md) ran 99 fix-lane files and found no wall-clock abandonment failures; its sole failure was an unrelated provider-argv assertion. This run inspected the current 100-file directory and the historical evidence; it did not repeat that full test run.

## Census verdict

**Both failing fixtures should have been recognized as clock-aged activity inputs ahead of their cutoffs. Neither was measured by the census installed in the failing run.** They should not have been charged to PR #21229 as newly introduced fixture debt. Recognition, reporting and blocking are separate questions here.

For each file on the observed PR run, the verdict is: unsafe fixture, missed by recognition, but already outside the installed upcoming-crossing window. Even with alias recognition repaired, the after-expiry filter would not demand a refusal on that run. The census's CLEAR did not establish fixture safety.

| Fixture | Should it have been identified? | Why the actual PR-run census did not flag it |
| --- | --- | --- |
| Progress-judgment file | Yes: `updated_at: STAMP` reaches real-clock disposition. Its separate pinned `lastActivityAt: at` case is safe. | The historical scanner resolves a literal directly after the field, plus selected `new Date(ANCHOR …).toISOString()` forms. It does not resolve the string alias `STAMP`. It measured zero stamps in this file, and its recorded population map contains no floor for this newly added file. |
| Run-branch file | Yes: its `updated_at: STAMP` reaches the same real-clock router even though dispatch is injected. | The same alias-resolution gap produces a zero population, with no recorded per-file floor. The injected route is not an exemption: it calls the real router. |

The installed [historical scanner](https://github.com/craigoley/remudero/blob/279fd2a8ed013d24c612aa72cc84da0b74640258/scripts/expiring-fixture-census.mjs#L214) confirms this mechanism. A read-only evaluation of its pure `censusExpiringFixtures` and `isBlocked` functions over the exact archived fixture texts returned population **0 for each file**, both at November 27 12:00Z and November 28 18:03:32Z. The positive control placed each same stamp directly in `lastActivityAt: "…"`: population became **1**, proving that the scanner saw the supplied corpus and recognized that field. Before expiry each control was reported as inherited and did not block; after expiry each moved to `alreadyExpired` and did not block. The original test files were not edited or executed for this probe.

This matters in addition to the alias gap:

- On a PR run, `readBaseFile` defaults to `origin/main`. Recognized crossings already in that base are normally named as inherited rather than charged to the PR. Under W1-T7812, a recognized crossing within 24 hours also gets a shifted-suite verdict, which can block even an inherited crossing if the suite fails. These files never reached that probe because they had zero recognized stamps.
- The census's `daysLeft <= 0` arm records already-expired stamps separately, before base attribution and near-crossing verification. By this PR's 18:03:32Z creation time both stamps had expired. Even resolving the aliases at that time would not have put them in the upcoming-crossing report. Its inference that an expired fixture is already green was false for these two fixtures.
- On push-to-main, **W1-T5826** makes CI pass `CENSUS_MAIN_BRANCH_RUN=1` and `--base HEAD^`. For crossings without a near-run verdict, an inherited calendar crossing is warned ahead against the push's parent; a new or moved crossing can block. An unreadable parent keeps strict behavior. This prevents `origin/main` from excusing itself on its own run, but cannot recover aliases the scanner never recognizes, or expired entries omitted from `reported`. The wiring remains in [CI](../../.github/workflows/ci.yml#L574).

There is direct hosted evidence that the census ran, rather than being skipped: [run `46173768848`, light-gates job `141098330368`](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098330368) printed at **18:12:21Z**:

```text
expiring-fixture-census: CLEAR -- near crossings stayed green in their shifted re-runs; 53 crossing(s) reported below:
```

It subsequently published `comment-load-ratchet=success expiring-fixture-census=success console-parity=success write-only-ledger-step=success`. Its recognized dependency-hold fixture passed the shifted control described above. Neither failing file appears in its crossing report.

The current scanner has since acquired binding resolution: running its pure census on those same historical texts at November 27 12:00Z measured **3** activity fields in the progress file (including the safe pinned sweep case) and **1** in the run-branch file. All four were attributed to the supplied base. This establishes that today's alias handling differs from the incident version; it does not make the historical CLEAR evidence a successful clock audit or prove automatic clock-safety classification.

Related evidence and disposition:

- **MASTER-PLAN R56-3(ii)** asks for the count of required checks red outside the PR's diff, their names and artifacts, and whether repair landed, or an explicit unavailable count. The measured later run has **four failed CI jobs**, named above, from **two fixture files** unchanged by that PR. The required-check count is **unavailable** here: the job listing alone does not establish branch-protection requirements. Repair landed in `40f1f4755f9a4dde63ce61b02cde97d048bcf772` / #21225. The original [R56-3(ii) proposal text](https://github.com/craigoley/remudero/blob/bf1ba6c83a/MASTER-PLAN.md#L1991) carries the census **warn-and-file** golden as **NOT FILED**; its open successor is [P79](../../plan/proposals.d/P79-shared-counter-census-blocks-everyone.yaml). An inherited warning is not evidence that a repair task was filed. No task is filed by this note.
- **W1-T4739**, [merged PR #7737](https://github.com/craigoley/remudero/pull/7737), explains four fixed-clock census entries in three files: `test/follow-up-policy-stale.test.ts`, `test/follow-up-policy-stops.test.ts`, and two entries in `test/review-reuse-discrimination-outcome.test.ts`. The first pair pins September 21 policy evaluation; the review-reuse cases call `postReview` directly and bypass stale-days disposition. Those are cleared examples of census false positives, unlike the real-clock router paths here.
- **W1-T220** concerns coverage-ratchet reporting and nondeterministic child-coverage aggregation, documented in [the review-gate account](../review-gate.md#coverage-ratchet-out-of-repo-temp-dir-records-excluded-2026-07-23-w1-t220). Here the named assertions failed again without instrumentation, and the cutoff follows directly from their runtime activity producer. An aggregate coverage failure should retain those specific fixture causes.

## Follow-up implement

The fixture remedy is already present at this checkout. Use the following per-file specification when assessing a follow-up; do not replace the old literals with newer fixed dates or duplicate the landed repair.

| File | Required fix and preservation constraint | State at this checkout |
| --- | --- | --- |
| `test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts` | Relativize the verb's activity stamp to the clock read by `routeFix`, one hour earlier. Derive the prior round timestamp and matching run identifier from that same sample, preserving its three-hour lead and the exclusion of that seed round from newly observed rows. Retain the explicit `deps.now` in criterion 5. | Implemented by #21225: `ACTIVITY_MS`, `STAMP`, and `PRIOR_ROUND_MS` carry these relationships. |
| `test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts` | Relativize the shared `STAMP` to `Date.now() - 3_600_000`; keep the REST activity, review rows and status timestamps on that same sample. Preserve the real `routeFix` call so the routing assertions still exercise production disposition. | Implemented by #21225. |

A bounded prevention follow-up can use `test/expiring-fixture-census.test.ts` to preserve recognition of both historical `STAMP`-alias shapes with before-cutoff, inherited-base, and already-expired cases. `scripts/expiring-fixture-census.mjs` already resolves those aliases; any remaining change there should report actionable inherited or missed-expiry evidence with the actual file and cutoff, preserving the distinction between pinned cases and real-clock consumers and preserving the PR attribution policy. Automatic warn-and-file ownership is the separate, still-unfiled R56-3(ii)/P79 proposal, not a waiver or gate change authorized by this note. Validate any fixture repair serially with both named fixture suites and a private-TMPDIR clock shift beyond the old November 28 boundary; assert the intended router outcomes and complete test summaries, not merely absence of the abandonment string.
