# Does the sweep quiet poll still guard late gh calls at zero gap? The restart and views-timing loops wait 20 quiet rounds.

Yes, within its observation window. All six fixtures already use a zero shared read gap. The poll provides bounded protection and should stay in place.

At `f597358c169779210fcc07224ed7c6b15d346f51`, each loop samples the shim's child start/end events every 50 ms. Any change in event count or any unmatched start resets the quiet count. Teardown restores `PATH` after 20 quiet rounds for the restart and views-timing loops, after 40 for the other three, or after 600 total rounds. A pending read before spawn has no event. [Shim event recording](../../test/helpers/gh-shim.ts#L126)

With exact 50 ms steps, an in-memory replay caught a start at 1,950 ms and an end at 2,050 ms, then exited at 4,050 ms. With the first start at 2,050 ms, it exited at 2,000 ms. With a call open from 100 ms through 31,000 ms, it exited at the 30,000 ms cap. The replay used simulated events only.

## fixture-by-fixture

The hook supplies `readOpenPrsForRefill` to `runSweepLightPass`. A lane release can launch the unawaited refill controller, and the pass can also schedule it with `setImmediate`. The callback calls `readViews("refill")`, which can reach `buildOpenPrViewsAsync` and `ghJsonAsync`. On the direct CLI path, transport awaits admission and cadence before spawning with the environment in effect at spawn. A refill that gets that far after restoration can resolve the executable outside the shim. The audit establishes the path and the missing teardown guarantee. Actual late-spawn timing under suite load was unmeasured. [Refill wiring](../../src/cli/commands/sweep.ts#L1902) [Lane release](../../src/lib/sweep.ts#L36180) [Controller](../../src/lib/sweep.ts#L40759) [View transport](../../src/lib/tick-read-worker.ts#L3147) [Async spawn path](../../src/lib/github-transport.ts#L535)

### Open-PR views timing

The timing test sets `RMD_GH_SHARED_READ_GAP_MS=0`. Its `finally` watches one shim after the idle hook returns, including the own-view refill when a review frees its lane. A call can start after restoration if the refill or its next read misses the window. The default views pacer has its own gap. The other four tests use in-memory fetches and skip this poll. [Fixture and teardown](../../test/sweep/the-open-pr-views-phase-finishes-in-under-a-minute.test.ts#L125)

### Idle light pass using tick views

Both hook tests set `RMD_GH_SHARED_READ_GAP_MS=0`. Cleanup watches one shim after the stale-generation own-read case and the served-list act-time guard and merge case. A refill's own view read can still start after restoration. The injected views pacer uses zero gaps and a no-op sleeper, leaving the producer's lifetime as a separate concern. [Fixture and teardown](../../test/sweep/an-idle-light-pass-decides-from-the-tick-reads-open-pr-views.test.ts#L72)

### Restart and boot tick-view reuse

The hook fixture sets `RMD_GH_SHARED_READ_GAP_MS=0`. Its `settle()` observes every shim the fixture installed. Cleanup calls it before removing the shims. Tests also use it to observe the refill's own list read and before changing a served generation or switching shim and cache. A call can start after restoration even when the test has awaited review completion. The default views pacer can hold refill reads before they reach any shim. [Fixture and teardown](../../test/sweep/a-restart-reads-each-open-pull-request-once-before-the-first-review.test.ts#L88) [Explicit refill check](../../test/sweep/a-restart-reads-each-open-pull-request-once-before-the-first-review.test.ts#L185)

### Last-good list after a failed read

The hook fixture sets `RMD_GH_SHARED_READ_GAP_MS=0` and observes all installed shims. The wait covers later own-view reads after reviews on a last-good list, including the real-list 403 case. The views pacer records backoff requests with a fake sleeper. A call can start after restoration if a refill or an own read that outlives the view deadline has another spawn pending. The separate slow-read test uses a controlled promise and skips shim cleanup. [Fixture and teardown](../../test/sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails.test.ts#L82) [Slow-read test](../../test/sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails.test.ts#L186)

### No-scope pass using tick views

The fixture sets `RMD_GH_SHARED_READ_GAP_MS=0` and injects a zero-gap views pacer with a no-op sleeper. One shim is observed in cleanup and in explicit calls to `settle()`. Two tests use it to observe the refill after the hook returns. One checks for the list, check-run, and status reads that the initial served pass avoided. A delayed refill or its next read can still start after restoration. [Fixture and teardown](../../test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts#L80) [Refill assertions](../../test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts#L242)

## wall-clock floor

Each restart or views-timing poll requests at least 20 × 50 ms = 1 s of timer waits, and each other poll at least 40 × 50 ms = 2 s. Count named tests once and every poll invocation on a passing run. Resets can add waits up to the cap of 600 × 50 ms = 30 s per invocation, plus scheduling and event-file reads.

| Suite | Named tests reaching poll | Cleanup polls | Explicit `settle()` polls | Total poll floor |
| --- | ---: | ---: | ---: | ---: |
| Open-PR views timing | 1 of 5 | 1 | 0 | 1 s |
| Idle tick views | 2 of 8 | 2 | 0 | 4 s |
| Restart and boot | 13 of 15 | 20 | 4 | 24 s |
| Last-good list | 5 of 6 | 5 | 0 | 10 s |
| No-scope tick views | 6 of 6 | 11 | 8 | 38 s |
| Light-pass time attribution | 2 of 3 | 2 | 0 | 4 s |
| **Total** | **29 of 43** | **41** | **12** | **77 s** (five sweep suites) |

The attribution row is the sixth poll suite. Its two cleanup polls each take the 2 s minimum, and its third named test uses no shim.

Restart runs five fixtures in the missing/old generation test, two in the idle/drain test, three in the scope-guard test, and two in the failed-source test. Its four explicit polls cover the own refill, two generation transitions, and the first shim before a head change. No-scope runs two fixtures in the scope test and five in the stale/missing-generation test. Its eight explicit polls comprise one refill check, two generation transitions, four timing scopes, and one list/check/status refill check.

One per named test gives 14 × 1 s + 13 × 2 s = 40 s. Counting every actual invocation gives 57 s in teardown (21 polls at 1 s, 18 at 2 s) and 20 s within tests (4 at 1 s, 8 at 2 s), or 77 s of serial timer waits across the files. An elapsed CI pass can overlap files and pay additional time for work and timer delays.

## requested anchors not matching this head

The ops record asked for these line anchors. At this head they do not name the cited code, so the links above use the verified lines instead:

- `src/cli/commands/sweep.ts#L1894` is not the refill wiring; `readOpenPrsForRefill` is at line 1902.
- `src/lib/sweep.ts#L40132` is not the refill guard; `if (refillRunning)` is at line 40759.
- `src/lib/sweep.ts#L25469` is not `drainInFlightReviews`; that function is at line 25798.
- `src/lib/tick-read-worker.ts#L3145` is not `buildOpenPrViewsAsync`; that function is at line 3147.

## zero-gap census

Searching `test/` for the env key and its exported alias `GH_SHARED_READ_GAP_ENV` found 35 test files that set it and one setup file. The 35-file count is the measured figure and is unchanged; `github/a-light-pass-names-where-its-time-went.test.ts` is not among those 35 census rows and is listed separately below. The census records explicit fixture cases, including fresh environment objects that omit the key to reach the default. Fixtures using the process environment can inherit a value. The coverage preload supplies `"0"` via `??=` when `NODE_V8_COVERAGE` is set, preserving an existing override. [Coverage preload](../../test/setup/tmp-hygiene.ts#L151)

The schema registers an override. `resolveGhSharedReadGapMs` takes any finite nonnegative override. Unset, blank, or invalid values take `normalGhReadGapMs()`, which uses the installation's `readGapMs()` when it has a consumer count and 1,500 ms otherwise. The separate views pacer also uses that normal gap when no fixed pacer gap is passed, even with a zero shared gap. [Schema](../../src/lib/config-schema.ts#L597) [Budget gap](../../src/lib/github-transport.ts#L781) [Shared-gap resolution](../../src/lib/github-transport.ts#L1143) [Views pacer](../../src/lib/github-transport.ts#L853)

| File under `test/` | Fixture setting in ms |
| --- | --- |
| `a-light-pass-reaches-review-eligibility-without-waiting-on-ready-refresh-reads.test.ts` | 0 |
| `a-ready-pr-main-moved-under-is-refreshed-on-the-light-pass.test.ts` | 0 |
| `an-async-gh-read-waits-its-cadence-gap-without-blocking.test.ts` | 0, 20, 30, 40 |
| `an-async-gh-write-is-never-coalesced.test.ts` | 0 |
| `an-interactive-gh-read-awaits-its-cadence.test.ts` | 0, 30 |
| `check-test-test-next-task-id-waits-for-the-shared-read-floor-test-ts.test.ts` | 0 |
| `daemon/a-cadence-child-api-read-presents-an-unexpired-token.test.ts` | 0 |
| `daemon/an-interphase-review-pass-arms-a-ready-pr.test.ts` | 0 |
| `daemon/repair-lanes-stay-open-while-the-boot-review-pass-runs.test.ts` | 0 |
| `daemon/the-first-tick-counts-the-early-tick-read-as-its-own.test.ts` | 0 |
| `daemon/the-light-pass-plan-merge-budget-takes-the-daemons-bound.test.ts` | 0 |
| `daemon/the-plan-merge-budget-is-measured-between-ticks-not-batches.test.ts` | 0 |
| `gardeners/a-garden-pass-child-never-presents-an-expired-token.test.ts` | 0 |
| `gardeners/gardener-reads-large-pinned-source.test.ts` | 0 |
| `github/a-cli-gh-read-floor-follows-the-measured-secondary-limit.test.ts` | 1,500 override |
| `github/a-daemon-sync-github-read-never-sleeps-on-its-loop.test.ts` | 0, 100 |
| `github/a-light-pass-names-where-its-time-went.test.ts` | 0 |
| `github/a-paced-read-stands-down-past-a-short-wait-for-the-installation-reset.test.ts` | 0 |
| `github/the-fleets-app-installation-stays-under-its-hourly-rate-limit.test.ts` | 0 |
| `github/the-pacer-waits-out-a-normal-gap-on-the-daemon-loop.test.ts` | 0 |
| `github/the-read-gap-follows-the-installation-budget.test.ts` | 0, 250, installation-budget default from a fresh env with no key |
| `github/the-shared-read-gap-is-waited-out-on-the-daemon-loop.test.ts` | 0, 100, 1,500 override, default branch from a fresh env with no key |
| `inbox/escalation-correspondence-serving.test.ts` | 0 |
| `review/a-review-view-awaits-its-github-admission.test.ts` | 0, 25 |
| `review/an-ops-task-hand-build-has-its-body-and-proofs-checked-before-it-is-pushed.test.ts` | 0 |
| `setup/tmp-hygiene.ts` | 0 when coverage is on and the key is unset |
| `sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails.test.ts` | 0 |
| `sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts` | 0 |
| `sweep/a-ready-plan-pr-merges-in-the-light-pass-that-finds-it.test.ts` | 0 |
| `sweep/a-restart-reads-each-open-pull-request-once-before-the-first-review.test.ts` | 0 |
| `sweep/an-idle-light-pass-decides-from-the-tick-reads-open-pr-views.test.ts` | 0 |
| `sweep/the-open-pr-views-phase-finishes-in-under-a-minute.test.ts` | 0 |
| `the-fix-lane-gardener-prices-unseamed-catches-and-swapped-reds.test.ts` | 0 |
| `the-fix-lane-gardener-survives-an-unreadable-ci-log.test.ts` | 0 |
| `the-freshness-drains-sync-spawns-run-off-the-loop.test.ts` | 0 |
| `the-transport-paces-its-own-reads.test.ts` | 0 |
| `triage-plan-deps-seam.test.ts` | 0 |

All six poll fixtures and the sixth sweep file that sets the key use zero. Across the census, several transport tests deliberately use nonzero overrides, and two use fresh environments to exercise the default branch. The installation-budget suite explicitly checks the unset override against two budget gaps. [Budget regression](../../test/github/the-read-gap-follows-the-installation-budget.test.ts#L307) [Unset cadence scene](../../test/github/the-shared-read-gap-is-waited-out-on-the-daemon-loop.test.ts#L33)

## admissible idle signal

None exists for this teardown at the inspected revision. The hook promise can settle with the refill controller still scheduled or running. The controller's `refillRunning` flag is local. The last-good-list reader can return a fallback while its private own-read promise keeps running. An empty shim event window sees neither pending producer. [Refill scheduling](../../src/lib/sweep.ts#L36764) [Private list read and fallback](../../src/lib/light-pass-open-pr-list.ts#L89)

`drainInFlightReviews` is a bounded exit operation that closes refill intake by default and snapshots reviews already in flight. A refill view read can already be running before it registers a review. The exit drain can also suppress the refill whose reads the restart and no-scope tests assert. An empty review count or transport snapshot at one instant leaves future launches unaccounted for. [Exit drain](../../src/lib/sweep.ts#L25798) [Read before refill admission](../../src/lib/sweep.ts#L36555)

The replacement requires a fixture-scoped idle signal that covers scheduled and active refill chains, own-view reads surviving a fallback, and queued and running transport work. It must resolve with the shim still installed and with every producer that could launch another call finished.
