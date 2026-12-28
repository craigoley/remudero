# Daemon memory census cadence and ledger attribution

The live daemon memory census samples process memory and heap holders on a three-minute timer.

## Live census

Daemon startup in `src/cli/commands/daemon.ts` calls `startDaemonMemoryCensus` in `src/lib/daemon-memory-census.ts`.
The caller passes no `intervalMs` override, so the timer uses `DAEMON_MEMORY_SAMPLE_MS` (180,000 ms).
The first sample runs after one interval. The unref’d timer is rearmed after each attempt finishes, so samples run serially.
Each successful sample writes one `daemon.memory` row. A failed sample writes `daemon.memory_sample_failed` with a reason and the timer is rearmed.

To attribute ledger rows to the census, select `task_id=DAEMON` and either exact step name. To measure gaps, group by
`host`, `run_id`, and `actor_pid`, then compare consecutive `daemon.memory` timestamps within each group. When present,
`boot_head_sha` identifies the daemon code loaded at startup. The next sample’s timer delay (`late_ms`) and collection time
(`wall_ms`) can stretch the gap beyond three minutes.

In the supplied ledger extract from 2026-12-21 01:28:30.135 UTC (inclusive) to 2026-12-28 01:28:30.135 UTC (exclusive),
one live file and 258 gzip archives yielded 3,157 `daemon.memory` rows and zero `daemon.memory_sample_failed` rows.
The newest row was at 2026-12-28 01:22:59.180 UTC. Across 102 daemon lifetimes, 3,055 consecutive success gaps had a
median of 181.704 s and a 90th percentile of 195.906 s (nearest rank).

## Other heap measurements

The live heap profiler in `src/lib/daemon-heap-profiler.ts` writes `daemon.heap_profile` on its own timer at
`DAEMON_HEAP_PROFILE_MS` (900,000 ms, or 15 minutes). Its rows attribute sampled live heap to allocation stacks.

The offline census script `scripts/daemon-heap-census.mts` runs on demand against synthetic data or a private state copy,
outside the live sampling cadence.
