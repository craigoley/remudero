# W1-T9071 sessions-action test failure in the sandbox

CAUSE: `rsync` was missing from the sandbox's `PATH`. The action printed `codex-sessions-to-data-disk: FAILED: copy into <fixture>/data-disk/codex-sessions` and exited 7. `<fixture>` stands for the temporary test directory.

## Sandbox test results

On 2026-12-16, Node v24.24.0 ran the full [test file](../../test/a-recycle-runs-its-pending-actions-in-the-stopped-window.test.ts) at `1739089737190a07a4dcb27d75bced8fbf3f52e6`. The sandbox required the repository's test setup preload. The TAP summary reported `# tests 5`, `# pass 3` and `# fail 2`. Node exited 1.

```sh
node --import tsx --import ./test/setup/tmp-hygiene.ts --test --test-reporter=tap \
  test/a-recycle-runs-its-pending-actions-in-the-stopped-window.test.ts
```

| Test | Result | First failing assertion |
| --- | --- | --- |
| W1-T9071: a recycle runs its pending actions in the stopped window | Pass | — |
| under the recycle's own set -euo pipefail, a failed, timed-out or phaseless action still returns and the caller carries on, with or without timeout(1) | Pass | — |
| the sessions bind is planned only from this instance's own ready file | Pass | — |
| the sessions action copies, marks this instance ready, and prunes only when no live container still writes the source | Fail | Line 160, `assert.equal(first.status, 0, first.stdout + first.stderr)` received 7. The output included the copy failure above and Bash reported `line 39: rsync: command not found`. |
| the sessions action refuses what would free nothing or lose data, and leaves the instance unchanged | Fail | Line 184, `assert.equal(unreadable.status, 0)` received 7. The earlier refusal assertions passed. |

## Commands on the sandbox PATH

| Command | Output | Exit status |
| --- | --- | --- |
| `command -v rsync` | Empty | 1 |
| `command -v timeout` | `/usr/bin/timeout` | 0 |
| `command -v cmp` | `/usr/bin/cmp` | 0 |

The sessions fixture supplies stand-ins for `stat` and Docker. Its Bash subprocess inherits `PATH` and resolves `rsync` there. The [action](../../deploy/recycle-actions/codex-sessions-to-data-disk.sh) calls `rsync -a` at line 39 and maps a failed invocation to exit 7 before `cmp` at line 45, the ready-file write at line 48 or the Docker query at line 55. That ordering explains the status in the unreadable-Docker case. The pruning pass at line 68 was unreachable on these invocations. The [Dockerfile](../../deploy/Dockerfile) does not explicitly install `rsync`. The lookup and the test's Bash diagnostic establish the dependency failure in this sandbox.

## Comparison with origin/main

The locally stored `origin/main` and the checkout resolved to the same commit, with zero commits ahead or behind. This comparison printed no diff and exited 0 with Bash `pipefail` enabled.

```sh
set -o pipefail
git show origin/main:deploy/recycle-actions/codex-sessions-to-data-disk.sh |
  diff -u - deploy/recycle-actions/codex-sessions-to-data-disk.sh
```
