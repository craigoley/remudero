# How much loop stall the daemon memory census causes, and how often it runs (W1-T14533)

This report measures the census's share of profiled stall time, its run frequency, and its estimated overlap with stalls.
Figures are labelled OBSERVED (computed from staged rows or read from code) or INFERRED (a reading of those,
with the reasoning). A question the staged rows cannot answer says NOT MEASURED.

## Evidence window and rows

- **Step:** `daemon.loop_stall_profile`, the only step staged for this original profile analysis. OBSERVED.
- **Window:** 2026-12-17T08:55:35.681Z (inclusive) to 2026-12-24T08:55:35.681Z (exclusive), 7 days. OBSERVED.
- **Rows:** 55,730. OBSERVED. 1 live source and 176 gzip archives read, 0 unread archives.
- **Oldest row:** 2026-12-17T08:55:38.913Z. **Newest row:** 2026-12-24T08:55:30.905Z. OBSERVED.
  The newest row sits 5 s inside the window end, so the window is covered to its edge.
- **Coverage:** rows fall in 169 distinct UTC hours; the 7-day window touches 169 (168 whole hours, split over
  two partial edge hours). OBSERVED. No hour of the window is empty.
- **Hosts and processes:** 14 `host` values, 110 `actor_pid` values, 119 `run_id` values. OBSERVED. A "host" here is
  a container id, so a redeployed daemon counts as a new host.
- **Duplicates:** 55,730 distinct rows. 417 rows share a `ts`+`host`+`actor_pid` with another row but differ in
  content, so none were dropped. OBSERVED.
- **What a row is:** one profiled stall. The profiler opens only when the loop has been still past
  `LOOP_STALL_PROFILE_ONSET_MS` (1,000 ms, `src/lib/loop-stall-profiler.ts`), and a row carries only the
  `LOOP_STALL_TOP_FRAMES` (5) top self-time frames. OBSERVED in code. `lag_ms` minimum in the window is 757 ms,
  p50 3,829 ms, p90 7,105 ms (nearest-rank). OBSERVED.
- **Consequence of the five-frame cap:** a census frame appears only when it ranks in a stall's top five by self
  time, so every census figure below is a LOWER BOUND on census self time in profiled stalls. INFERRED.
- **Totals over the window:** `lag_ms` 237,841,024 ms; `profiled_ms` 193,629,804 ms; `unprofiled_ms` 172,960,421 ms
  (the part of each stall the profiler did not sample). Summed top-frame `self_ms` is 57,120,808 ms. OBSERVED.
  `profiled_ms` and `unprofiled_ms` overlap `lag_ms` in a way the staged rows do not explain (their sum exceeds
  `lag_ms`), so this report uses `profiled_ms` as the share's denominator and also states the share of `lag_ms`.

## Census share of stall

**What counts as a census frame.** A `top_frames` entry whose `module` (or, when `module` is empty, its `url`) ends in
`src/lib/daemon-memory-census.ts`: the file that holds `startDaemonMemoryCensus`, `sampleDaemonMemoryCensus`,
`readHolder`, `walkBytes`, `readProcMemory`, `readCgroupMemoryEvents`, `ledgerMemoBookHolders` and `sourceMapFields`.
OBSERVED, by matching on the module name.

**Limit of that match.** The file also holds the major-GC observers (`observeMajorGc`, `createMajorGcLiveSet`,
`majorGcAfterSizes`). Their callbacks are `(anonymous)` frames in the same module. The rows' `line` is a line in
the esbuild bundle, so an `(anonymous)` frame cannot be told apart from the sampler's own closures. The `(anonymous)`
share below (8,767 of 22,298 ms) is therefore an UPPER BOUND on what the sampler caused, and the named-function
share (13,531 ms) is a LOWER BOUND. INFERRED.

| Measure | Value | Label |
|---|---|---|
| Rows whose top frames include a census frame | **449** of 55,730 (0.81%) | OBSERVED |
| Census self time, all such rows | 22,298 ms | OBSERVED |
| Census self time per such row, p50 | **41 ms** | OBSERVED |
| Census self time per such row, p90 | **108 ms** | OBSERVED |
| Census self time per such row, max | 321 ms (one `(anonymous)` frame) | OBSERVED |
| Per census frame (574 frames), p50 / p90 | 23 ms / 83 ms | OBSERVED |
| Share of total profiled stall (`profiled_ms`) | **0.012%** (22,298 / 193,629,804) | OBSERVED |
| Share of total `lag_ms` | 0.009% | OBSERVED |
| Share of summed top-frame self time | 0.039% | OBSERVED |
| Lag of the rows that hold a census frame | sum 1,729,266 ms; p50 3,836 ms; p90 6,893 ms | OBSERVED |
| Census self time as a share of its own row's `lag_ms`, p50 / p90 | 1.2% / 5.3% | OBSERVED |

Census self time by function, all rows: `walkBytes` 11,268 ms; `(anonymous)` 8,767 ms; `readHolder` 1,178 ms;
`readProcMemory` 420 ms; `sampleDaemonMemoryCensus` 407 ms; `readCgroupMemoryEvents` 149 ms;
`ledgerMemoBookHolders` 78 ms; `sourceMapFields` 31 ms. OBSERVED.

Last 24 hours of the window (2026-12-23T08:55:35.681Z onward): 10,947 rows, 61 with a census frame, p50 43 ms,
p90 113 ms, 3,684 ms of census self time against 14,088,208 ms profiled (0.026%). OBSERVED.

Rows with a census frame per UTC day (2026-12-17 to 2026-12-24, the first and last partial): 43, 69, 60, 47, 62, 74,
67, 27. Census self time per day: 1,776; 2,945; 3,186; 1,747; 2,963; 3,876; 4,444; 1,361 ms. OBSERVED. There is no
trend: the share did not grow across the week.

Where a census frame sits on the stack, counted per frame: 195 `walkBytes` frames have no recorded caller and 75
have `readHolder`; 162 `(anonymous)` frames are called by another `(anonymous)` frame in the same module. OBSERVED.
The census frames also appear in `top_inclusive` of 1,203 rows and in `top_callers` of 2,875 rows, which is the
census's frames sitting beneath other stall causes, not the census being the cause. INFERRED; the staged rows do
not carry the parent chain needed to say which.

**What the census frames say about cause.** Each census-bearing row has a median lag of 3,836 ms and the census
accounts for a median 41 ms of it. The census sampler yields every `DAEMON_MEMORY_TURN_BUDGET_MS` (10 ms)
between holders, so one census turn is meant to be short. The 321 ms maximum is a single frame. The largest
census self time in any one row is 321 ms, under a quarter of the 1,000 ms onset a stall needs to be profiled, and
8,767 of the 22,298 ms are anonymous frames that may be GC observers rather than the sampler. INFERRED: the census is a bystander on
stalls other code causes, and a stall's profile catches its frames only when they run during one.

**Compared with a different "memory" cost.** `host-memory-learning.ts`, `host-memory-shadow.ts`, `host-memory-ledger.ts`,
`host-memory-calibration.ts`, `host-memory-admission.ts` and `host-memory-priority.ts` are the HOST memory
governor's modules, not the census. Their frames are in 14,066 rows and hold 1,676,737 ms of self time (0.87% of
`profiled_ms`), about 75 times the census's 22,298 ms. OBSERVED. They are not counted as census above, and a change
to the census cadence would not touch them. `parseSamples` in `host-memory-learning.ts` alone is in 10,081 rows.

**How often the census runs.** The covered portion of the original window has 1,333 samples across 52 runs
(OBSERVED). See [Census run frequency](#census-run-frequency) for counts by run and UTC day.

The new measurements use two windows, with inclusive starts and exclusive ends. **Covered portion** means
2026-12-21T08:10:32.444Z to 2026-12-24T08:55:35.681Z, the intersection of the staged week and the original
census-share window. **Staged week** means 2026-12-21T08:10:32.444Z to 2026-12-28T08:10:32.444Z. The extract
contains only `daemon.memory` and `daemon.loop_stall_profile`, from one live source and 251 gzip archives
with zero unread archives. Its newest row is at 2026-12-28T08:08:05.920Z. In the covered portion, the newest
profile is at 2026-12-24T08:55:30.905Z and the newest census sample at 2026-12-24T08:53:17.451Z. OBSERVED.

## Census share, re-derived

Select profiles by their recorded `ts`. Sum `lag_ms` and `profiled_ms` across all selected rows. Sum
`self_ms` for each `top_frames` entry whose `module`, or `url` if `module` is empty, ends in
`src/lib/daemon-memory-census.ts`. Distinct rows that share a timestamp are counted separately. All figures
below are OBSERVED in the extract. The five-frame cap described above limits the self time this method can see.

| Window | Profiles | Total `lag_ms` | Total `profiled_ms` | Profiles with a daemon census frame | Census `self_ms` | Share of `profiled_ms` | Share of `lag_ms` |
|---|---:|---:|---:|---:|---:|---:|---:|
| Covered portion | 28,354 | 91,176,113 | 68,349,409 | 204 (0.72%) | 11,549 | **0.017%** | 0.013% |
| Staged week | 68,451 | 169,184,415 | 113,433,912 | 327 (0.48%) | 16,560 | **0.015%** | 0.010% |

For the original December 17–24 window, the historical daily counts above sum to **449** and the historical
totals give `22,298 / 193,629,804` = **0.011516%**, which rounds to **0.012%**. That arithmetic holds
(INFERRED from the earlier aggregates). Independent re-derivation for the original window is **NOT MEASURED**
because the staged profiles begin on December 21. The 204 rows and 0.017% above apply to its covered portion.

## Census run frequency

Count one successful sample per `daemon.memory` row, grouped by `run_id` and the UTC date of its `ts`.
In the covered portion there are **1,333 samples across 52 runs**, with a median of 23 samples per run
and a median gap of 182.7 seconds between consecutive samples within a run. In the staged week there are
**3,169 samples across 101 runs**, with a median of 33 per run and a median gap of 181.6 seconds. OBSERVED.
The extract selected successful sample rows. Total attempts, including failed samples, are **NOT MEASURED**.

The production call to `startDaemonMemoryCensus` uses the default 180,000 ms interval and re-arms its timer
after writing a sample (OBSERVED in code). That implies a ceiling of **480 samples per process per 24 hours**
(INFERRED from cadence). The largest observed run/day count was **68** in the covered portion and **70** in
the staged week. A run can occupy only part of a day, so these are counts per UTC date with a sample.

Daily counts are OBSERVED. December 21 is partial in both windows, as are December 24 in the covered portion
and December 28 in the staged week.

| UTC date | Covered portion samples | Covered runs with samples | Covered max per run | Staged week samples | Staged runs with samples | Staged max per run |
|---|---:|---:|---:|---:|---:|---:|
| 2026-12-21 | 277 | 17 | 42 | 277 | 17 | 42 |
| 2026-12-22 | 438 | 16 | 61 | 438 | 16 | 61 |
| 2026-12-23 | 448 | 16 | 68 | 448 | 16 | 68 |
| 2026-12-24 | 170 | 6 | 43 | 456 | 15 | 66 |
| 2026-12-25 | — | — | — | 457 | 14 | 53 |
| 2026-12-26 | — | — | — | 463 | 14 | 62 |
| 2026-12-27 | — | — | — | 472 | 10 | 70 |
| 2026-12-28 | — | — | — | 158 | 6 | 51 |

The median (p50) and p90 use nearest rank over individual samples. All five fields are present on all
samples in both windows (OBSERVED). `wall_ms` includes time spent yielded between turns. `late_ms` is how
late the timer ran relative to its due time.

| Metric | Covered p50 | Covered p90 | Staged week p50 | Staged week p90 |
|---|---:|---:|---:|---:|
| `sample_us` | 677,680 | 1,301,290 | 533,083 | 952,778 |
| `max_slice_us` | 563,235 | 1,127,490 | 436,023 | 801,503 |
| `turns` | 52 | 57 | 53 | 62 |
| `wall_ms` | 1,741 | 18,179 | 1,109 | 10,875 |
| `late_ms` | 167 | 4,496 | 93 | 2,599 |

<details>
<summary>Observed sample counts by daemon run ID</summary>

A dash means the run has no samples in the covered portion of this extract.

| `run_id` | Covered portion | Staged week |
|---|---:|---:|
| `DAEMON-1797838140253` | 39 | 39 |
| `DAEMON-1797847818907` | 9 | 9 |
| `DAEMON-1797849575364` | 42 | 42 |
| `DAEMON-1797858343567` | 6 | 6 |
| `DAEMON-1797859649891` | 24 | 24 |
| `DAEMON-1797864873042` | 13 | 13 |
| `DAEMON-1797867538067` | 17 | 17 |
| `DAEMON-1797870707848` | 13 | 13 |
| `DAEMON-1797873461500` | 14 | 14 |
| `DAEMON-1797876427564` | 13 | 13 |
| `DAEMON-1797879175536` | 10 | 10 |
| `DAEMON-1797881387802-7` | 6 | 6 |
| `DAEMON-1797882674860` | 18 | 18 |
| `DAEMON-1797886279699` | 21 | 21 |
| `DAEMON-1797890324725` | 20 | 20 |
| `DAEMON-1797894592433` | 5 | 5 |
| `DAEMON-1797895546868` | 26 | 26 |
| `DAEMON-1797901332323-7` | 38 | 38 |
| `DAEMON-1797908800927-7` | 37 | 37 |
| `DAEMON-1797916026954` | 8 | 8 |
| `DAEMON-1797917561360` | 61 | 61 |
| `DAEMON-1797930004694-6` | 28 | 28 |
| `DAEMON-1797935157237` | 10 | 10 |
| `DAEMON-1797937287013-6` | 41 | 41 |
| `DAEMON-1797945073358` | 15 | 15 |
| `DAEMON-1797947914811` | 28 | 28 |
| `DAEMON-1797953632530` | 24 | 24 |
| `DAEMON-1797958629187` | 3 | 3 |
| `DAEMON-1797959713263-7` | 35 | 35 |
| `DAEMON-1797966754623-7` | 40 | 40 |
| `DAEMON-1797974345413-7` | 44 | 44 |
| `DAEMON-1797982270810` | 14 | 14 |
| `DAEMON-1797985397743-7` | 33 | 33 |
| `DAEMON-1797991726271-7` | 12 | 12 |
| `DAEMON-1797994176965-7` | 31 | 31 |
| `DAEMON-1797999812042` | 61 | 61 |
| `DAEMON-1798011281246` | 11 | 11 |
| `DAEMON-1798013679075-8` | 40 | 40 |
| `DAEMON-1798021275475-7` | 36 | 36 |
| `DAEMON-1798028048943-7` | 37 | 37 |
| `DAEMON-1798034995127` | 3 | 3 |
| `DAEMON-1798035452171` | 42 | 42 |
| `DAEMON-1798044698653-7` | 4 | 4 |
| `DAEMON-1798045761051-7` | 21 | 21 |
| `DAEMON-1798049694760-7` | 68 | 68 |
| `DAEMON-1798062401285-7` | 33 | 33 |
| `DAEMON-1798068595721-7` | 46 | 46 |
| `DAEMON-1798077241223` | 22 | 22 |
| `DAEMON-1798081497342` | 43 | 43 |
| `DAEMON-1798088983821` | 43 | 43 |
| `DAEMON-1798097696481` | 3 | 3 |
| `DAEMON-1798098337420` | 22 | 22 |
| `DAEMON-1798102415671` | — | 33 |
| `DAEMON-1798108726572-7` | — | 27 |
| `DAEMON-1798113885016-7` | — | 41 |
| `DAEMON-1798121776399-7` | — | 66 |
| `DAEMON-1798134231639-7` | — | 39 |
| `DAEMON-1798141492868-7` | — | 41 |
| `DAEMON-1798148972907` | — | 16 |
| `DAEMON-1798151918643` | — | 9 |
| `DAEMON-1798154091134` | — | 50 |
| `DAEMON-1798163066588` | — | 21 |
| `DAEMON-1798166731054` | — | 35 |
| `DAEMON-1798173805712-7` | — | 53 |
| `DAEMON-1798184189423` | — | 37 |
| `DAEMON-1798191079342-7` | — | 44 |
| `DAEMON-1798198661376` | — | 26 |
| `DAEMON-1798204240320` | — | 23 |
| `DAEMON-1798208726726-7` | — | 33 |
| `DAEMON-1798215035165-7` | — | 34 |
| `DAEMON-1798221403143-7` | — | 23 |
| `DAEMON-1798225187789` | — | 30 |
| `DAEMON-1798231444253-7` | — | 47 |
| `DAEMON-1798240310583-7` | — | 26 |
| `DAEMON-1798244706955` | — | 62 |
| `DAEMON-1798256611332-7` | — | 19 |
| `DAEMON-1798260241568` | — | 27 |
| `DAEMON-1798264892663` | — | 45 |
| `DAEMON-1798273423586` | — | 32 |
| `DAEMON-1798279730562-7` | — | 6 |
| `DAEMON-1798280597519` | — | 45 |
| `DAEMON-1798289203602` | — | 46 |
| `DAEMON-1798297485819` | — | 44 |
| `DAEMON-1798306101160-7` | — | 46 |
| `DAEMON-1798314717857-7` | — | 33 |
| `DAEMON-1798320721603` | — | 45 |
| `DAEMON-1798329118143-7` | — | 72 |
| `DAEMON-1798342297717-7` | — | 58 |
| `DAEMON-1798352994387-7` | — | 45 |
| `DAEMON-1798361288678-7` | — | 37 |
| `DAEMON-1798368085027-7` | — | 51 |
| `DAEMON-1798377305007` | — | 41 |
| `DAEMON-1798384785266-7` | — | 49 |
| `DAEMON-1798393822331-7` | — | 22 |
| `DAEMON-1798397800144` | — | 55 |
| `DAEMON-1798407978770-7` | — | 49 |
| `DAEMON-1798416951926` | — | 50 |
| `DAEMON-1798426060821` | — | 37 |
| `DAEMON-1798432876546` | — | 14 |
| `DAEMON-1798435569784` | — | 51 |
| `DAEMON-1798444204070` | — | 1 |

</details>

Frequency for the full original December 17–24 window is **NOT MEASURED**, since the census extract starts
on December 21.

## Census samples inside a stall

**Timestamp conventions (OBSERVED in code).** In `src/lib/daemon-memory-census.ts`,
`sampleDaemonMemoryCensus` measures `wall_ms` with a monotonic clock before packing the row.
`startDaemonMemoryCensus` logs the row after packing. In `src/lib/loop-stall-profiler.ts`, the profiler
passes `recoveredAtMs` as the third argument to its sink. The daemon's sink in `src/lib/daemon.ts` uses that
argument for in-memory intervals and calls `emitLog(step, fields)` for the ledger. The CLI logger calls
`appendLedger`, whose `appendLedgerWhole` in `src/lib/ledger.ts` stamps both rows with the clock at append.
The staged profile rows carry no recovery timestamp (OBSERVED). The census stamp follows measurement of
`wall_ms` and the profile stamp follows recovery, with delays the rows do not quantify.

**Recovery-aligned overlap is NOT MEASURED.** The following estimates (INFERRED) use the closed intervals
`[census.ts - wall_ms, census.ts]` and `[profile.ts - lag_ms, profile.ts]`, anchored to the ledger stamps.
Both rows must be in the stated window and share `host`, `actor_pid` and `run_id`. Count each census row and
each profile row once if it has any match. Sum `profiled_ms` over those distinct matched profiles and divide
by the window's total `profiled_ms`.

| Window | Census samples overlapping an estimated stall | Profile rows overlapping an estimated sample | Share of profiled time in those matched rows |
|---|---:|---:|---:|
| Covered portion | **756 / 1,333 (56.71%)** | **1,731 / 28,354 (6.10%)** | 10,284,158 / 68,349,409 ms (15.05%) |
| Staged week | **1,452 / 3,169 (45.82%)** | **2,998 / 68,451 (4.38%)** | 13,910,675 / 113,433,912 ms (12.26%) |

Using only the census write timestamp, as in the earlier analysis below, gives 56 of 1,333 samples (4.20%)
and 56 of 28,354 profiles (0.20%) in the covered portion, or 105 of 3,169 samples (3.31%) and
105 of 68,451 profiles (0.15%) in the staged week (INFERRED). A sample's wall duration includes
time waiting to resume. The matched rows' profiled time is the sum for those entire profiles.
Concurrent profiled time, stall time attributable to the overlapping samples, and overlap for the full
original December 17–24 window are **NOT MEASURED**.

## Module match for census modules

Apply the same suffix match to each file found by `src/lib/*census*.ts`. Each cell gives profile rows
with at least one match / matching `top_frames` entries. The union counts each row once even if several
modules match. OBSERVED. The covered portion has 28,347 profiles with nonempty `top_frames`, and the
staged week has 68,439. Of the union's matching frames, 8 in the covered portion and 11 in the staged
week used the `url` fallback.

| File in `src/lib` | Covered portion rows / frames | Staged week rows / frames |
|---|---:|---:|
| `census-fix.ts` | 0 / 0 | 0 / 0 |
| `census-remedy-swaps.ts` | 0 / 0 | 0 / 0 |
| `container-cpu-census.ts` | 0 / 0 | 28 / 28 |
| `daemon-memory-census.ts` | **204 / 263** | **327 / 420** |
| `fix-census-retry.ts` | 0 / 0 | 0 / 0 |
| `followup-dedup-census.ts` | 0 / 0 | 0 / 0 |
| `procedure-census.ts` | 0 / 0 | 0 / 0 |
| `process-cwd-census.ts` | 1 / 1 | 3 / 3 |
| **Any of these modules** | **205 / 264** | **358 / 451** |

The historical profile summary covers the daemon census module alone. The all-module match for the
full original December 17–24 window is **NOT MEASURED**.

## Census runs inside stalls

**Measured window.** The staged extract spans 2026-12-21T01:53:34.313Z (inclusive) to 2026-12-28T01:53:34.313Z
(exclusive) for all three steps. It contains 3,142 `daemon.memory` rows across 102 sampled daemon processes,
0 `daemon.memory_sample_failed` rows and 68,105 `daemon.loop_stall_profile` rows. OBSERVED. The extract read
one live file and 238 gzip archives, with three archives unread. The last census row was at
2026-12-28T01:53:05.605Z and the last profile row at 2026-12-28T01:49:15.469Z. Counts describe the staged rows.

**Where a profile row falls in time.** In `src/lib/loop-stall-profiler.ts`, the next heartbeat closes the stall.
Normally `lag_ms` is the elapsed time between heartbeats minus the expected heartbeat period. If the closing
heartbeat record is unavailable, the profiler uses the watchdog's observed silence and recovery time. The daemon
uses the recovery time for its in-memory stall intervals in `src/lib/daemon.ts`. Its ledger sink stamps `ts`
when it records the finished profile, so the row marks the recovery end with an unknown reporting delay.
The census row's `ts` likewise marks when its sample was logged, after collection. OBSERVED in code.

**Join.** For each profile, use the closed interval `[ts - lag_ms, ts]` as an estimate of the stall. Match census
rows whose `ts` lies in that interval and whose `host` and `actor_pid` match. Count a census row once in
the fraction if any profile matches, and count matching census rows separately for each profile. This measures
overlap of recorded timestamps. A census write during the profile's reporting delay can match, and collection
that overlaps the stall but is logged outside the estimated interval can be missed.

There were **105 census samples inside a stall** by this join, **105 / 3,142 (3.34%)**. Of the 68,105 profiles,
68,000 held no census sample, 105 held one, and 0 held more than one. OBSERVED for the estimated intervals.

**Overlap with the original profile window.** Restricting both steps to 2026-12-21T01:53:34.313Z (inclusive)
through 2026-12-24T08:55:35.681Z (exclusive) gives 58 matches among 1,444 census rows (4.02%). Of 30,333
profiles in that overlap, 30,275 held no census sample, 58 held one, and 0 held more than one. OBSERVED.
The original window starts on 2026-12-17T08:55:35.681Z, before the staged census extract begins.
Its full-window census count and stall fraction are NOT MEASURED.

**Per process, full staged window.** OBSERVED. Counts use the two census steps grouped by `run_id`.
Triples are nearest-rank p50, p90 and maximum for each metric in its recorded units (microseconds for
`sample_us` and `max_slice_us`, milliseconds for `late_ms`). An omitted value is excluded from that
metric's distribution. All 3,142 census rows carry all three fields.

| run_id | Census samples | Failed samples | sample_us p50/p90/max | max_slice_us p50/p90/max | late_ms p50/p90/max |
|---|---:|---:|---:|---:|---:|
| `DAEMON-1797815991343` | 21 | 0 | 1004868/3343476/11075733 | 911194/3196966/10922746 | 2510/11924/303633 |
| `DAEMON-1797822537485-7` | 37 | 0 | 758656/6587802/9163248 | 637563/6170426/7800525 | 1315/7081/14393 |
| `DAEMON-1797829835897` | 9 | 0 | 546534/8915734/8915734 | 476707/8778979/8778979 | 157/14152/14152 |
| `DAEMON-1797831425017` | 12 | 0 | 764754/4078645/5749279 | 638653/3979775/5585637 | 1881/4521/5693 |
| `DAEMON-1797833958158` | 20 | 0 | 642002/1408877/6100327 | 501496/1235471/4612859 | 142/13318/31687 |
| `DAEMON-1797838140253` | 51 | 0 | 655291/1523841/7287505 | 553414/1123448/6290296 | 225/4032/7173 |
| `DAEMON-1797847818907` | 9 | 0 | 433166/653254/653254 | 355584/597250/597250 | 62/4859/4859 |
| `DAEMON-1797849575364` | 42 | 0 | 803232/3401368/4864068 | 691433/3057257/4758970 | 765/5892/25308 |
| `DAEMON-1797858343567` | 6 | 0 | 639230/3362936/3362936 | 452550/3036848/3036848 | 1374/29759/29759 |
| `DAEMON-1797859649891` | 24 | 0 | 768841/4912333/6019439 | 657376/4810285/5856975 | 129/3612/251375 |
| `DAEMON-1797864873042` | 13 | 0 | 689359/1069763/2719045 | 559330/962548/2641177 | 522/1631/3135 |
| `DAEMON-1797867538067` | 17 | 0 | 676025/1491555/4052817 | 557656/1332817/3917553 | 69/7855/19864 |
| `DAEMON-1797870707848` | 13 | 0 | 831617/4426685/5597701 | 590511/4319521/5477926 | 1196/7628/8354 |
| `DAEMON-1797873461500` | 14 | 0 | 637420/4297697/6918786 | 537260/4061312/6645550 | 1309/10908/22088 |
| `DAEMON-1797876427564` | 13 | 0 | 684716/2892200/7796285 | 593660/2409524/7559774 | 444/4665/8616 |
| `DAEMON-1797879175536` | 10 | 0 | 512071/844366/942711 | 422356/730911/759878 | 400/3086/4410 |
| `DAEMON-1797881387802-7` | 6 | 0 | 424824/1700772/1700772 | 353169/1627335/1627335 | 506/23915/23915 |
| `DAEMON-1797882674860` | 18 | 0 | 735447/4944657/5378659 | 633342/4840915/5265924 | 270/9686/27236 |
| `DAEMON-1797886279699` | 21 | 0 | 735885/1090370/2084464 | 575398/989216/1125631 | 3161/6448/11207 |
| `DAEMON-1797890324725` | 20 | 0 | 836921/1898647/6168893 | 731240/1627072/6050148 | 2206/8891/14889 |
| `DAEMON-1797894592433` | 5 | 0 | 795082/1400245/1400245 | 619787/1237947/1237947 | 591/2027/2027 |
| `DAEMON-1797895546868` | 26 | 0 | 718709/956426/1416349 | 596045/803568/1204871 | 1090/6261/14245 |
| `DAEMON-1797901332323-7` | 38 | 0 | 652983/1545873/5315226 | 612763/1324680/5196314 | 375/8780/19880 |
| `DAEMON-1797908800927-7` | 37 | 0 | 1004693/5089205/10117688 | 822278/4897090/9903510 | 2098/12394/54191 |
| `DAEMON-1797916026954` | 8 | 0 | 446529/1157752/1157752 | 405589/958119/958119 | 4/2220/2220 |
| `DAEMON-1797917561360` | 61 | 0 | 828843/4706137/11768179 | 682888/4676225/11711015 | 1904/7976/35674 |
| `DAEMON-1797930004694-6` | 28 | 0 | 701948/1563168/1938991 | 623042/1421766/1754141 | 96/1851/14912 |
| `DAEMON-1797935157237` | 10 | 0 | 537547/821552/832113 | 436023/612780/615388 | 224/1076/3406 |
| `DAEMON-1797937287013-6` | 41 | 0 | 896858/1407207/3941603 | 777074/1300726/3613050 | 173/2460/42356 |
| `DAEMON-1797945073358` | 15 | 0 | 1077044/1975945/2442161 | 945873/1504730/1552136 | 568/12265/65592 |
| `DAEMON-1797947914811` | 28 | 0 | 846172/1896633/2794416 | 714447/1599033/2663770 | 257/5422/25477 |
| `DAEMON-1797953632530` | 24 | 0 | 782282/1638180/2602611 | 599237/1379519/2227273 | 31/566/483574 |
| `DAEMON-1797958629187` | 3 | 0 | 345899/712697/712697 | 267914/589808/589808 | 336/2852/2852 |
| `DAEMON-1797959713263-7` | 35 | 0 | 741381/1762638/5107353 | 614419/1658276/4431897 | 228/26506/103055 |
| `DAEMON-1797966754623-7` | 40 | 0 | 716578/1100562/1484693 | 581975/874622/1371329 | 38/2318/5033 |
| `DAEMON-1797974345413-7` | 44 | 0 | 688247/1185869/1810702 | 583941/1020432/1649034 | 189/2106/5723 |
| `DAEMON-1797982270810` | 14 | 0 | 532138/801969/948790 | 435844/639088/808676 | 12/1991/2664 |
| `DAEMON-1797985397743-7` | 33 | 0 | 659694/899463/1264091 | 514764/784385/1068788 | 30/518/4050 |
| `DAEMON-1797991726271-7` | 12 | 0 | 393677/736062/800592 | 311486/622120/710431 | 4/11190/16141 |
| `DAEMON-1797994176965-7` | 31 | 0 | 690054/1249979/1669054 | 579170/1103738/1344650 | 104/790/24035 |
| `DAEMON-1797999812042` | 61 | 0 | 883120/1573300/2487408 | 729504/1453229/2234852 | 151/1884/11964 |
| `DAEMON-1798011281246` | 11 | 0 | 495120/815671/849098 | 396185/637614/678810 | 11/1230/2703 |
| `DAEMON-1798013679075-8` | 40 | 0 | 610871/903728/1198968 | 474288/756264/1110315 | 73/1527/13757 |
| `DAEMON-1798021275475-7` | 36 | 0 | 615433/1123451/1825652 | 505733/950337/1258409 | 71/1142/1654 |
| `DAEMON-1798028048943-7` | 37 | 0 | 723066/1090849/1459438 | 598602/991790/1378921 | 231/5172/9820 |
| `DAEMON-1798034995127` | 3 | 0 | 426971/474706/474706 | 279214/389391/389391 | 18/1401/1401 |
| `DAEMON-1798035452171` | 42 | 0 | 561798/942380/1272597 | 495511/873171/1071001 | 50/2620/307915 |
| `DAEMON-1798044698653-7` | 4 | 0 | 118109/403532/403532 | 102330/283983/283983 | 1/2/2 |
| `DAEMON-1798045761051-7` | 21 | 0 | 580531/922288/1063765 | 485240/818601/942539 | 49/2420/18614 |
| `DAEMON-1798049694760-7` | 68 | 0 | 630145/954362/1946283 | 501160/829889/1595390 | 50/1453/40440 |
| `DAEMON-1798062401285-7` | 33 | 0 | 648172/847440/1042808 | 544609/741925/912471 | 172/2361/14764 |
| `DAEMON-1798068595721-7` | 46 | 0 | 535899/729976/933657 | 448156/641956/847448 | 91/1925/3637 |
| `DAEMON-1798077241223` | 22 | 0 | 579218/1093513/1699625 | 463585/940658/1569930 | 19/1639/85159 |
| `DAEMON-1798081497342` | 43 | 0 | 657928/924706/1057455 | 532408/799082/940269 | 321/3642/19760 |
| `DAEMON-1798088983821` | 43 | 0 | 575018/857159/1042808 | 475445/764136/920722 | 89/935/6391 |
| `DAEMON-1798097696481` | 3 | 0 | 433574/450578/450578 | 279329/292646/292646 | 69/13895/13895 |
| `DAEMON-1798098337420` | 22 | 0 | 507378/663422/698093 | 432563/542151/604521 | 16/769/5658 |
| `DAEMON-1798102415671` | 33 | 0 | 593720/774275/1140646 | 505352/669722/1039653 | 50/864/26716 |
| `DAEMON-1798108726572-7` | 27 | 0 | 569922/687801/821787 | 471074/592529/756748 | 243/1171/4643 |
| `DAEMON-1798113885016-7` | 41 | 0 | 525120/723042/823548 | 452064/627906/751021 | 101/3803/26884 |
| `DAEMON-1798121776399-7` | 66 | 0 | 568210/761603/1222898 | 466919/613370/1098613 | 35/1113/266878 |
| `DAEMON-1798134231639-7` | 39 | 0 | 536943/710390/1010993 | 471355/588396/805492 | 56/1009/2124 |
| `DAEMON-1798141492868-7` | 41 | 0 | 621189/995493/1557232 | 538898/832529/1364177 | 101/2818/205815 |
| `DAEMON-1798148972907` | 16 | 0 | 526332/737271/1773184 | 432193/623961/1695243 | 52/983/3116 |
| `DAEMON-1798151918643` | 9 | 0 | 361417/556627/556627 | 290492/389134/389134 | 3/276/276 |
| `DAEMON-1798154091134` | 50 | 0 | 584523/819317/1247099 | 503905/705703/1041015 | 94/648/1829 |
| `DAEMON-1798163066588` | 21 | 0 | 516515/695295/762247 | 451219/612049/698747 | 41/1545/2255 |
| `DAEMON-1798166731054` | 35 | 0 | 546518/773070/1416971 | 448652/632868/1312163 | 141/1603/3942 |
| `DAEMON-1798173805712-7` | 53 | 0 | 530884/679540/976681 | 459183/576190/803714 | 251/3770/450354 |
| `DAEMON-1798184189423` | 37 | 0 | 529449/626276/690611 | 439904/552336/569267 | 103/1289/7083 |
| `DAEMON-1798191079342-7` | 44 | 0 | 520102/746602/1201392 | 422009/682862/1074153 | 238/2857/102184 |
| `DAEMON-1798198661376` | 26 | 0 | 568091/753724/1149704 | 487102/672907/911271 | 42/1146/2970 |
| `DAEMON-1798204240320` | 23 | 0 | 540128/893367/1648490 | 446219/812882/1536525 | 593/6734/29239 |
| `DAEMON-1798208726726-7` | 33 | 0 | 613180/820123/1098042 | 546629/697529/1008629 | 193/4202/9599 |
| `DAEMON-1798215035165-7` | 34 | 0 | 521194/704231/875165 | 430334/615982/789122 | 112/1011/2083 |
| `DAEMON-1798221403143-7` | 23 | 0 | 383060/713938/792602 | 306182/580946/631407 | 69/1031/8319 |
| `DAEMON-1798225187789` | 30 | 0 | 439246/675900/741691 | 329386/526916/639690 | 53/1151/10119 |
| `DAEMON-1798231444253-7` | 47 | 0 | 467148/701975/923154 | 360656/584249/815004 | 170/1589/2281 |
| `DAEMON-1798240310583-7` | 26 | 0 | 368679/633578/941030 | 277266/556614/801164 | 78/4115/26453 |
| `DAEMON-1798244706955` | 62 | 0 | 400216/638301/1032229 | 314351/522253/951806 | 50/996/11682 |
| `DAEMON-1798256611332-7` | 19 | 0 | 401183/585762/621780 | 320114/503009/507086 | 304/20759/34334 |
| `DAEMON-1798260241568` | 27 | 0 | 459603/663965/925379 | 341708/515889/771743 | 86/766/1518 |
| `DAEMON-1798264892663` | 45 | 0 | 418967/525226/616319 | 310092/362663/458039 | 80/873/2649 |
| `DAEMON-1798273423586` | 32 | 0 | 377604/519763/833580 | 280399/396340/517320 | 49/658/1128 |
| `DAEMON-1798279730562-7` | 6 | 0 | 248828/446079/446079 | 169981/329543/329543 | 117/1493/1493 |
| `DAEMON-1798280597519` | 45 | 0 | 433224/654039/737105 | 322768/491136/625901 | 189/2479/4525 |
| `DAEMON-1798289203602` | 46 | 0 | 405747/627207/785394 | 325932/498200/704590 | 73/869/3512 |
| `DAEMON-1798297485819` | 44 | 0 | 460987/620098/907857 | 351527/444743/636982 | 111/2285/9087 |
| `DAEMON-1798306101160-7` | 46 | 0 | 426329/518668/805737 | 332687/419515/681245 | 297/3171/29938 |
| `DAEMON-1798314717857-7` | 33 | 0 | 414277/543847/626807 | 328870/471657/482639 | 132/812/2892 |
| `DAEMON-1798320721603` | 45 | 0 | 490919/616383/921504 | 357078/507616/800915 | 49/998/2660 |
| `DAEMON-1798329118143-7` | 72 | 0 | 378118/522712/1173653 | 290555/432477/1065078 | 5/663/3015 |
| `DAEMON-1798342297717-7` | 58 | 0 | 407977/598449/1111781 | 323356/464289/981347 | 35/1698/9045 |
| `DAEMON-1798352994387-7` | 45 | 0 | 446359/623202/733485 | 330734/464541/604761 | 4/843/2237 |
| `DAEMON-1798361288678-7` | 37 | 0 | 391526/538509/618869 | 299450/408579/493290 | 5/769/3326 |
| `DAEMON-1798368085027-7` | 51 | 0 | 389880/481392/767463 | 316083/399373/673465 | 27/627/2724 |
| `DAEMON-1798377305007` | 41 | 0 | 415966/532107/893795 | 317342/428209/713549 | 4/574/3702 |
| `DAEMON-1798384785266-7` | 49 | 0 | 393710/490327/795291 | 305105/411077/521642 | 24/884/8290 |
| `DAEMON-1798393822331-7` | 22 | 0 | 340291/495665/627463 | 260598/380014/479549 | 21/1124/26676 |
| `DAEMON-1798397800144` | 55 | 0 | 413723/554744/819837 | 314766/416448/545861 | 8/586/4888 |
| `DAEMON-1798407978770-7` | 44 | 0 | 416016/598251/720514 | 331326/445362/591986 | 42/802/1914 |
| `DAEMON-1798416951926` | 20 | 0 | 410841/479486/545644 | 330377/391945/433040 | 5/195/1706 |

## Cadence and governor reads

**Cadence on main.** `DAEMON_MEMORY_SAMPLE_MS = 180_000` in `src/lib/daemon-memory-census.ts` (3 minutes), the
default of `intervalMs` in `startDaemonMemoryCensus`. OBSERVED in code at `25a07f91f5`. The one production caller,
`src/cli/commands/daemon.ts` (the `startMemoryCensus` call around line 3003), passes no `intervalMs`, so the default
applies. OBSERVED. The timer is a `setTimeout` re-armed only after a sample is written, unref'd, so two samples
never overlap. Each sample is split into turns that yield after `DAEMON_MEMORY_TURN_BUDGET_MS = 10`. Each walked
holder is capped at `DAEMON_MEMORY_WALK_NODE_MAX = 2,000,000` nodes. OBSERVED in code. The comment on the constant
records it as an operator decision copied from serve's `SERVE_MEMORY_SAMPLE_MS`.

**What the memory governor reads from each census sample: nothing.** OBSERVED in code.
- `createDaemonMemoryGovernor` (`src/lib/daemon-memory-policy.ts`) is stepped from the daemon loop
  (`src/lib/daemon.ts`, `memoryGovernor.step()`). Each step calls `readDaemonMemory()`, which reads
  `process.memoryUsage.rss()`, `VmSwap` from `/proc/self/status` and the cgroup `memory.high`/`memory.max`. It reads
  no `daemon.memory` row and no census holder.
- The host admission gate (`memoryGovernorGateFor`) reads host MemAvailable and container pressure, not the census.
- The data flows the other way: the census READS `daemonLiveSet` (the slack reclaimer's last live-set measurement and
  the major-GC live set) to compute `unattributed_live_bytes`. The census's output feeds no governor input.

**What does read `daemon.memory` rows.**
1. `src/lib/escalation-catalogue.ts` takes the LAST `daemon.memory` row of an ended daemon process as `lastMemory`
   (heap used, heap limit, RSS) for its death diagnosis and the `last daemon.memory sample <ts>` line in an
   escalation. A slower cadence makes that last sample older by up to the cadence.
2. `scripts/daemon-heap-census.mts` reads the whole `daemon.memory` history into `rankHeapCensus` /
   `compareDaemonMemoryGenerations`, which compare each holder's bytes p50 across boot generations
   (`boot_head_sha`). It needs a sample count per generation, not a rate.
3. `src/lib/ledger.ts` lists `daemon.memory` among the steps it recognises. It does not decide on them.
Nothing else under `src/`, `scripts/`, `packages/` or `deploy/` names the step. OBSERVED, by a `daemon\.memory`
search outside the census file.

## Recommendation

**No change.** Keep `DAEMON_MEMORY_SAMPLE_MS` at 180,000 ms.

Evidence for it (labels as above):
- The census's share of profiled stall is 0.012% (0.026% in the last 24 h), and 0.81% of stall rows carry a census
  frame at all. A slower cadence would remove at most the named-function share of a figure that small. OBSERVED.
- A census frame, when it appears, costs a median 41 ms and a p90 108 ms in a stall whose median is 3,836 ms. The
  stalls are caused by other code, and the biggest measured memory-named cost is the host memory governor's
  `host-memory-*` modules, which a census cadence change would not touch. OBSERVED.
- The saving is not measurable: with the share at 0.012%, even stretching 180 s to a slower value such as 600 s
  would change loop stall by no more than about 0.01 percentage point of profiled stall. INFERRED.

Evidence the governor would lose from a slower cadence: **none**, since the governor reads no census sample. What a
slower cadence WOULD cost is on the two readers above: the escalation catalogue's last sample before a death would
be up to that much older (at 600 s, up to 10 minutes of heap growth unseen, against 3 minutes now), and the
per-generation holder series that the heap census compares would have a third of the samples per boot. INFERRED.

The largest census self time in one row of the original profile extract was 321 ms. The later census extract
records slices over 1,000 ms, with a maximum of 11,711,015 µs. The timestamp join above measures when census rows
were written. Attributing a stall to the census would require a profile that ties the stalled turn to the sampler.

## Follow-ups

- research: the `(anonymous)` frames in `daemon-memory-census.ts` cannot be told apart between the sampler and the
  major-GC observers, because rows carry bundle line numbers; naming those callbacks would split the 8,767 ms.
