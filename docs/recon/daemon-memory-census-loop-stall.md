# How much loop stall the daemon memory census causes, and how often it runs (W1-T14533)

STATUS: recon only. This change adds this file and nothing else; no code, cadence or policy changes.
Every figure is labelled OBSERVED (computed from the staged rows or read from code at `25a07f91f5`) or INFERRED
(a reading of those, with the reasoning). A question the staged rows cannot answer says NOT MEASURED.

## Evidence window and rows

- **Step:** `daemon.loop_stall_profile`, the only step staged. OBSERVED.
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

**How often the census runs.** NOT MEASURED. `daemon.memory` rows are not in the staged evidence (only
`daemon.loop_stall_profile` was selected), so the number of census runs in the window, and so the fraction that fell
inside a stall, cannot be computed. What would measure it: the same extraction for step `daemon.memory`, per
`run_id`, giving samples per process and each row's own `sample_us`, `max_slice_us`, `turns`, `wall_ms` and
`late_ms`. Those fields already record the census's own on-loop time per sample. From the cadence below, a live
daemon process writes at most 480 samples a day (86,400 s / 180 s), fewer by each sample's own duration. INFERRED.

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

What would change this recommendation: a `daemon.memory` extraction (see NOT MEASURED above) showing `sample_us` or
`max_slice_us` per row large enough that one sample alone holds the loop past the profiler's 1,000 ms onset, or a
profile where the census is the top frame of a stall of its own. Neither is in these rows: the largest census self
time in one row is 321 ms.

## Follow-ups

- research: extract `daemon.memory` rows for the same window and report `sample_us`, `max_slice_us`, `late_ms` and
  samples per process, because the staged rows cannot say how many census runs fell inside a stall.
- research: the `(anonymous)` frames in `daemon-memory-census.ts` cannot be told apart between the sampler and the
  major-GC observers, because rows carry bundle line numbers; naming those callbacks would split the 8,767 ms.
