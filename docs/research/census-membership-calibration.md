# Census membership runner calibration

The worker reproduces tsx's IPC bind failure; outside-sandbox calibration remains blocked by runner approval.

## Measurement context

Observed on 2026-12-16 at approximately 07:58 UTC in the dispatched worktree.
The checked-out branch and locally stored `origin/main` both resolve to
`a75810fc4d159e88a5c91b19befc3f8e6da0e089`. Remote freshness and merge state
were not queried. The requested document did not exist at this snapshot.
The task contract was supplied in the dispatch; no matching task record was
found in the checkout. No source, test, or sandbox permission changes were made.

The installed wrapper, `bin/rmd`, invokes `node_modules/.bin/tsx` with
`src/run-task.ts`. There is no `rmd` executable on this shell's PATH, so the
commands below use `./bin/rmd`. Installed versions are Node v24.23.0 and
tsx 4.23.15. The invoking user is `node`, UID/GID 1000.
`os.tmpdir()` resolves to `/tmp/rmd-codex-worker-40cEvj`.

`censusMembershipCommand` exists at `src/run-task.ts:15290`. Its production
diff reader at lines 15318–15320 compares `<base>...HEAD`; `--files` is an
output-mode flag, not a way to supply changed paths. Lines 15339–15367 emit
suite paths on stdout and diagnostic coverage information on stderr.
Consequently, an uncommitted documentation edit is outside that diff.

## Command observations

Each sandboxed command below exited before the census implementation loaded.
No suite list, changed-path count, or coverage diagnostic was produced.

| Runner | Command | exit-code | Observation |
| --- | --- | --- | --- |
| Worker sandbox | `./bin/rmd census-membership --base origin/main --files` | 1 | tsx IPC `listen EPERM` |
| Outside sandbox, requested through `exec_command` with `sandbox_permissions=require_escalated` | `./bin/rmd census-membership --base origin/main --files` | unavailable: process never started | Tool rejected the request with `Rejected("approval request failed")` |
| Worker sandbox | `./bin/rmd census-membership --base origin/main` | 1 | tsx IPC `listen EPERM` |
| Worker sandbox | `./bin/rmd census-membership --base a75810fc4d159e88a5c91b19befc3f8e6da0e089^ --files` | 1 | tsx IPC `listen EPERM` |

The explicit parent base targets the latest local main commit's diff, rather
than the empty branch-versus-main comparison. It also failed before diff
discovery. Its status is not evidence about which suites that diff joins.
The tool rejection is not a shell exit status and is not a calibrated run.

Representative stderr, identical across the three sandboxed invocations:

```text
Error: listen EPERM: operation not permitted /tmp/rmd-codex-worker-40cEvj/tsx-1000/2.pipe
    at Server.setupListenHandle [as _listen2] (node:net:2368:21)
    at listenInCluster (node:net:2499:12)
    at Server.listen (node:net:2641:5)
    at file:///home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs:53:32174
```

## Calibration status

tsx-ipc-binds: **no in the worker sandbox**, under `node` (UID/GID 1000),
tmp root `/tmp/rmd-codex-worker-40cEvj`, pipe
`/tmp/rmd-codex-worker-40cEvj/tsx-1000/2.pipe`. **Unknown outside the sandbox**:
the requested runner did not start, so its user, tmp root, and bind result
were not observed.

sandboxed-vs-calibrated: for `origin/main...HEAD`, the sandbox produced the
`listen EPERM` error above; the identical outside-sandbox command was rejected
before execution. There is no calibrated suite list to compare. For the latest
local main commit's diff, the sandbox likewise produced `listen EPERM`, and no
outside-sandbox run was available. These are unavailable results, not empty lists.

This record establishes the worker startup restriction only. It does not
establish outside-sandbox behavior or complete the requested calibration.
