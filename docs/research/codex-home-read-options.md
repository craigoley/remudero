# Shared Codex SQLite reads per run

The October 17, 2026 investigation reported 0.34–2.7 MB/s of reads attributed to Codex children on core's `nvme0n1`, depending on the method. It reported `state_5.sqlite` at 2.12 GB and `thread_history_1.sqlite` at 4.73 GB. The original capture was unavailable in this checkout. Those rates cannot supply bytes per run or per probe.

## Measurements

Fleet bytes by lane and per capacity probe are **unmeasured**. This worker could read its own PID namespace and image files. The fleet's PID namespace, ledgers and Docker socket were unavailable.

| UTC sampling window on 2026-12-28 | Population | Lane or attribution | SQLite-window read bytes | Qualifying intervals |
| --- | --- | --- | ---: | ---: |
| 14:25:11.560–14:25:13.588 | Worker session's Codex PID 1, three samples | Unjoined, ledger unavailable | — | 0 |
| 14:28:06.235–14:28:12.969 | Scratch SQLite reader, 32 scans at a 200 ms delay | `implement`, joined to `fixture-run` | 22,855,680 | 15 |
| Same 32 scans | Second scratch SQLite reader with an earlier start | Unjoined probe control | 55,996,416 | 27 |

The positive control used two local readers with process name `codex` and a temporary SQLite file. They requested cache eviction with `POSIX_FADV_DONTNEED` before each read. The temporary live ledger held two receipts for the first reader and none for the second. The report saw one attempt candidate and recorded eight denied reads as the second process approached exit. The samples establish that real kernel counters and a ledger can produce both report outcomes. Neither reader ran a Codex workload.

## Fleet measurement method

Run the [sampler](../../scripts/codex-home-read-attribution.mjs) on the Linux host with visibility into the fleet's `/proc` and read access to the ledger files. Supply each ledger file to read, the live `ledger.ndjson` and any plain or `.gz` rotation covering the window, as a separate `--ledger` argument. The sampler lists no directory and fetches no cold archive, so a file not named is not read. Supply each absolute path the kernel reports for the shared home as a `--codex-home` argument. A host path and container bind path can both be needed. Use a window long enough to observe worker completions and ordinary capacity probes. For example, with `HOST_CODEX_HOME` and `CORE_LEDGER_DIR` set to paths verified on the host:

```sh
node --import tsx scripts/codex-home-read-attribution.mjs sample \
  --codex-home "$HOST_CODEX_HOME" --codex-home /home/node/.codex \
  --ledger "$CORE_LEDGER_DIR/ledger.ndjson" --samples 1801 --interval-ms 1000 --tolerance-ms 2000
```

- Each scan reads Linux `stat`, `status` and `io` and uses `readlink` for FD targets. It recognizes SQLite files and sidecars directly under the supplied paths. It records PPID and `NSpid` with the start time and checks the PID lifetime again after reading the counter. The sampler never opens the database, `cmdline`, `environ` or `cwd`.
- Adjacent observations of one PID lifetime contribute their `read_bytes` delta to `sqliteWindowReadBytes` when a matching FD appears at both endpoints. `sqliteFdSeconds` sums those spans. The `sqliteReadIntervals` count distinguishes qualifying zero-byte intervals from absent coverage. Coverage is a lower bound because opens between scans, short processes and the final interval can be missed. Even within a qualifying interval, bytes can include other files, devices and waited-for children. [Linux process I/O accounting](https://man7.org/linux/man-pages/man5/proc_pid_io.5.html)
- The report pairs `worker.attempt.selection_assignment_id` with the Codex `worker.assignment` ID and reads the ledger's lane evidence. It estimates start from the attempt timestamp minus `worker_duration_ms` and checks the preceding assignment timestamp. The tolerance covers kernel boot-time rounding and ordinary launch and receipt overhead. Post-run capacity reads can delay the attempt receipt. Missing durations, late receipts, overlapping start candidates and workers still running at collection time can all leave PIDs unjoined. Corroborate an unjoined PID's role before counting it as a capacity probe. [Ledger receipt producer](../../src/lib/benchmark-run.ts) · [Codex spawn and capacity probe](../../src/lib/worker-provider.ts)
- Check the sampled process counts, each ledger file's line and row counts, latest relevant timestamp and read gaps when recording bytes per run and per confirmed probe.

## Retention and relocation settings

The installed worker-image package and checkout both identify Codex 0.179.0. The packaged Linux x64 binary contains `CODEX_SQLITE_HOME`, both SQLite basenames and `history.jsonl`. The configuration schema is in the release tree. The 0.162.1 version in the October task was checked against its release-tagged schema and source. This inspection did not launch Codex. [Deployment pin](../../deploy/package.json) · [0.179.0 schema](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/config.schema.json) · [0.162.1 schema](https://github.com/openai/codex/blob/rust-v0.162.1/codex-rs/core/config.schema.json)

| Setting | Effect in the inspected releases |
| --- | --- |
| `[history].max_bytes` and `[history].persistence` | Both govern `history.jsonl`. `max_bytes` defaults to unset and zero disables trimming. Positive values can discard old prompt-history entries. Neither schema has an age or size retention setting for the state or thread-history database. |
| `sqlite_home` / `CODEX_SQLITE_HOME` | Both releases resolve the SQLite directory from the setting, then its environment fallback, then `CODEX_HOME`. The directory controls where the runtime opens its SQLite databases, including the two files under study. |
| `log_dir` | In 0.179.0, setting it can move the logs database independently, subject to managed `sqlite_home`. The state and thread-history files use `sqlite_home`. |
| `experimental_thread_store` | The release schemas describe an experimental implementation selector without a retention limit. |

[0.162.1 message-history writer](https://github.com/openai/codex/blob/rust-v0.162.1/codex-rs/message-history/src/lib.rs) · [0.162.1 SQLite runtime](https://github.com/openai/codex/blob/rust-v0.162.1/codex-rs/state/src/sqlite.rs) · [0.179.0 SQLite runtime](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/state/src/sqlite.rs)

The recorded setup shared the home across three containers and the host CLI. The current registry declares ten instances with the same source path. Which instances currently mount it needs host confirmation. The home also holds the login. Remudero worker exec passes `--ignore-user-config` and builds a child environment from an allowlist with explicit per-call overrides. A host shell's `CODEX_SQLITE_HOME` export alone does not reach that worker. The capacity probe has its own spawn environment. [Instance registry](../../.remudero/daemon-instances.yaml) · [Worker and probe environment](../../src/lib/worker-provider.ts)

## What each option loses

| Operator option | Loss and operational cost |
| --- | --- |
| Prune sessions, then reclaim orphan rows | A removed rollout loses its local transcript and resume source for everyone sharing the home. Session removal alone leaves the SQLite rows behind. Existing live and stopped-window reclaimers look for old threads whose rollout is gone before deleting their metadata and history rows. The age threshold trades older resume coverage for reclaimable space. [Live reclaimer](../../deploy/codex-history-live.mjs) · [Stopped-window reclaimer](../../deploy/codex-history-bound.sh) |
| `VACUUM` retained databases | Keeps live rows and reclaims free pages. It rewrites the file, can use free space of up to twice the original size and can block writers. A maintenance window must account for the host CLI and every container that can hold the database. The current host update skips full compaction while the fleet runs. The effect on random reads depends on the pages queried after compaction. [SQLite VACUUM](https://www.sqlite.org/lang_vacuum.html) · [Host update policy](../../deploy/host-update.sh) |
| Remove or rebuild `state_5.sqlite` | Loses the shared thread index and SQLite state recorded there, including metadata used to list or locate sessions. A replay from surviving rollouts can recover some searchable history at startup I/O cost. Deleted rollouts and metadata stored only in the database require a backup to recover. The login lives elsewhere in the home. |
| Remove or rebuild `thread_history_1.sqlite` | Loses the SQLite projection for paginated thread history, including projected turns and items. Surviving rollouts can supply some history for replay, with additional reads and a cold interval. History with no remaining source is lost. [State and thread-history definitions](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/state/src/sqlite.rs) |
| Separate `CODEX_HOME` per instance | Splits session browsing, history, config and login storage from the host CLI and the other containers. Each home needs an approved authentication and config path. Copying the databases also copies the footprint and creates diverging histories. Starting empty gives up existing entries unless they are migrated. Separate homes on the same disk still share that disk's bandwidth. |
| Move the SQLite directory or bind it from another device | Moving a consistent database set preserves history and the login can stay in the existing home. It costs a stopped-writer window, copy I/O, destination space and coordination for every opener. Moving only one opener splits its view. Moving within the same device still spends that device's I/O. The existing sessions-only mount moves rollouts when its ready marker is present, while SQLite stays under the shared home. [Sessions mount](../../deploy/codex-sessions-mount.sh) |

The operator can keep the current shared layout and collect a fleet baseline, adjust the existing retention window, schedule coordinated compaction or relocation, or commission isolated homes with separate login and history ownership. The choice depends on the measured lane and probe shares, the required resume window and the available maintenance time.
