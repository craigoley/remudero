# W1-T16913 shard load comparison

Shard 4 repeated its timeout without a broad slowdown across passing siblings. Shard 6 passed on retry, leaving the shared load test inconclusive.

## Run and comparison window

The [authoritative record](w1-t16913-authoritative-record.md) pins [CI run 48352843044](https://github.com/craigoley/remudero/actions/runs/48352843044) for PR [#21946](https://github.com/craigoley/remudero/pull/21946), at head `4fdbb3a882b89303c09bee43a69e7d602e98e677`. The run was created at 16:44:25 UTC on 2026-12-09. Its [planner job](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148477857609) emitted `shards=[1,2,3,4,5,6,7]` and `count=7`.

The comparison window was 2026-12-09 00:00 UTC to 2026-12-10 00:00 UTC. Five passing runs within that window supplied 35 passing shard jobs. The sample excludes the affected run and green jobs that bypassed slow-tier tests. All five comparison heads had the same `scripts/test-tier-manifest.json`, `scripts/test-tier-manifest.mjs` and `.nvmrc` blobs as the affected head. Each of the 35 job logs also showed the identical ordered file list for its shard number. The four PR runs and the one main push ran the same selections. The push enables failed-file retry, but all seven of its jobs produced one complete, passing TAP stream.

| Passing run | Created UTC | Event and reported attempt | Head |
| --- | --- | --- | --- |
| [48284138915](https://github.com/craigoley/remudero/actions/runs/48284138915) | 10:43:57 | pull request, 1 | `2e8481644e` |
| [48307190490](https://github.com/craigoley/remudero/actions/runs/48307190490) | 12:58:18 | pull request, 1 | `5a3f5c45d5` |
| [48331738556](https://github.com/craigoley/remudero/actions/runs/48331738556) | 15:04:45 | pull request, 4 | `a2147472ff` |
| [48355812993](https://github.com/craigoley/remudero/actions/runs/48355812993) | 16:58:39 | push to main, 1 | `3e334d6dd4` |
| [48380300470](https://github.com/craigoley/remudero/actions/runs/48380300470) | 18:58:37 | pull request, 1 | `58a6398517` |

## Runner identity and wall time

Runner name comes from the job API's `runner_name`. The log header gives the hosted machine's `Worker ID` and Azure region. It exposes no physical host identity. All nine affected-run jobs below used Ubuntu 26.04 image `20261129.15.1`. Each row has a distinct runner and Worker ID, including the retries. Shards 2 and 4 shared a region on attempt 1, as did shards 1 and 6. The 35 comparison jobs also had 35 distinct runner names and Worker IDs, on Ubuntu 26.04 images `20261129.15.1` and `20261207.23.1`.

Job wall time is GitHub's `completed_at` minus `started_at`. TAP time is the Node test runner's final `# duration_ms` converted to seconds.

| Shard | Attempt and result | Job | Runner name | Hosted machine Worker ID | Region | Wall (s) | TAP (s) |
| --- | --- | --- | --- | --- | --- | ---: | ---: |
| 1/7 | 1 passed | [148478038023](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038023) | GitHub Actions 1001742905 | `75361a15-d775-465a-9438-73bd0e8b4ba4` | eastus | 1,015 | 976.423 |
| 2/7 | 1 passed | [148478038143](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038143) | GitHub Actions 1001742900 | `45e09af6-9dce-4b66-842a-069d1e5efcc5` | northcentralus | 1,295 | 1,245.507 |
| 3/7 | 1 passed | [148478038183](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038183) | GitHub Actions 1001742904 | `4e25c03c-f5be-4813-a48c-36416dc9326d` | westus2 | 1,286 | 1,229.030 |
| 4/7 | 1 timed out | [148478038257](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038257) | GitHub Actions 1001742903 | `65ec03ef-f355-4735-8422-368d8c89d847` | northcentralus | 1,455 | 1,405.620 |
| 4/7 | 2 timed out | [148519055620](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148519055620) | GitHub Actions 1001743127 | `61fe1e47-8f21-4f01-9e8d-a4c83671b3f5` | northcentralus | 1,481 | 1,431.516 |
| 5/7 | 1 passed | [148478038084](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038084) | GitHub Actions 1001742902 | `356ef699-ac52-4b8c-ab25-a0e0f3b2ea39` | eastus2 | 1,097 | 1,057.315 |
| 6/7 | 1 timed out | [148478038187](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038187) | GitHub Actions 1001742901 | `77352e73-7b51-46da-9540-04d89a2b2df4` | eastus | 1,449 | 1,402.163 |
| 6/7 | 3 passed | [148546277856](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148546277856) | GitHub Actions 1001743353 | `146e73d3-1250-482e-b213-bef5361ef28d` | eastus2 | 1,102 | 1,063.213 |
| 7/7 | 1 passed | [148478038031](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038031) | GitHub Actions 1001742899 | `49a4ba85-8b19-46bb-850d-bbaaa7b52b14` | centralus | 963 | 916.171 |

The [attempt 2 job list](https://api.github.com/repos/craigoley/remudero/actions/runs/48352843044/attempts/2/jobs?per_page=100) shows shard 4 reran at 17:39 UTC and retained shard 6's original timings. The [attempt 3 job list](https://api.github.com/repos/craigoley/remudero/actions/runs/48352843044/attempts/3/jobs?per_page=100) shows shard 6 reran at 18:17 UTC and retained shard 4's retry. The shard 4 retry link in the prerequisite record ([148546280460](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148546280460)) has the same runner, Worker ID, wall time and timeout event as the attempt 2 job. The five passing siblings retain their attempt 1 timings across both retries. They provide same-run controls from attempt 1, with no fresh passing siblings at the retry times.

### Passing-run wall and TAP times

Each cell links the shard job and gives wall / TAP seconds, rounded to the nearest second.

| Run | 1/7 | 2/7 | 3/7 | 4/7 | 5/7 | 6/7 | 7/7 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 48284138915 | [915 / 879](https://github.com/craigoley/remudero/actions/runs/48284138915/job/148234278973) | [1000 / 954](https://github.com/craigoley/remudero/actions/runs/48284138915/job/148234278937) | [1288 / 1219](https://github.com/craigoley/remudero/actions/runs/48284138915/job/148234278946) | [1194 / 1155](https://github.com/craigoley/remudero/actions/runs/48284138915/job/148234278820) | [1317 / 1267](https://github.com/craigoley/remudero/actions/runs/48284138915/job/148234278881) | [1150 / 1097](https://github.com/craigoley/remudero/actions/runs/48284138915/job/148234279029) | [969 / 927](https://github.com/craigoley/remudero/actions/runs/48284138915/job/148234279003) |
| 48307190490 | [1097 / 1055](https://github.com/craigoley/remudero/actions/runs/48307190490/job/148314711934) | [900 / 860](https://github.com/craigoley/remudero/actions/runs/48307190490/job/148314712000) | [1284 / 1236](https://github.com/craigoley/remudero/actions/runs/48307190490/job/148314711931) | [1205 / 1163](https://github.com/craigoley/remudero/actions/runs/48307190490/job/148314711902) | [1081 / 1036](https://github.com/craigoley/remudero/actions/runs/48307190490/job/148314711836) | [1417 / 1369](https://github.com/craigoley/remudero/actions/runs/48307190490/job/148314711910) | [957 / 913](https://github.com/craigoley/remudero/actions/runs/48307190490/job/148314711853) |
| 48331738556 | [1235 / 1178](https://github.com/craigoley/remudero/actions/runs/48331738556/job/148503657799) | [1008 / 966](https://github.com/craigoley/remudero/actions/runs/48331738556/job/148503658445) | [1080 / 1031](https://github.com/craigoley/remudero/actions/runs/48331738556/job/148503658907) | [1042 / 1001](https://github.com/craigoley/remudero/actions/runs/48331738556/job/148503656629) | [1255 / 1206](https://github.com/craigoley/remudero/actions/runs/48331738556/job/148503658789) | [975 / 928](https://github.com/craigoley/remudero/actions/runs/48331738556/job/148503659557) | [1305 / 1252](https://github.com/craigoley/remudero/actions/runs/48331738556/job/148503659768) |
| 48355812993 | [995 / 950](https://github.com/craigoley/remudero/actions/runs/48355812993/job/148488737967) | [1091 / 1040](https://github.com/craigoley/remudero/actions/runs/48355812993/job/148488738024) | [1098 / 1053](https://github.com/craigoley/remudero/actions/runs/48355812993/job/148488737843) | [1197 / 1151](https://github.com/craigoley/remudero/actions/runs/48355812993/job/148488737986) | [1114 / 1065](https://github.com/craigoley/remudero/actions/runs/48355812993/job/148488738027) | [1113 / 1044](https://github.com/craigoley/remudero/actions/runs/48355812993/job/148488737916) | [1272 / 1219](https://github.com/craigoley/remudero/actions/runs/48355812993/job/148488738068) |
| 48380300470 | [1060 / 1011](https://github.com/craigoley/remudero/actions/runs/48380300470/job/148576329615) | [1279 / 1229](https://github.com/craigoley/remudero/actions/runs/48380300470/job/148576329574) | [1296 / 1246](https://github.com/craigoley/remudero/actions/runs/48380300470/job/148576329683) | [1143 / 1088](https://github.com/craigoley/remudero/actions/runs/48380300470/job/148576329599) | [1262 / 1206](https://github.com/craigoley/remudero/actions/runs/48380300470/job/148576329640) | [970 / 931](https://github.com/craigoley/remudero/actions/runs/48380300470/job/148576329644) | [1274 / 1221](https://github.com/craigoley/remudero/actions/runs/48380300470/job/148576329663) |

## Per-test duration and timeout evidence

The logs supplied TAP `duration_ms` for individual tests and the UTC timestamp of each result as Actions logged it. TAP may buffer output. The `# Subtest` line arrives with the result and cannot give the test's actual start, and the result's log timestamp can lag completion. The available start and end observations are file-level `dequeued` and `completed` diagnostics. They use a monotonic clock inside the reporter. For each named timeout and retry, both the containing file's reported interval and the test result time are below. [File diagnostics producer](https://github.com/craigoley/remudero/blob/4fdbb3a882b89303c09bee43a69e7d602e98e677/scripts/pool-run-tally.mjs#L26-L62)

- Shard 4's named test is `W1-T14786 the clock sweep reports no new drift for the fifteen suites: dispatch/product-plan-operation` in `test/infra/the-fifteen-clock-drift-suites-pass-a-seven-day-shift.test.ts`.
- Shard 6's named test is `W1-T12152 criterion 3: the build, fix and review lanes each declare their prompt template, so two of their workers given the same template and tools record the same revision` in `test/routing/every-assignment-names-its-risk-its-task-class-and-its-prompt-revision.test.ts`.

| Shard and attempt | File dequeued → completed (UTC) | TAP result (UTC) | Test duration (ms) | Timeout line (UTC and text) |
| --- | --- | --- | ---: | --- |
| 4/7 attempt 1 | 16:52:44.500 → 17:00:48.277 | 17:00:44.247, `not ok 783` | 180,002.494 | 17:00:44.2478946, `error: 'test timed out after 180000ms'` |
| 4/7 attempt 2 | 17:47:47.105 → 17:55:55.958 | 17:55:42.400, `not ok 783` | 180,001.820 | 17:55:42.4293276, `error: 'test timed out after 180000ms'` |
| 6/7 attempt 1 | 17:03:33.329 → 17:06:43.582 | 17:06:37.001, `not ok 1288` | 180,000.869 | 17:06:37.0248487, `error: 'test timed out after 180000ms'` |
| 6/7 attempt 3 | 18:31:34.415 → 18:33:56.883 | 18:33:56.813, `ok 1288` | 139,709.670 | Passed |

In the five comparison runs in table order, the shard 4 clock-sweep test passed in 139.107, 146.651, 119.334, 142.346 and 142.925 seconds. The shard 6 prompt-revision test passed in 143.570, 179.511, 119.726, 138.119 and 125.335 seconds. One passing shard 6 result was within half a second of the timeout limit.

The per-test percentiles use TAP records of type `test`, excluding skips, TODOs and file wrappers. For the paired test ratio, match by title and TAP indentation when that key is unique in the affected job and in all five jobs for the same shard. Keep non-timeout records with durations of at least 10 ms in every job to reduce noise from very short tests. Divide each affected duration by the median of its five matches, then take the median across tests. The file ratio applies the same calculation to the reported dequeue-to-complete intervals for each selected file. Ratios above 1 indicate slower timing.

| Shard and attempt | TAP tests in summary | Measured tests | Test p50 / p90 (ms) | Passing-run p50 range (ms) | Paired tests | Paired test ratio | Paired file ratio |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1/7 attempt 1 | 2,136 | 2,136 | 110 / 2,971 | 101–135 | 1,365 | 0.967 | 0.988 |
| 2/7 attempt 1 | 2,231 | 2,230 | 132 / 3,524 | 95–130 | 1,445 | 1.191 | 1.304 |
| 3/7 attempt 1 | 1,915 | 1,914 | 51 / 4,494 | 40–53 | 1,060 | 1.025 | 1.019 |
| 4/7 attempt 1 | 1,686 | 1,685 | 132 / 4,645 | 102–134 | 1,104 | 1.202 | 1.249 |
| 4/7 attempt 2 | 1,686 | 1,685 | 140 / 4,737 | 102–134 | 1,105 | 1.247 | 1.271 |
| 5/7 attempt 1 | 1,702 | 1,701 | 140 / 4,027 | 128–156 | 1,189 | 0.912 | 0.839 |
| 6/7 attempt 1 | 2,190 | 2,189 | 66 / 4,294 | 44–74 | 1,245 | 1.272 | 1.337 |
| 6/7 attempt 3 | 2,190 | 2,189 | 58 / 3,303 | 44–74 | 1,239 | 1.000 | 1.010 |
| 7/7 attempt 1 | 1,766 | 1,763 | 133 / 3,906 | 142–196 | 1,110 | 0.743 | 0.761 |

The job links preserve the timestamped records behind these summaries. To read every test result's log time and duration from a linked job, replace the example job ID below. The accompanying `RMD-TEST-FILE-DIAGNOSTIC` records give the per-file intervals.

```sh
gh api repos/craigoley/remudero/actions/jobs/148478038257/logs |
  awk '
    BEGIN { OFS = "\t"; print "result_logged_utc", "duration_ms", "tap_result" }
    { ts = $1; sub(/^[^ ]+ /, "") }
    /^ *(not )?ok [0-9]+ - / { at = ts; result = $0; duration = ""; test = 0; next }
    at && /^ +duration_ms: [0-9.]+$/ { duration = $2 }
    at && /^ +type: .test.$/ { test = 1 }
    at && /^ +\.\.\.$/ {
      if (test && duration != "") print at, duration, result
      at = ""
    }
  '
```

## Verdicts

**SUPPORTED** requires a timeout with broad slowdown across the same run's passing shards. A repeated timeout without broader slowdown across those siblings is **FALSIFIED** on that test. The remaining outcome is **INCONCLUSIVE**. In attempt 1, shard 2 was slower on both wall time and matched tests. Shard 3 was within its passing-run wall range, with a 1.025 test ratio. Shards 1, 5 and 7 had paired ratios below 1. Shards 2 and 3 still had tests running when the shard 6 test file was dequeued, and all five passing test steps had ended by its logged timeout.

- **Shard 4/7 — FALSIFIED.** The clock-sweep test timed out again on a different hosted worker, with no broad slowdown in the five passing siblings. Other tests on shard 4 itself were slower than their passing-run counterparts in both attempts, even with the timed-out test excluded from the matched set. The recurrence rejects a shared slowdown across the run under the stated test, while the within-shard slowdown leaves local conditions and the clock-sweep test's own cost as possible contributors.
- **Shard 6/7 — INCONCLUSIVE.** Its original test timings were elevated across its own shard. The retry on a different hosted worker brought the matched-test median back to its baseline and the named test passed in 139.710 seconds. The mixed passing-sibling timings and the single timeout leave shared load unestablished.

The logs carry no CPU or load samples, so load cannot be ruled out. This was a read-only investigation. It dispatched no CI run, changed no timeout, and the fleet files no workflow edit for telemetry.

## Artifact retention and availability

The timed-out jobs were in the slow tier. They uploaded `test-duration-slow-<n>` with a one-day retention period. The four timed-out or retried jobs logged successful uploads on December 9 (artifact IDs `16309218783`, `16316181313`, `16312280510` and `16322705112`). Their retention elapsed by December 10. That reporter recorded file-level durations. The tests' individual durations here come from TAP. [Slow-tier upload definition](https://github.com/craigoley/remudero/blob/4fdbb3a882b89303c09bee43a69e7d602e98e677/.github/workflows/ci.yml#L1156-L1163)

The coverage lane's `coverage-duration-shard-<n>` is configured for seven days and a December 9 upload would have expired by December 16. For this run, all 16 original coverage jobs reported that `coverage/test-durations.json` was missing and uploaded no duration artifact. The retries carried forward those jobs. The December 19 artifact inventory still returned `ci-dependency-evidence-48352843044-1` as a positive control, with no slow-tier or coverage duration artifacts listed. The coverage duration artifacts for the affected run were never uploaded, so there was no actual coverage artifact expiry. [Coverage upload definition](https://github.com/craigoley/remudero/blob/4fdbb3a882b89303c09bee43a69e7d602e98e677/.github/workflows/ci.yml#L2441-L2447) · [Example coverage job](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148477981285) · [Run artifact inventory](https://api.github.com/repos/craigoley/remudero/actions/runs/48352843044/artifacts?per_page=100)
