# Codex 0.172.0 SQLite retention settings

Codex 0.172.0 and 0.171.0 expose no retention setting for the state or thread-history SQLite database.

The header in [deploy/codex-history-bound.sh](../../deploy/codex-history-bound.sh)
refers to the historical `@openai/codex` 0.172.0 pin in
[deploy/package.json](../../deploy/package.json). The deployment manifest and
[lockfile](../../deploy/package-lock.json) at the inspected checkout
(`3d0dcf83cb`) pin 0.177.4. This audit covers 0.172.0 and the earlier
0.171.0 cited by the task.

verdict: no-retention-setting (0.172.0; npm tarball docs and Linux x64 CLI strings, plus the release-tagged config schema and SQLite source).

## npm artifacts

I packed and extracted the launcher and Linux x64 platform package for each
version in separate scratch directories with lifecycle scripts disabled. Each
SHA-512 below came from `npm view <package>@<version> dist.integrity` and
matched the digest computed directly from the downloaded tarball.

`@openai/codex@0.172.0` (launcher)

```text
integrity: sha512-yHf/6wbw4Zvha2M2ylDhDrU9FgfKLYgV6xSzSjlz3gxQNsiVLkXo+fPGwBqvP0A5geLtZs9wAbq+1v7+ZVWJ0g==
```

`@openai/codex@0.172.0-linux-x64` (platform package)

```text
integrity: sha512-YJq6Wz3PFXV5LZ0OQc3/o+gpM3pLmQ/8n8uM2zF/m0O/8zED+uSPT8Ln1KGRrqR8Q6eon9YdWlhueAunVTZ+eg==
```

`@openai/codex@0.171.0` (launcher)

```text
integrity: sha512-1IOFzL2Xg86tLdw6kDo3GoKbkQENgQi7TI6rlEvN132R7ngSw7SNOIQoTcnKzSZZ8kf9N9GynCweSoaFbqk2Eg==
```

`@openai/codex@0.171.0-linux-x64` (platform package)

```text
integrity: sha512-l66NZkQgdk2C3pbcfULDz42yEUB581MVA6I+Y43Wp4OIqEy73HCdmZ0GTjeAHY2ycuH4N00d9VsLrwT1jxshTw==
```

## Static inspection

For each version I searched the packaged Markdown and JSON files and printable
ASCII runs of at least four bytes from
`package/vendor/x86_64-unknown-linux-musl/bin/codex`. The packaged README
documents installation, including the Linux x64 build, and had no hits for
the storage terms below. The tarball inventories contained no CLI config
schema or template, so I searched the schema from each exact release tag.
The binary strings included all three storage filenames, a positive control
for the scan. All inspection was static.

- 0.172.0 upstream evidence · [Config schema](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/config.schema.json), [message history writer](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/message-history/src/lib.rs), [SQLite filenames and configuration](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/state/src/sqlite.rs).
- 0.171.0 upstream evidence · [Config schema](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/core/config.schema.json), [message history writer](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/message-history/src/lib.rs), [SQLite filenames and configuration](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/state/src/sqlite.rs).

The results below apply to both versions.

```text
retention: Binary hits include prompt-cache retention and exec-server recovery. No SQLite retention setting in either config schema.
prune: Binary hits include diagnostic logs, memory output pruning and logs partition pruning. None is a setting for these two databases.
max_age: The binary hit is from cookie handling. Neither schema exposes a database age limit.
max_bytes: The history setting governs history.jsonl. Schema hits for rollout traces and tool result logging govern separate limits.
state_: Binary and SQLite source identify state_5.sqlite. No corresponding retention field in the config schemas.
thread_history: Binary and SQLite source identify thread_history_1.sqlite and its open and migration paths. No corresponding retention field in the config schemas.
history.jsonl: Present in both CLI binaries and named by both schemas and message history writers.
sqlite_home: The schema sets the SQLite directory, with CODEX_SQLITE_HOME as an environment fallback. Both binaries contain the variable name.
experimental_thread_store: The key appears in both binaries and selects the thread-store implementation in both schemas.
```

## Scope of the history setting

- **0.172.0** — The header's file-scope claim holds. `[history].max_bytes`
  triggers trimming of `history.jsonl` alone.
- **0.171.0** — The same claim holds. `[history].max_bytes` triggers trimming
  of `history.jsonl` alone.

In both versions the setting defaults to unset. A positive value triggers
trimming after an append. Zero disables trimming, and the writer preserves
the newest entry even if it alone exceeds the threshold.
