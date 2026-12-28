# Timed-out shard per-test timings

Whether the slowdown extended beyond the named tests: **UNKNOWN**. The specified head has no timed-out CI or coverage shard jobs, so it supplies no timed-out per-test observations to compare. This is an unavailable comparison, not evidence that other tests were fast.

## Scope and provenance

The requested head is `1b2756796b50a54a9a8ea1a809d4c79ab28da503`. Read-only Actions API and log retrieval on 2026-12-27 found one CI workflow run on that exact head:

| Run | Workflow | Event / branch | Created UTC | Attempt | Conclusion |
| --- | --- | --- | --- | --- | --- |
| [50424592425](https://github.com/craigoley/remudero/actions/runs/50424592425) | `.github/workflows/ci.yml` | push / main | 2026-12-19T01:20:55Z | 1 | success |

The [head-filtered run list](https://api.github.com/repos/craigoley/remudero/actions/runs?head_sha=1b2756796b50a54a9a8ea1a809d4c79ab28da503&per_page=100) returned `total_count: 31` and 31 entries, of which exactly one had path `.github/workflows/ci.yml`. The other 30 belong to other workflows. Thus this is a complete head-level CI census, not a search restricted to failed runs.

The [all-attempt job list](https://api.github.com/repos/craigoley/remudero/actions/runs/50424592425/jobs?filter=all&per_page=100&page=1) returned `total_count: 61` and 61 jobs; page 2 returned zero jobs. All entries have `run_attempt: 1`, consistent with the [run metadata](https://api.github.com/repos/craigoley/remudero/actions/runs/50424592425). A separate unauthenticated REST read with `per_page=10&page=1` returned the same total and the same first ten job identities and conclusions. This cross-check changes both client and page size.

The positive control for the timeout census is the nonempty population: all eight `ci-shard` and sixteen `coverage-shard` indices are present, and all 24 have conclusion `success`. The workflow at the requested head independently declares counts 8 and 16. Its eight `test-slow-shard` jobs also succeeded. No job in the complete 61-job response has conclusion `timed_out`. A test-level timeout diagnostic, a retry or a long step would not establish a GitHub job-level timeout.

### Timed-out shard inventory

| Job family | Timed-out jobs found | Run ID | Timed-out job IDs / indices / starts | Configured shard count |
| --- | ---: | --- | --- | ---: |
| ci-shard | 0 | 50424592425 | None | 8 |
| coverage-shard | 0 | 50424592425 | None | 16 |

There are no timed-out-job rows, no timed-out logs to classify as containing or lacking per-test lines, and no timed-out durations. Per-test timing for the requested timed-out population is **UNKNOWN**. A timed-out shard with no TAP/spec test result lines would likewise be UNKNOWN; file-level or step-level durations cannot fill that gap.

### Successful jobs establishing the census

All rows belong to run `50424592425`, attempt 1. Starts are API `started_at` values in UTC, not test start times.

| Job / shard index and count | Job ID | Started UTC | Conclusion |
| --- | --- | --- | --- |
| ci-shard (1/8) | [155593120019](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593120019) | 2026-12-19T01:49:09Z | success |
| ci-shard (2/8) | [155593120012](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593120012) | 2026-12-19T01:49:11Z | success |
| ci-shard (3/8) | [155593120034](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593120034) | 2026-12-19T01:49:09Z | success |
| ci-shard (4/8) | [155593120033](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593120033) | 2026-12-19T01:49:09Z | success |
| ci-shard (5/8) | [155593120021](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593120021) | 2026-12-19T01:49:09Z | success |
| ci-shard (6/8) | [155593119849](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593119849) | 2026-12-19T01:49:20Z | success |
| ci-shard (7/8) | [155593119777](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593119777) | 2026-12-19T01:49:09Z | success |
| ci-shard (8/8) | [155593119801](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593119801) | 2026-12-19T01:49:10Z | success |
| coverage-shard (1/16) | [155593212356](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212356) | 2026-12-19T01:49:25Z | success |
| coverage-shard (2/16) | [155593212286](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212286) | 2026-12-19T01:49:26Z | success |
| coverage-shard (3/16) | [155593212293](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212293) | 2026-12-19T01:49:24Z | success |
| coverage-shard (4/16) | [155593212276](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212276) | 2026-12-19T01:49:26Z | success |
| coverage-shard (5/16) | [155593212305](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212305) | 2026-12-19T01:49:26Z | success |
| coverage-shard (6/16) | [155593212296](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212296) | 2026-12-19T01:49:26Z | success |
| coverage-shard (7/16) | [155593212323](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212323) | 2026-12-19T01:49:25Z | success |
| coverage-shard (8/16) | [155593212343](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212343) | 2026-12-19T01:49:25Z | success |
| coverage-shard (9/16) | [155593212461](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212461) | 2026-12-19T01:49:26Z | success |
| coverage-shard (10/16) | [155593212348](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212348) | 2026-12-19T01:49:26Z | success |
| coverage-shard (11/16) | [155593212294](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212294) | 2026-12-19T01:49:27Z | success |
| coverage-shard (12/16) | [155593212345](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212345) | 2026-12-19T01:49:25Z | success |
| coverage-shard (13/16) | [155593212319](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212319) | 2026-12-19T01:49:24Z | success |
| coverage-shard (14/16) | [155593212414](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212414) | 2026-12-19T01:49:25Z | success |
| coverage-shard (15/16) | [155593212307](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212307) | 2026-12-19T01:49:25Z | success |
| coverage-shard (16/16) | [155593212733](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212733) | 2026-12-19T01:49:26Z | success |

## Comparison population and sample sizes

The seven-day pre-run window is `2026-12-12T01:20:55Z <= created_at < 2026-12-19T01:20:55Z`. The [passing main-push run query](https://api.github.com/repos/craigoley/remudero/actions/runs?branch=main&event=push&status=success&created=2026-12-12T01%3A20%3A55Z..2026-12-19T01%3A20%3A54Z&per_page=100&page=1) returned 100 of 1,953 runs across workflows. Filtering that page by `.github/workflows/ci.yml` found 15 CI runs. The five most recent are below. This is a bounded selection of five available candidates, not a census of every CI run in the seven days.

Each candidate's `jobs?filter=all&per_page=100&page=1` response contained all 61 advertised jobs, with all eight CI and sixteen coverage indices present and successful. Thus five passing main runs with matching shard counts are available at the metadata level.

| Passing main run | Created UTC | Head | Successful CI indices | Successful coverage indices |
| --- | --- | --- | ---: | ---: |
| [50423613380](https://github.com/craigoley/remudero/actions/runs/50423613380) | 2026-12-19T01:12:29Z | `3af67e10c3fbe4a6f586bcd126623f0739c8d655` | 8/8 | 16/16 |
| [50420330472](https://github.com/craigoley/remudero/actions/runs/50420330472) | 2026-12-19T00:44:55Z | `9d4e355cc98fd40b2c198479c4b732aa46950d3e` | 8/8 | 16/16 |
| [50410604517](https://github.com/craigoley/remudero/actions/runs/50410604517) | 2026-12-18T23:29:13Z | `85f147c720d5928da2c3e837d8a59d276cda98c4` | 8/8 | 16/16 |
| [50406991777](https://github.com/craigoley/remudero/actions/runs/50406991777) | 2026-12-18T23:03:39Z | `bc23d3c64e749a9699e057758b9df076b8a0eba5` | 8/8 | 16/16 |
| [50394483256](https://github.com/craigoley/remudero/actions/runs/50394483256) | 2026-12-18T21:43:11Z | `6bb8be0f2e48c20f6cd4b340270102b8157ba746` | 8/8 | 16/16 |

The requested run itself has eight successful CI jobs and sixteen successful coverage jobs. These are potential same-run controls, but none pairs with a timed-out job of the same family, index and count: that target population is empty. Different shard indices are not substituted as per-test matches.

Sample sizes used for timing ratios: **0 timed-out test observations, 0 matched per-test comparison observations, 0 ratios**. The five main runs above are metadata-qualified candidates; their per-test logs were not used to construct a timing baseline. The successful coverage job inspected below bypassed actual test execution, illustrating why job success alone is insufficient to qualify a per-test sample.

## Per-test observations and SLOW classification

SLOW requires a timed-out-shard test duration of at least 30 seconds and a ratio of at least 2. The ratio is that test's duration divided by its comparison median, matching the individual test within the same job family and shard index/count. File wrappers, suite totals and step times are excluded. Repeated executions must retain their attempt identity rather than being silently counted as distinct runs.

| Timed-out test | Timed-out duration | comparison median | Ratio | Timed-out / comparison samples | SLOW outside named two |
| --- | --- | --- | --- | --- | --- |
| No timed-out job exists on this head | UNKNOWN | UNKNOWN | Undefined | 0 / 0 | UNKNOWN |

No test can be classified SLOW from this target population. This does not mean that zero tests slowed down. There is no timed-out numerator, so no median or ratio is calculated, including from the passing-job data.

As a log-access positive control, the [successful CI 1/8 log](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593120019) was retrieved and contains actual TAP result records with `duration_ms`. At `02:00:45.3324141Z` it emits `# tests 2033`, followed by `# fail 0` at `02:00:45.3324907Z`; the manifest reports a complete 237/237-file rest run. These are successful-run observations, not timed-out-shard samples. The log also contains pool diagnostics and probe reruns, so counting every result line as one independent comparable test would be invalid. Nearby output is not used to attribute a failure to a test.

## Cross-check against the named two tests

The slowdown beyond the named tests is **UNKNOWN** for the specified head. The source run's harvest record was not supplied, and no such record was available in the checkout evidence. The two authoritative names are therefore UNKNOWN. No names are inferred from neighboring TAP output or borrowed from another incident.

The existing [shard load comparison](../forensics/w1-t16913-shard-load-comparison.md) concerns run `48352843044` at head `4fdbb3a882b89303c09bee43a69e7d602e98e677`, not the requested head. The [authoritative-record note](../forensics/w1-t16913-authoritative-record.md), which the requested commit introduced, explicitly distinguishes that older affected run from later investigative heads. Its historical timings and named tests are not measurements of this head.

Neither YES nor NO is supported: there are no measured timed-out shards and the harvest names are unavailable. Consequently no SLOW test can be marked as outside the two names.

## File-level telemetry and its availability

The file-level duration telemetry exists in this head's production CI path. The historical [duration reporter](https://github.com/craigoley/remudero/blob/1b2756796b50a54a9a8ea1a809d4c79ab28da503/scripts/test-duration-reporter.mjs#L4-L23), also unchanged in the inspected checkout, accepts only top-level `test:complete` events whose name resolves to the physical `.test.ts` file. It keeps the maximum wrapper duration for each file, rounds up milliseconds, and emits `{"version":1,"files":{...}}`. Nested and separately named top-level tests do not become entries. This is file-wrapper wall time, not individual-test timing.

The [historical workflow](https://github.com/craigoley/remudero/blob/1b2756796b50a54a9a8ea1a809d4c79ab28da503/.github/workflows/ci.yml) sets `RMD_TEST_DURATION_OUTPUT` for CI shards. The [manifest runner](https://github.com/craigoley/remudero/blob/1b2756796b50a54a9a8ea1a809d4c79ab28da503/scripts/test-tier-manifest.mjs#L1173-L1201) passes that destination to the reporter and keeps pool/retry evidence separate. The workflow uploads `test-duration-shard-<index>` with one-day retention. The inspected CI 1/8 log confirms `test-duration-shard-1` was uploaded at `2026-12-19T02:21:57.9261776Z`: artifact ID `17285349885`, 15,867 bytes. Thus telemetry was actually produced for this run, not merely configured.

The coverage command also configures that reporter at `coverage/test-durations.json`, uploaded as `coverage-duration-shard-<index>` with seven-day retention. However, the inspected [coverage 1/16 log](https://github.com/craigoley/remudero/actions/runs/50424592425/job/155593212356) explicitly says at `2026-12-19T01:50:00.6928507Z` that real coverage work is skipped on a push event. At `01:50:01.6477019Z` it reports `No files were found with the provided path: coverage/test-durations.json. No artifacts will be uploaded.` Its successful conclusion is not evidence of passing instrumented tests or available per-test timings.

The [run artifact inventory](https://api.github.com/repos/craigoley/remudero/actions/runs/50424592425/artifacts?per_page=100&page=1) returned `total_count: 0` on the retrieval date. The historical successful CI upload is the positive control against reading today's empty inventory as proof that telemetry never existed. The CI artifact's one-day retention has elapsed; the inspected coverage job never uploaded duration evidence. No artifact bytes were retrieved. File-level telemetry, file intervals, API job durations and step durations are never treated as per-test data in this report.

## Inspection and limitations

Repository inspection used HEAD `981c44a6280c7c5f670f581fea6b7c973b50654d`. The local `origin/main` was `34f9256c9334143e349ad80eaf41d1c0b0ba5212`, with this checkout three commits behind and zero ahead. The requested report path was absent from that tracking tree, so none of its five text proofs already passed there. The historical commit, workflow and reporter were read directly from this checkout; conclusions about the CI jobs come from the fresh API reads above.

The concrete blocker is a mismatch between the requested timed-out population and the specified head's observed successful jobs. This report preserves the specified head and records the empty census instead of substituting the older incident. It makes no causal claim about CPU load or runner conditions. No workflow or reporter change is needed to document these observations.
