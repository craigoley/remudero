# Inbox draft ledger baseline

Source baseline for measuring `inbox_draft` turns, verified at `828e86e7cb`.

## Ledger path, rotation, and retention

- The live ledger is `<root>/state/ledger.ndjson`. `ledgerPathFor` joins `config.root`, `state`, and `LEDGER_FILENAME`. For this derivation, `src/lib/config.ts` supplies only `root`, which defaults to `~/Remudero`. The daemon reports the resolved path at boot in `daemon.paths`. [src/lib/ledger-path.ts:27](../../src/lib/ledger-path.ts#L27), [src/lib/ledger-path.ts:7](../../src/lib/ledger-path.ts#L7), [src/lib/config.ts:580](../../src/lib/config.ts#L580), [src/cli/commands/daemon.ts:1790](../../src/cli/commands/daemon.ts#L1790)
- The base rotation ceiling is **4 MiB** (`LEDGER_ROTATION_CEILING_BYTES`). Rotation can raise the effective ceiling based on the retained bytes and measured write rate. Ordinary rotations are paced five minutes apart. A live file above four times the base ceiling (16 MiB at the default) bypasses that wait. [src/lib/ledger.ts:652](../../src/lib/ledger.ts#L652-L662), [src/lib/ledger.ts:2701](../../src/lib/ledger.ts#L2701-L2704), [src/lib/ledger.ts:2315](../../src/lib/ledger.ts#L2315-L2323)
- `LEDGER_COLD_STORE_RETENTION_MS` gives superseded source copies **30 days** in `<root>/state/ledger-superseded` after compaction. Compaction prunes those copies once they pass that age. Their rows are already in the compacted archives. [src/lib/ledger-compact.ts:84](../../src/lib/ledger-compact.ts#L84-L89), [src/lib/ledger-compact.ts:840](../../src/lib/ledger-compact.ts#L840-L855)

The measurement corpus spans the live file and both plain `ledger.*.ndjson` rotations and gzipped `ledger.*.ndjson.gz` archives. The `rmd ledger-grep` union deduplicates across those forms. [docs/operator-guide.md:135](../operator-guide.md#L135)

## Inbox draft turn cap

- The checked-in `.remudero/mounts.yaml` sets `max_turns: 400` under `synthesis.inbox_draft`. The parser in `src/lib/mounts.ts` validates `max_turns` as a positive integer and exposes it as `maxTurns` on the parsed mount. [.remudero/mounts.yaml:422](../../.remudero/mounts.yaml#L415-L422), [src/lib/mounts.ts:915](../../src/lib/mounts.ts#L910-L916), [src/lib/mounts.ts:491](../../src/lib/mounts.ts#L491-L493), [src/lib/mounts.ts:531](../../src/lib/mounts.ts#L528-L534)
- The draft spawn in `src/run-task.ts` reads the cap from the selected mount. It loads `synthesis.inbox_draft` by default, passes that mount into `buildInboxDraftSpawnArgs`, and delegates to `buildInboxDraftWorkerArgs`, which copies `mount.maxTurns` into the worker arguments. `src/lib/inbox.ts` resolves the draft lane identity and holds no turn cap. [src/run-task.ts:36690](../../src/run-task.ts#L36690-L36692), [src/run-task.ts:36726](../../src/run-task.ts#L36722-L36727), [src/run-task.ts:36567](../../src/run-task.ts#L36564-L36569), [src/lib/worker.ts:1529](../../src/lib/worker.ts#L1522-L1532), [src/lib/inbox.ts:508](../../src/lib/inbox.ts#L499-L524)
