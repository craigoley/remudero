# Diagnose whole-file hang in the flow-gardener remedy test file (audit document)

The cold whole-file run passed all 11 tests inside the worker sandbox. The historical hang was not reproduced at the audited HEAD.

The audit ran on 2026-12-15 UTC at `8ec195ebaf7ec340dcfbcbb23a46f1138aa76db2`,
using Node `v24.23.0` and GNU `timeout` 9.1. The test at this HEAD is
[`the-flow-gardener-files-a-remedy-for-the-costliest-unowned-blocker.test.ts`](../../test/the-flow-gardener-files-a-remedy-for-the-costliest-unowned-blocker.test.ts).

## WHOLE-FILE RUN

The command ran from the checkout root, with `TMPDIR` set to a fresh private directory and
`NODE_TEST_CONTEXT` and `NODE_V8_COVERAGE` unset. The 120-second outer deadline sends `SIGTERM`
to the process group and escalates to `SIGKILL` three seconds later if needed.

```sh
timeout --kill-after=3s 120s node --test --test-reporter=tap \
  --import tsx --import ./test/setup/tmp-hygiene.ts \
  test/the-flow-gardener-files-a-remedy-for-the-costliest-unowned-blocker.test.ts
```

For the traced passes the command also loaded a scratch `--require` preload. It wrapped the
named `node:test` export with the same one-argument callback signature and appended the test
name synchronously at callback entry. This captures the start even when a synchronous child
blocks the test before TAP can print it. The Linux supervisor sampled the process session and
descendants every 50 ms plus sampling time, adopted orphans as a child subreaper, and checked
for survivors at runner exit and again one second later. Times below end at runner exit.

| Run | Exit / TAP | Wall time | Last test started | Children at runner exit and at +1 s |
| --- | --- | ---: | --- | --- |
| S1 · Worker sandbox, cold transform cache, traced | `0` · 11 tests, 11 pass, 0 fail | 113.06 s | #11 | No live children. Four already-exited children awaited reaping at both checks (`esbuild` PID 56 and `sh` PIDs 273, 288, 302). Zero after reaping. |
| S2 · Worker sandbox, warm transform cache, no trace preload | `0` · 11 tests, 11 pass, 0 fail | 9.36 s | #11, from serial TAP | No live children. Three already-exited `sh` children awaited reaping at both checks (PIDs 1327, 1342, 1356). Zero after reaping. |
| O1 · Outside worker sandbox | No exit status or TAP | — | — | Both escalation requests returned `Rejected("approval request failed")` before starting the process. |

S1 and S2 reported `NoNewPrivs=1`, `Seccomp=2` and one seccomp filter. S1's TAP total was 112.32 s.
The 11 reported test durations add up to 7.56 s, including 5.18 s in #10 and 1.63 s in #11.
A time limit close to the cold-run duration can classify time outside the test bodies as a stall.

## MINIMAL HANGING SUBSET

The test numbers below follow declaration order. Each singleton and partition runs in a separate
Node invocation, sequentially, with an anchored alternation of escaped full titles in
`--test-name-pattern`. The selected callback trace and final TAP counts verify that each pattern
selects the intended tests. Each run gets the same 120-second deadline and a fresh private fixture
directory with S1's scratch `tsx` transform cache reused through a symlink. During the first #10
attempt, the temp-directory sampler raced shim cleanup and exited with `ENOENT`. That TAP shows
one pass. The reported #10 row uses a fresh run with the sampler tolerating vanished directories.

| # | Singleton test | Wall time | Exit | TAP tests / pass / fail |
| ---: | --- | ---: | ---: | --- |
| 1 | W1-T5538: pass gaps are charged to the blocker the PR was waiting on | 18.70 s | `0` | 1 / 1 / 0 |
| 2 | W1-T5538: the costliest unowned or uncleared blocker ranks first | 19.20 s | `0` | 1 / 1 / 0 |
| 3 | W1-T5538: the top cause is filed once and a debited remedy reopens one rung up | 43.18 s | `0` | 1 / 1 / 0 |
| 4 | flow-remedy holds a cause on the receipt its own pass logs, a filing closed unmerged releases it, and a GraphQL fleet merge clears | 28.55 s | `0` | 1 / 1 / 0 |
| 5 | W1-T5538: the flow gardener is registered and builds | 38.26 s | `0` | 1 / 1 / 0 |
| 6 | flow measures equal PR-hour windows, distinguishes pending and credit, and escalates rung three | 35.59 s | `0` | 1 / 1 / 0 |
| 7 | flow effect fixtures retain credit, pending and debit as wall time advances | 32.64 s | `0` | 1 / 1 / 0 |
| 8 | flow ownership calibrates the percentile per cause and ties by distinct PRs | 21.01 s | `0` | 1 / 1 / 0 |
| 9 | flow refuses malformed proofs and unavailable owners before writing, and honours plan decisions | 38.22 s | `0` | 1 / 1 / 0 |
| 10 | flow production sources read all archive forms, main trailers and merge actors through real process seams | 10.92 s | `0` | 1 / 1 / 0 |
| 11 | flow's default plan reader carries fetch failure, treats an empty plan as empty, and refuses corrupt shards | 4.35 s | `0` | 1 / 1 / 0 |

| Bisect selection | Wall time | Exit | TAP tests / pass / fail |
| --- | ---: | ---: | --- |
| 1–6 | 6.01 s | `0` | 6 / 6 / 0 |
| 7–11 | 5.85 s | `0` | 5 / 5 / 0 |
| 1–3 | 5.14 s | `0` | 3 / 3 / 0 |
| 4–6 | 4.81 s | `0` | 3 / 3 / 0 |
| 7–9 | 3.56 s | `0` | 3 / 3 / 0 |
| 10–11 | 9.14 s | `0` | 2 / 2 / 0 |

Both halves, all four partitions of those halves and all 11 singletons completed.
The whole file did too. There is no reproducing set to minimize at this HEAD.

Control C1 was a disposable `node:test` fixture. Its only callback made a temp directory and
called `execFileSync('/bin/sleep', ['30'], { stdio: 'pipe' })`. A 3-second deadline produced exit
`124` at 3.18 s. The start trace read `positive control: synchronous child blocks the test`, the
TAP summary was absent, and the process census saw `sleep` in the test child's lineage. At runner
exit and at +1 s `sleep`, the file child and `esbuild` were zombies. The monitor reaped all three.

## TEMP STATE

Counts are recursive directory counts under each run's private `TMPDIR`, excluding the root and
symlinks to the transform cache.
The peak is a sampled directory count. Free space is filesystem-wide available bytes from
`statvfs` (`f_bavail × f_frsize`), paired with available inodes. Other activity on that filesystem
can change the free-space figures during a run.

| Run | Directories before / sampled peak / after | Available bytes before / after | Available inodes before / after |
| --- | --- | --- | --- |
| S1 · cold whole file | 0 / 47 / 1 | 231,673,257,984 / 231,607,877,632 | 23,688,438 / 23,688,367 |
| S2 · warm whole file | 0 / 46 / 0 | 231,160,643,584 / 231,160,606,720 | 23,670,910 / 23,670,677 |
| C1 · intentional deadline | 0 / 8 / 8 | 231,678,607,360 / 231,673,270,272 | 23,688,485 / 23,688,442 |

The temp filesystem still had more than 231 GB and 23 million inodes available at each exit.
S1's one retained directory was the scratch `tsx` cache. C1 intentionally skipped normal file
cleanup when it was terminated. O1 yielded no samples. Disk space and inode exhaustion are
excluded for the observed runs. CPU, RAM and the temp state at the historical hang are unknown.

## CHILD PROCESS INVENTORY

All six direct call sites are `execFileSync`. In the installed Node version, omitted `stdio`
means pipe stdin, stdout and stderr, with captured stderr copied to the parent's stderr after
the call. None of the four files directly calls `spawnSync`. Rank orders potential overrun by
timeout, pipe inheritance and the command's role in the measured fixture.

| Rank | Call site | Timeout | Stdio | Reachability and overrun risk |
| ---: | --- | --- | --- | --- |
| 1 | [`git-repo.ts:108`](../../test/helpers/git-repo.ts#L108) `runGit` | None | Default pipes | Tests #10 and #11 use this wrapper for fixture init, add, local fetch and ref operations. Fetch can launch `git-upload-pack`, and a stuck command or a descendant keeping a pipe open could block the parent. |
| 2 | [`git-repo.ts:139`](../../test/helpers/git-repo.ts#L139) `gitRepo` clone branch | None | Default pipes | A caller supplying `cloneFrom` can make Git launch transport children. Neither test supplies it. |
| 2 | [`git-repo.ts:175`](../../test/helpers/git-repo.ts#L175) `originWithClone` | None | Default pipes | Clone of the helper's local origin can launch Git children. The suite never calls this helper. |
| 3 | [`git-repo.ts:145`](../../test/helpers/git-repo.ts#L145) `gitRepo` seed commit | None | Default pipes | Reached by both fixture repositories. A blocking hook or inherited pipe could hold the caller. The fixture supplies identity and disables auto maintenance. |
| 4 | [test line 318](../../test/the-flow-gardener-files-a-remedy-for-the-costliest-unowned-blocker.test.ts#L318) trailer-bearing `git commit` | None | Explicit `ignore` on fd 0/1/2 | Reached in #10. Git or a hook could still block, but this call provides no output pipe for a descendant to hold. |
| 5 | [test line 292](../../test/the-flow-gardener-files-a-remedy-for-the-costliest-unowned-blocker.test.ts#L292) `grep -arn` | None | Default pipes | Reached in #9. Reads one generated regular file with a direct argv and no shell. |

[`gh-shim.ts`](../../test/helpers/gh-shim.ts#L97) writes an executable `/bin/sh` script. It has
no synchronous child API call of its own. The running shim can execute `cat`, `mkdir` and `sleep`
in its routes. Test #10 supplies GraphQL output and no delay or write route.
[`ledger-fixture.ts`](../../test/helpers/ledger-fixture.ts#L67) only uses filesystem and compression
APIs for writes. Its test #10 state directory lives inside the fixture Git repository.

The suite also reaches production process seams. Tests #10 and #11 supply fixture repository
paths to [`readLadderPlan`](../../src/lib/flow-remedy-gardener.ts#L253), whose Git wrapper uses
default pipes, a 60 s timeout and `GIT_TERMINAL_PROMPT=0`. The
[owner-search Git wrapper](../../src/lib/flow-remedy-gardener.ts#L748) uses default pipes and a
60 s timeout and is reached by #10 through its default owner search. Both use Node's default
`SIGTERM` at the timeout.
Test #10 prepends the generated `gh` script to `PATH` before `inventory()` reads the GraphQL
outcomes. The [`ghExec`](../../src/lib/github-transport.ts#L330) spawn uses default pipes and a
60 s default timeout with `SIGKILL` for the direct child. A direct-child timeout supplies no
guarantee that every grandchild exits. [W1-T9832's guard](../../test/check-test-test-the-flow-gardener-files-a-remedy-for-the-costliest-unown.test.ts#L12)
is a separate caller of this suite. Its `spawnSync` uses default pipes and a 120 s timeout,
selects #10 only, and asserts a one-test TAP summary.

## HANG CLASSIFICATION

**NOT DETERMINABLE.** S1 and S2 in [WHOLE-FILE RUN](#whole-file-run) exited `0` with 11 passes
each and zero live descendants at exit. O1 could not start. Without a stalled process tree, the
evidence cannot distinguish the sandbox, an interaction or a held pipe as causes of the original
hang. The [TEMP STATE](#temp-state) checks exclude temp-filesystem exhaustion for the measured
runs only.

## PATH STABILITY

At the audited HEAD the suite is still at its flat path. Its basename is mapped to `gardeners`
in the [committed placement table](../../scripts/test-placement/test-folders.tsv#L3145). The
[rollout decisions](../../plan/seeds/test-restructure-2026-10-16/decisions.md) specify pure moves
by folder, with paths touched by open PRs deferred. The flat path therefore will not survive
this file's move. Locate the basename on the fix's base and expect
`test/gardeners/the-flow-gardener-files-a-remedy-for-the-costliest-unowned-blocker.test.ts` after
the move. The W1-T9832 guard passes the literal flat path to Node, so the move needs to account
for that caller as well.

## SUCCESSOR FILING

No code fix is supported by the measured runs. If this file stalls again, capture that bounded
run and one authorized out-of-sandbox run on the same SHA, with matched runner flags and cache
state. Record the last callback, process tree and open pipe endpoints before termination.
Scope a fix only to the wait or child identified by that comparison using the path at the fix's
base. This audit changes documentation and its generated index.
