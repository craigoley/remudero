# Sealed-landing gardener final-test stall audit

The final-test stall did not recur in eight matched runs, and its historical cause remains undetermined.
The isolated and whole-file runs used a 120-second bound. Several 30-second
probes expired before the final callback. The trace records callback entry
separately from the last result printed in TAP.

## ORIGIN MAIN COMPARISON

Measurements began on 2026-12-20 UTC. The incident report identifies the proposal
as [PR #22720](https://github.com/craigoley/remudero/pull/22720) at
`a4d0fef6465dd1d34f31bf1d5e5dbfffca172320`. The PR metadata and local Git
object confirm that head. The captured `refs/remotes/origin/main` and the audit
checkout's starting `HEAD` both resolved to
`731483aecaea9031420e67c0fb7fda3047a86c51`. A read of the remote
`refs/heads/main` at 19:21 UTC returned the same SHA. The proposal and captured
main were 1 and 245 commits apart, respectively, by
`git rev-list --left-right --count <proposal>...<main>`. The captured main is a
December 20 comparison point. The recovered December 17 report excerpt gives
no SHA for its local main run.

`git show <sha>:<suite>` and a count of top-level `test(` declarations verified
13 tests at each SHA. The suite blob at both was
`d62ac6ff5382fcecaac52dd6f6f2bf6206853d9e`. The final callback,
“a shared Ops landing is read in Ops and the papercut garden cannot close it,”
begins at line 494. Its first action is `world(t)`. That helper creates a bare
local origin, seeds it through a clone, and makes another clone for the test.
The fixture's synchronous Git calls go through `execFileSync`. Later, the
callback installs a shell fixture that answers the Ops PR read and records its
arguments for the assertions. [Suite at the proposal head](https://github.com/craigoley/remudero/blob/a4d0fef6465dd1d34f31bf1d5e5dbfffca172320/test/gardeners/a-gardener-that-files-a-new-task-reserves-its-id-for-the-sealed-landing.test.ts#L494),
[Git fixture helper](https://github.com/craigoley/remudero/blob/a4d0fef6465dd1d34f31bf1d5e5dbfffca172320/test/helpers/git-repo.ts#L107)

### Sandbox and runner

Both trees were exported with `git archive <sha> | tar -xf - -C <scratch-tree>`
and pointed at the same installed dependency directory. The worker used Linux
x86_64, Node `v24.24.0`, Git `2.39.5`, tsx `4.23.15`, and esbuild
`0.28.2`. The installed tsx and esbuild versions match both lockfiles. Each run
used a fresh private `TMPDIR`, `GIT_CONFIG_GLOBAL=/dev/null`, and
`GIT_CONFIG_SYSTEM=/dev/null`. The normal `tmp-hygiene.ts` preload provided
test containment. Fixture Git writes were confined to temporary repositories.
The exports have no `.git` metadata, so checkout discovery uses its install-root
fallback. This gives both snapshots the same condition and limits inference
about behavior that depends on a linked checkout's Git metadata.

From each export, the isolated command had the following shape. The whole-file
command omitted the two `--test-name-pattern` arguments. One runner ran at a
time. The file's existence was checked before each invocation.

```sh
suite=test/gardeners/a-gardener-that-files-a-new-task-reserves-its-id-for-the-sealed-landing.test.ts
title='a shared Ops landing is read in Ops and the papercut garden cannot close it'
ls -l "$suite"
TMPDIR="$run_tmp" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  GARDEN_AUDIT_TRACE="$run_trace" GARDEN_AUDIT_TARGET="${suite##*/}" \
  node --test --test-concurrency=1 --test-reporter=tap \
  --require "$scratch/trace.cjs" --import tsx --import ./test/setup/tmp-hygiene.ts \
  --test-name-pattern "^$title$" "$suite"
```

The supervisor cleared inherited `NODE_OPTIONS`, `NODE_V8_COVERAGE`,
`NODE_COMPILE_CACHE`, `TSX_DISABLE_CACHE`, `TSX_TSCONFIG_PATH`,
`RMD_SELF_SYNC_DONE`, and `RMD_READ_MAP_DIR`. Cold runs started with an empty
tsx disk cache. Warm runs copied only the preceding cold run's
`$TMPDIR/tsx-<uid>` directory into a fresh `TMPDIR` for the same tree and
selection. The cache file counts below verify the starting and ending states.
OS page cache and host load were uncontrolled.

The temporary CommonJS preload matched the test file by basename. It wrapped
the file's named `node:test` callback and propagated the wrapper to the ESM
binding via `syncBuiltinESMExports()`. It logged entry before invoking the
original callback and return or throw when the callback settled. It used
synchronous file appends and monotonic timestamps. It also recorded entry and
return or throw around `execFileSync`, `execSync`, and `spawnSync`, and
launch and close around `ChildProcess.prototype.spawn`. Async child PIDs and
exit codes came from the ChildProcess object. Synchronous call records can be
paired even when their API does not return a child PID.

A Python supervisor started Node in a private process group with
`subprocess.Popen(..., start_new_session=True)`, redirected stdout and stderr
to a per-run TAP log, and sampled PID, PPID, command, state, and wait channel
from `/proc/<pid>/{stat,wchan}` at approximately 25 ms intervals. A process
that lasted less than the sampling interval could be missed by `/proc`.
The supervisor waited for the runner exit and group drain. At a deadline it
captured the group, sent group-wide SIGTERM, then used SIGKILL for any
survivors after up to 0.5 seconds waiting for the runner. Exit status after
deadline enforcement is separate from TAP completion.

### Matched 120-second runs

The isolated selection emitted the exact final test title as `ok 1` with
`# tests 1`, `# pass 1`, and `# fail 0`. The callback trace also recorded
exactly one entry of that title per isolated run. The callback time below is
entry to settlement. TAP time is Node's reported overall `# duration_ms`.

| Tree | Cache and file count before → after | Wall time | TAP time | TAP tests/pass/fail | Runner → file PID | Final callback time |
| --- | --- | ---: | ---: | --- | --- | ---: |
| PR #22720, isolated | Cold, 0 → 860 | 24.486 s | 23,995.579 ms | 1/1/0 | 3 → 10 | 972.29 ms |
| PR #22720, isolated | Warm, 860 → 860 | 14.295 s | 14,121.907 ms | 1/1/0 | 65 → 72 | 1,113.46 ms |
| Captured main, isolated | Cold, 0 → 867 | 40.195 s | 40,050.225 ms | 1/1/0 | 110 → 117 | 514.15 ms |
| Captured main, isolated | Warm, 867 → 867 | 3.457 s | 3,322.558 ms | 1/1/0 | 171 → 178 | 273.56 ms |
| PR #22720, whole file | Cold, 0 → 865 | 47.849 s | 47,761.293 ms | 13/13/0 | 216 → 223 | 417.15 ms |
| PR #22720, whole file | Warm, 865 → 866 | 24.430 s | 24,244.861 ms | 13/13/0 | 1804 → 1811 | 313.28 ms |
| Captured main, whole file | Cold, 0 → 872 | 47.594 s | 47,371.714 ms | 13/13/0 | 3380 → 3387 | 413.45 ms |
| Captured main, whole file | Warm, 872 → 873 | 33.928 s | 33,811.178 ms | 13/13/0 | 4966 → 4973 | 708.22 ms |

All eight runs exited 0 with `# suites 0`, `# cancelled 0`, `# skipped 0`,
and `# todo 0`. In all four whole-file runs, 13 callbacks entered and
returned. The final callback was the named Ops test and TAP recorded it as
`ok 13`. Its first synchronous Git call, the fixture init, and the seven
subsequent fixture Git calls returned 0 each time. The Ops shim closed with
code 0 as child PIDs 1802, 3378, 4964, and 6541, respectively, in whole-file
table order. Every traced synchronous call had a return or throw, every
traced asynchronous launch had a close, and the sampled process groups were
empty at completion.

The isolated cold proposal trace recorded the first fixture `git init`
0.74 ms after callback entry and its successful return at 25.39 ms.
The file child later spawned the Ops shim as PID 63, which closed with
code 0 at 951.98 ms, before callback return at 972.29 ms. The corresponding
cold main trace recorded fixture Git entry at 0.77 ms and return at
29.56 ms. The shim was PID 169, closing at 503.56 ms, before callback return
at 514.15 ms. Both shim calls were `gh api repos/acme/private-ops/pulls/901`.
All eight synchronous fixture Git calls returned in each isolated run.
Two later synchronous Git probes of the archive root failed promptly with
statuses 1 and 128 on each tree. The archive discovery fallback let the
callback continue to the shim.

The cold main isolated callback started 39.346 s after the runner's first
trace record. The warm callback started after 2.958 s. This shows where the
extra elapsed time occurred in those samples. A cold run creating cache
entries and a warm run reusing them do not, by themselves, quantify how
much elapsed time tsx or host contention contributed. An earlier cold
isolated run on the same main export passed in 18.567 s, compared with
40.195 s in the matched series.

The captured main linked checkout also completed the cold whole-file run
under the same 120-second bound with the trace preload omitted. It exited 0
in 51.146 s with `ok 13` for the named final test, `# tests 13`,
`# pass 13`, `# fail 0`, and `# duration_ms 51007.35287`. The process
group drained. That run exercised the checkout with its Git metadata
and provided a TAP completion observation independent of callback wrapping.

### Short-deadline probes

The 30-second probes showed why a deadline without a callback trace is
ambiguous. The early-head probes used the final head of [PR #21584](https://github.com/craigoley/remudero/pull/21584)
(`b3ff6eac6e9d090576d61aea464caf095311b83b`), which introduced the test.
The incident proposal identified by the task record is the later PR #22720.

| Tree and selection | Cache | Wall time | TAP and callback evidence at expiry |
| --- | --- | ---: | --- |
| Captured main export, whole file | Cold | 30.047 s | No `# tests` summary and zero callback entries. Runner 1597 → file child 1604 → esbuild 1613. Both child main threads sampled in `futex_do_wait`. The tsx cache contained 744 files at expiry. |
| Captured main export, whole file | Seeded with the cut-off cold cache | 30.207 s | No `# tests` summary and zero callback entries. Runner 1629 → file child 1636 → esbuild 1645, with those child main threads again in `futex_do_wait`. The cache still contained 744 files. |
| Earlier PR #21584 head, whole file | Cold | 30.045 s | No `# tests` summary. The last callback entered was W1-T12222 criterion 5. File child 167 was in `anon_pipe_read` with an outstanding synchronous `git config --get remote.origin.url` call and a runnable Git child 551. |
| Earlier PR #21584 head, whole file | Warm | 30.033 s | No `# tests` summary. The last callback entered was W1-T12222 criterion 8. File child 559 had returned from all its synchronous calls and had an outstanding asynchronous Git fetch, with live Git → shell → Git upload-pack descendants. |
| Captured main linked checkout, whole file without the trace preload | Cold | 30.065 s | No `# tests` summary. The last completed TAP case printed was `ok 8`. Callback entry was unmeasured. The file child was sampled in `anon_pipe_read`. |

Every cutoff was initiated by the supervisor. Some immediate post-signal
snapshots still showed zombies, with no live members of those groups.
The earlier PR #21584 head's
isolated final test completed both cold and warm with `# tests 1`,
`# pass 1`, and `# fail 0`, in 9.471 s and 3.057 s. A cold isolated test in
the captured main linked checkout without the trace preload also completed
with those counts in 22.321 s. Wall times include startup and process
teardown. The different states at the short deadline warranted a wider
bounded comparison of PR #22720 and captured main.

## POSITIVE CONTROL

The same trace and supervisor ran a scratch `block.test.mjs` from the
captured main export with the exact name pattern
`^known synchronous child block$`, a cold cache, and a five-second deadline.
The test was deliberately blocked in a 120-second synchronous child.

```js
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('known synchronous child block', () => {
  execFileSync('/usr/bin/sleep', ['120']);
});
```

The trace linked runner PID 1660 to file child PID 1667. At 3.136 s from the
runner's first trace event, the file child logged callback entry followed
0.21 ms later by `sync-enter` for `/usr/bin/sleep 120`. At the deadline,
`/proc` showed sleep PID 1689 with PPID 1667, state `S`, and wait channel
`hrtimer_nanosleep`. The trace had neither a synchronous return nor a
callback return. Node printed `# Interrupted while running` with no
`# tests` summary. The runner exited with status 1 at 5.073 s and the process
group was empty. Callback entry, the unmatched synchronous call, and the
independently sampled child identified the block even though TAP emitted no
test result.

## FINAL TEST CLASSIFICATION

| Proposed explanation | Classification | Evidence and scope |
| --- | --- | --- |
| A short external deadline can interrupt the suite before the final test starts | RULED IN | The 30-second main export probes had zero callback entries, and the earlier PR head's whole-file probes stopped in earlier callbacks. The captured main cold isolated test in the wider comparison took 39.346 s just to enter the selected callback. |
| A synchronous Git fixture child blocks the final callback on the measured trees | RULED OUT | In all eight completed comparisons, each final callback's fixture calls returned and the callback settled within 1.114 s. The positive control distinguishes that sequence from an entered callback with an outstanding synchronous child at expiry. |
| The Ops shim or an unclosed descendant prevents the measured runs from finishing | RULED OUT | The selected Ops shim exited 0 in all eight, each runner completed its TAP summary, and the supervised group drained. The measured path used the local fixture to answer the PR read. |
| Earlier tests cause a persistent order-dependent final-test stall on either tree | RULED OUT | The isolated runs recorded `ok 1` for the final test, and both cache states on each tree recorded `ok 13` in file order. This conclusion covers the measured runs. |
| Selection matched zero tests and a file-level wrapper was mistaken for success | RULED OUT | The exact callback name was recorded once in each isolated trace and the same name appeared in `ok 1` with a full TAP summary. |
| The December 17 stall came from loader/cache contention, a Git or shim child, test order, or a particular host limit | NOT DETERMINABLE | The reported final-test stall did not recur. A wait-channel sample during a short run locates the sampled process, and cache counts establish initial cache state. The original runner deadline, environment, last callback entry, and descendant snapshot are still missing. |

A successor investigation can start by recovering the December 17 runner
invocation, pinned main SHA, deadline, TAP, and any available process evidence.
With those inputs, replay the exact invocation on each recovered revision
once, then repeat with the callback and process trace, with a 120-second
outer cap on each run. Capture the last callback entered and the process
group before signalling. Stop after the four trials or the first captured
stall. If the original invocation or main SHA remains unavailable, keep
attribution of the historical stall undetermined.
