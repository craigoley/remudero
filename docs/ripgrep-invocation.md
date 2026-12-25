# Ripgrep invocation inside task workers

Worker shells can reach bundled ripgrep, but ambient RIPGREP_CONFIG_PATH is not inherited by default, and ripgrep never finds a .ripgreprc by name.

Observed on 2026-12-15 in the Codex worker checkout
`run-W1-T15405-1797320108760`. Repository evidence and live measurements are
separated below: this run did not launch a Claude Code worker or inspect a native
Grep tool invocation.

## Invocation and binary provenance

This agent invoked `rg` through `functions.exec` → `tools.exec_command` → the
worker's Bash shell, using `rg --files`, `rg -n`, and `rg --debug`. This measures
the executable available to this Codex worker, rather than Claude Code's shell
functions.

For Claude Code Bash sessions, `src/lib/isolation.ts:40-55` documents shell
functions that shadow `find`, `grep`, and `rg` with the CLI's embedded `bfs`,
`ugrep`, and `ripgrep` binaries. `CLAUDE_CODE_TOOL_WRAPPERS` at
`src/lib/isolation.ts:69-78` lists `find`, `grep`, `rg`, and `pkill`; the latter is
a separate self-protection wrapper. The isolation probe excludes this explicit
set from its operator-function count. These are repository-described Claude
wrappers, not live wrapper arguments measured in this Codex run.

`deploy/Dockerfile:21-23` and `deploy/Dockerfile:117-126` install system packages
without a `ripgrep` package. Nevertheless, ripgrep is available as a baked CLI
payload: `deploy/Dockerfile:81-96` copies the image-local package manifests and
installs the pinned Claude Code and Codex packages into
`/opt/remudero-image-clis`. `deploy/package.json:5-8` pins Claude Code 2.1.337 and
Codex 0.174.0; `deploy/package-lock.json:225` identifies the Linux x64 Codex
package. The measured `rg` below is inside that installed Codex package. Thus
absence from apt's package list does not mean the worker image lacks ripgrep.
The Claude embedded-binary route is documented in `src/lib/isolation.ts:40-44`.

## Environment path into workers

`src/lib/env.ts:32` defines the worker `ALLOWLIST` as `PATH`, `HOME`, `TMPDIR`,
`LANG`, `USER`, `CLAUDE_CODE_OAUTH_TOKEN`, and `GH_TOKEN`.
`RIPGREP_CONFIG_PATH` is absent: exporting it in the parent does not propagate it
through the default `buildWorkerEnv` path. `PATH` does propagate when present
(`src/lib/env.ts:73-76`), allowing existing executable directories to reach the
worker. Claude Code's wrapper can then choose its embedded `rg` independently
of a system `rg` on that path.

The production Claude caller passes `args.env` and the parent environment to
`buildWorkerEnv` at `src/lib/worker.ts:3786-3795`, then supplies `childEnv` to the
SDK at `src/lib/worker.ts:3854-3858`. Caller extras are copied at
`src/lib/env.ts:78-80`, so the boundary could accept an explicitly supplied
`RIPGREP_CONFIG_PATH`; this is a capability, not evidence that a production
caller actually supplies it. The source search found no named configuration
producer for it in the worker launch code.

Codex has a separate boundary: `codexSpawnEnv` at
`src/lib/worker-provider.ts:3790-3797` also copies `PATH`, omits ambient
`RIPGREP_CONFIG_PATH`, and accepts filtered caller extras. Its result reaches
the spawned CLI at `src/lib/worker-provider.ts:7722-7725`. The CLI's shell policy
uses `inherit="core"` at `src/lib/worker-provider.ts:4134-4135`; accepting an
extra at the CLI boundary alone does not prove it reaches a subsequent shell.
The live shell probe below establishes the value for this run only.

## Live worker-shell measurements

Commands ran from the repository root. Output is reproduced verbatim inside
each output block.

`command -v rg` — exit 0:

```text
/opt/remudero-image-clis/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-path/rg
```

`rg --version` — exit 0:

```text
ripgrep 16.0.0 (rev 669cb4c755)

features:+pcre2
simd(compile):+SSE2,-SSSE3,-AVX2
simd(runtime):+SSE2,+SSSE3,+AVX2

PCRE2 10.45 is available (JIT is available)
```

`printenv RIPGREP_CONFIG_PATH` — no stdout or stderr, exit 1. The variable is
unset in this worker shell; this is a measured absence, not an UNKNOWN probe.

## Why the root configuration file is inert

The root `.ripgreprc` measured here was an empty file that an agent's sandbox had left; W1-T18829 removed it. The
measurements stand for any file at that path.

rg never discovers .ripgreprc by name. It reads a configuration file when
`RIPGREP_CONFIG_PATH` points at it, unless `--no-config` disables configuration.
The installed `rg --help` entry for `--no-config` describes the environment
variable and says automatic discovery in predefined locations is a possible
future feature. Merely placing `.ripgreprc` at the repository root does not
activate it.

`wc -c .ripgreprc` measured zero bytes. The source search found no runtime reader
of `.ripgreprc` in the repository's worker launch code. From the repository root,
these commands both exited 0:

```sh
env -u RIPGREP_CONFIG_PATH rg --debug -n 'remudero worker rule index' AGENTS.md
env RIPGREP_CONFIG_PATH="$PWD/.ripgreprc" rg --debug -n 'remudero worker rule index' AGENTS.md
```

Both produced identical stdout, including a positive match:

```text
8:# remudero worker rule index
```

Their debug stderr differed. With the variable unset, ripgrep reported:

```text
rg: DEBUG|rg::flags::config|crates/core/flags/config.rs:19: RIPGREP_CONFIG_PATH environment variable is not set, therefore not reading any config file
```

With the explicit path, it reported:

```text
rg: DEBUG|rg::flags::config|crates/core/flags/config.rs:47: /home/node/Remudero/worktrees/run-W1-T15405-1797320108760/.ripgreprc: arguments loaded from config file: []
```

The unchanged search output alone cannot distinguish an ignored file from an
empty loaded file; these diagnostics do. The root `.ripgreprc` is dead under the
observed default environment, and even explicitly loading its current empty
contents adds no arguments. Deleting it remains an operator decision.

`.rgignore` has different semantics: ripgrep reads it during recursive searches.
The root `.rgignore:1-3` excludes `/plan/tasks.d/`, while explicitly naming that
directory still searches it. The existing
`test/a-worktree-search-skips-the-task-catalog-unless-named.test.ts:36-83` asserts
both behaviors with a positive fixture and a control without `.rgignore`.
