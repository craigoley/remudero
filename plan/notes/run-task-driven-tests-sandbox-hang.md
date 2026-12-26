# Explain why runTask-driven tests hang in the worker sandbox

## Minimal reproducer and control

At measurement start on December 21, 2026, the worker's HEAD, local
`origin/main`, and the remote
`refs/heads/main` all resolved to `f7f0afea3ecd780dc924635d2e28b5300572589a`.
HEAD was zero commits ahead and zero behind. The test, setup preload and
`src/cli/commands/run-task-verb.ts` matched their committed blobs. The runs used
Linux, Node 24.24.0, tsx 4.23.15 and Git 2.39.5. At the final ref check,
`origin/main` had advanced one commit to `a0975ce2383ad3ff79d981d7e61e239b215209c4`.
That commit changed host-deployment scripts and related tests. The measurements
below use the captured SHA.

From the linked checkout, select one existing callback. Set `run_tmp` to a
fresh, private temporary directory. The test preload retains the standard
fixture containment, and the fixture supplies its own Git identity.

```sh
suite=test/worker-clock-bound.test.ts
ls "$suite"
TMPDIR="$run_tmp" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  timeout --kill-after=2s 25s node --test \
  --import tsx --import ./test/setup/tmp-hygiene.ts \
  --test-name-pattern='^W1-T1045: abandonment records elapsed and last state first$' \
  "$suite"
```

The sandbox run hit the 25-second outer deadline (exit 124). A second cold
run with a spawn trace hit a 35-second deadline before fixture setup. For
the completion runs I selected the TAP reporter with `--test-reporter=tap`.
A fresh cold run with the deadline set to 95 seconds finished in 47.81
seconds, with the named callback passing and a TAP summary of one test,
one pass, zero failures and zero cancellations. The callback itself took
5.21 seconds.

For the `origin/main` control, I exported the captured commit with
`git archive`, linked the export to the same installed dependencies, and
passed the exported test's absolute path to the same command with a fresh
`TMPDIR` and a 95-second deadline. I kept the linked checkout as the working
directory so the command's owner lookup could read the real `origin` URL.
The test and its static source imports, including `run-task-verb.ts`, came
from the export. The standard test preload came from the linked checkout at the
same SHA. As a setup check, running from the bare export's own directory
reached the callback and immediately failed owner lookup with
`OwnerRepoUnresolvableError`. That run changed checkout discovery and was
excluded from the timing comparison.

| Source and cache | Callback entry, file-child uptime | Runner wall time | TAP tests / pass / fail | Git starts / exits |
| --- | ---: | ---: | ---: | ---: |
| Linked worker checkout, cold | 28.15 s | 37.49 s | 1 / 1 / 0 | 89 / 89 |
| Linked worker checkout, warm | 5.54 s | 10.49 s | 1 / 1 / 0 | 89 / 89 |
| `origin/main` export, cold | 23.22 s | 35.67 s | 1 / 1 / 0 | 77 / 77 |

In these three runs, a scratch preload wrapped the selected callback and
recorded registration, entry and exit with the file child's monotonic
uptime. A separate sampler read process names and parent PIDs from Linux
`/proc`, and `GIT_TRACE2_EVENT` recorded Git starts and exits. All three runs
printed the named test and exited 0. The source control ran in the same
sandbox, so the table compares source locations and cache conditions.

The fixture uses a local bare Git origin, offline GitHub, fake containment
and isolation probes, and a fake worker that deliberately throws a
`WorkerAbandonedError` on the implement call. The expected application verdict
is therefore `failed`, and the test passes when that verdict records the
abandonment and removes the worktree. See the [test callback](../../test/worker-clock-bound.test.ts#L333)
and [local origin fixture](../../test/worker-clock-bound.test.ts#L253).

## Root cause and evidence

The observed short-deadline symptom was exhausted startup time. The test imports
`src/run-task.ts`, which statically imports
[`run-task-verb.ts`](../../src/run-task.ts#L144) and
[delegates dispatch to it](../../src/run-task.ts#L10270). Selecting a
single title reduces callback work and the test file still loads that import
graph. In the traced cold cutoff, the setup preload returned and the trace
recorded four completed Git metadata reads (`rev-parse`, `ls-files`,
`status`, `rev-parse`). It recorded no fixture `git init`, the first Git
operation in the selected callback. The completed cold run created 865 tsx
cache files and its Git Trace2 log contained 89 starts and 89 exits. The real
local Git claim and worktree setup completed, and both fake worker calls ran.

A process sampler saw an esbuild child during startup in both cold traces.
The linked checkout's cold run populated 865 tsx cache files, and the warm
run finished with the same count. Warming the cache moved callback entry
forward by about 22.6 seconds, with identical Git event counts. This places
most of the measured difference before dispatch and implicates cold import
and transform work. The comparison leaves host scheduling and OS page cache
uncontrolled. The exported main run also spent over 23 seconds before the
callback and then finished, preserving the same mechanism on main's source.

`skipGitSync` skips the initial plan synchronization. The fixture still goes
through [the default claim reserver](../../src/cli/commands/run-task-verb.ts#L5661)
and [worktree creation](../../src/cli/commands/run-task-verb.ts#L5802). Those
operations would warrant tracing if a later timeout reached the callback.
The observed cutoff preceded both. It also differs from the
[tsx CLI Unix socket refusal](../../docs/forensics/rmd-launcher-worker-sandbox-eperm.md),
which exits with `listen EPERM`; these measurements used the Node loader.

### Bounded remediation

For this isolated test, run the normal preloads at the same checkout path and
reuse the private tsx transform cache across retries. Allow a bounded cold
startup window and record whether the callback entered before assigning a
timeout to dispatch. The 95-second bound was sufficient for the measured
reproducer. The measurements support no change to the production Git or worker
watchdog limits. The path sensitivity of the cache is documented in
[ADR 0006](../../docs/adr/0006-precompiled-daemon-child-entries.md).

### Earlier CI-friction records

[W1-T10650](../tasks.d/W1-T10650-check-test-test-run-task-git-calls-into-a-worker-worktree-go-through-the.yaml)
was retired and
[W1-T10733](../tasks.d/W1-T10733-check-test-test-run-task-git-calls-into-a-worker-worktree-go-through-the.yaml)
was closed. Both tracked hosted CI failures attributed to
`test/run-task-git-calls-into-a-worker-worktree-go-through-the-leaf.test.ts`.
W1-T10650 quotes a completed assertion failure naming
`assertReviewerSnapshotIntegrity: not found`. The experiment here used a
different test and measured elapsed time before its dispatch callback.
The historical worker report lacks a callback trace and timing data. The
measurements explain the reproduced cutoff. The historical cause remains
unverified.
