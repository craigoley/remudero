# W1-T14786 fresh sandbox validation

The fixed file set comes from the stored acceptance block and the
`DRIFTING` and `WHOLE_GROUPS` declarations in the pull request's final head,
`872e2c9bf8bc051190b73a63c26b8669030fabed`. The 15 paths and exact pinned
titles match the checked-in `DRIFTING` declaration at
`9f80cd58c313ffc76a624190684399961007606b`, the revision measured here.
All 15 paths were checked on disk before invocation. The measured revision
was the worker checkout's `origin/main` at the start of the run.
[PR #20913](https://github.com/craigoley/remudero/pull/20913)

The run used the newly provisioned managed Linux x86-64 worktree on
2026-12-21 UTC, Node v24.24.0, Bash 5.2 with `mapfile`, and the existing
linked dependencies. It used a fresh private home, XDG directories, test
slot directory and temporary root. The clock pin made a fresh `TMPDIR`
for each shifted suite or shard. A TCP server bound to `127.0.0.1` on a
kernel-selected port and transferred data to a loopback client under
the same CPU affinity as the proofs. A separate Unix-domain socket
listen in the private temporary root returned `EPERM`.

## Commands

The five stored unit-test proof titles were replayed against
`test/infra/the-fifteen-clock-drift-suites-pass-a-seven-day-shift.test.ts`
using the repository's Node/tsx/TAP invocation. Each proof ran in sequence.
`taskset -c 0` made one CPU visible to the test's host-slot mechanism,
so at most one shifted suite child held a slot at once. A temporary
preload observed the child command, exit and TAP output. Elapsed times
use the monotonic clock.

```sh
taskset -c 0 node --test --test-reporter=tap --import tsx \
  --import ./test/setup/tmp-hygiene.ts --test-name-pattern="$title" \
  test/infra/the-fifteen-clock-drift-suites-pass-a-seven-day-shift.test.ts
grep -arn -- '"driftCeiling": 11' scripts/clock-sweep-baseline.json
```

The unit-test replay used a private `TMPDIR`, a 180 s wall-clock limit per
proof, and `NODE_OPTIONS=--require=<temporary observer>` to capture child
results. These are timings for a serial replay in the worker sandbox.

The clock pin derives its child commands from `runShiftedNow`,
`DRIFTING` and `WHOLE_SPLITS` in the same test file. For every row below,
substitute its path for `$file` in this command. Node receives each
pattern as its own argument.

```sh
TMPDIR="$private_child_tmp" FK_SHIFT_DAYS="$days" \
  node --test --test-reporter=tap "${filters[@]}" --import tsx \
  --import "$repo/test/setup/tmp-hygiene.ts" \
  --import "$repo/scripts/clock-shift.mjs" "$file"
```

- At +7 days, the filters are one anchored, regex-escaped
  `--test-name-pattern=^…$` for each literal title in that file's
  `DRIFTING` entry, including its `bash4` titles on this host.
- At +400 days, an unsplit file runs with an empty filter array. A split
  file runs once for each `--test-name-pattern` in `WHOLE_SPLITS` and
  once with a `--test-skip-pattern` for every one of those patterns.
  The latter command covers the remainder of that file.

The sweep's discovery check found 13 runnable candidates in the fixed
set. The no-scope light-pass and idle light-pass files had no date
literal and were the two expected departures from discovery. Both
remain in the fixed whole-suite inventory.

## Results

```text
fresh-sandbox-validation: files=15; incomplete=12; proof_incomplete=5
```

`incomplete` counts file rows with at least one incomplete check.
Three files passed both recorded checks. Twelve had an incomplete
check, including five with a completed failing check or shard.
`proof_incomplete` counts stored proof commands that ended without a
complete result. Of 39 expected child commands, 36 returned a terminal
receipt, including controlled deadlines.

TAP counts are tests/pass/fail. Split-file timings sum the observed
child durations and totals. A check is incomplete if its process stopped
before completion, its TAP totals were absent, or the summary lacked
evidence that any selected test ran. A completed failing child counts
as a failure. A split file passes when all expected children pass,
each runs a real test and no top-level test ran in more than one shard.

Child commands missing a terminal receipt after a proof interruption
were scheduled as individual runs using the same shift and filters,
private temporary directories. These direct runs used normal CPU
affinity and ran one at a time. The initial direct session used a 120 s
deadline per command. After the session dropped, shorter batches used
a 30 s deadline per command. For repeated child commands, the table
uses a receipt with terminal TAP totals when available and favors the
direct measurement when both have totals. An individual child receipt
cannot complete the parent proof.

| File | +7 days, exact titles | +400 days, whole suite | Whole-suite proof group | TCP loopback |
| --- | --- | --- | --- | --- |
| `test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts` | INCOMPLETE (0/1 complete), 30.24 s, no TAP totals | FAIL (3/3 complete), 175.66 s, 6/5/1 | 2 | Available |
| `test/inbox/a-triage-outcome-that-files-no-task-lands-through-the-feedback-landing.test.ts` | INCOMPLETE (0/1 complete), 30.04 s, no TAP totals | FAIL (3/3 complete), 126.91 s, 10/5/5 | 2 | Available |
| `test/daemon/a-paused-instance-says-when-it-has-drained.test.ts` | INCOMPLETE (0/1 complete), 30.19 s, no TAP totals | INCOMPLETE (0/1 complete), 120.05 s, no TAP totals | 4 | Available |
| `test/console-api/serve/product-routes.test.ts` | INCOMPLETE (0/1 complete), time unavailable, no TAP totals | INCOMPLETE (0/2 complete), time unavailable, no TAP totals | 3 | Available |
| `test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts` | INCOMPLETE (0/1 complete), 30.02 s, no TAP totals | INCOMPLETE (0/1 complete), 30.12 s, no TAP totals | 3 | Available |
| `test/sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails.test.ts` | FAIL (1/1 complete), 97.31 s, 1/0/1 | INCOMPLETE (0/1 complete), 30.13 s, no TAP totals | 3 | Available |
| `test/sweep/an-idle-light-pass-decides-from-the-tick-reads-open-pr-views.test.ts` | INCOMPLETE (0/1 complete), 30.07 s, no TAP totals | PASS (1/1 complete), 23.55 s, 8/8/0 | 4 | Available |
| `test/dispatch/product-plan-operation.test.ts` | FAIL (1/1 complete), 38.12 s, 3/0/3 | INCOMPLETE (4/5 complete, includes failures), 196.86 s, 34/4/30 | 1 | Available |
| `test/daemon/a-worktree-janitor-reports-what-it-would-retire.test.ts` | PASS (1/1 complete), 20.94 s, 1/1/0 | INCOMPLETE (0/1 complete), 30.12 s, no TAP totals | 4 | Available |
| `test/github/every-mac-session-reads-github-through-one-broker.test.ts` | INCOMPLETE (0/1 complete), 30.02 s, no TAP totals | FAIL (1/1 complete), 22.28 s, 28/20/8 | 4 | Available |
| `test/sweep/the-sweep-effects-read-terminal-heads-from-the-slice-store.test.ts` | PASS (1/1 complete), 18.78 s, 3/3/0 | INCOMPLETE (0/1 complete), 30.08 s, no TAP totals | 3 | Available |
| `test/expiring-fixture-census.test.ts` | PASS (1/1 complete), 19.34 s, 1/1/0 | INCOMPLETE (0/1 complete), 30.03 s, no TAP totals | 3 | Available |
| `test/ci/coverage/the-live-coverage-flip-requires-a-fresh-nightly-floor.test.ts` | PASS (1/1 complete), 14.18 s, 8/8/0 | PASS (1/1 complete), 10.16 s, 24/24/0 | 2 | Available |
| `test/daemon/repository-maintenance-escalation-heals-itself.test.ts` | PASS (1/1 complete), 6.60 s, 1/1/0 | PASS (1/1 complete), 5.27 s, 14/14/0 | 2 | Available |
| `test/deploy/preserve-retire-keep-declarations-hold-every-action.test.ts` | PASS (1/1 complete), 4.94 s, 1/1/0 | PASS (1/1 complete), 6.21 s, 11/11/0 | 2 | Available |

### Stored proof checks

| Stored title or guard | Exit | Elapsed | TAP tests/pass/fail | Result |
| --- | ---: | ---: | --- | --- |
| `W1-T14786 the fifteen clock drift suites pass under a seven day clock shift` | 1 (deadline) | 180.13 s | no TAP totals | INCOMPLETE |
| `W1-T14786 the whole-suite clock sweep group 1 of 4 shows no new drift` | 1 (deadline) | 180.13 s | no TAP totals | INCOMPLETE |
| `W1-T14786 the whole-suite clock sweep group 2 of 4 shows no new drift` | 1 (deadline) | 180.04 s | no TAP totals | INCOMPLETE |
| `W1-T14786 the whole-suite clock sweep group 3 of 4 shows no new drift` | unavailable | unavailable | no TAP totals | INCOMPLETE |
| `W1-T14786 the whole-suite clock sweep group 4 of 4 shows no new drift` | 1 (deadline) | 180.12 s | no TAP totals | INCOMPLETE |
| `"driftCeiling": 11` in `scripts/clock-sweep-baseline.json` | 0 | 0.04 s | n/a (grep) | PASS |

The grep guard returned the single match on line 6. The timed-out
proof commands never emitted final TAP totals. The command session
also dropped twice during group 3 before a terminal receipt, so the
elapsed time of those attempts is unavailable.

### Split whole-suite commands

The filters below are appended to the shared +400-day invocation for
each file. A value described as having a trailing space includes that
space inside the argument.

| File | Filter for +400-day child | Execution | Exit | Elapsed | TAP tests/pass/fail | Result |
| --- | --- | --- | ---: | ---: | --- | --- |
| `test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts` | `--test-name-pattern=^W1-T13831 criterion 3:` + one trailing space | group2 | 1 | 91.20 s | 1/0/1 | FAIL |
| `test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts` | `--test-name-pattern=^W1-T13831 criterion 5:` + one trailing space | direct | 0 | 42.75 s | 1/1/0 | PASS |
| `test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts` | `--test-skip-pattern=^W1-T13831 criterion 3:` + one trailing space, `--test-skip-pattern=^W1-T13831 criterion 5:` + one trailing space | direct | 0 | 41.70 s | 4/4/0 | PASS |
| `test/inbox/a-triage-outcome-that-files-no-task-lands-through-the-feedback-landing.test.ts` | `--test-name-pattern=^W1-T12790` + one trailing space | direct | 0 | 85.80 s | 4/4/0 | PASS |
| `test/inbox/a-triage-outcome-that-files-no-task-lands-through-the-feedback-landing.test.ts` | `--test-name-pattern=^W1-T12198 criterion 2:` + one trailing space | group2 | 1 | 22.13 s | 1/0/1 | FAIL |
| `test/inbox/a-triage-outcome-that-files-no-task-lands-through-the-feedback-landing.test.ts` | `--test-skip-pattern=^W1-T12790` + one trailing space, `--test-skip-pattern=^W1-T12198 criterion 2:` + one trailing space | group2 | 1 | 18.97 s | 5/1/4 | FAIL |
| `test/console-api/serve/product-routes.test.ts` | `--test-name-pattern=^served product planning` + one trailing space | Interrupted | unavailable | unavailable | no TAP totals | INCOMPLETE |
| `test/console-api/serve/product-routes.test.ts` | `--test-skip-pattern=^served product planning` + one trailing space | Unattempted | unavailable | unavailable | no TAP totals | INCOMPLETE |
| `test/dispatch/product-plan-operation.test.ts` | `--test-name-pattern=^W1-T10823: an?` + one trailing space | group1 | 1 | 50.22 s | 10/3/7 | FAIL |
| `test/dispatch/product-plan-operation.test.ts` | `--test-name-pattern=^W1-T10823: (?!an? )` | group1 | 1 | 31.37 s | 9/1/8 | FAIL |
| `test/dispatch/product-plan-operation.test.ts` | `--test-name-pattern=^W1-T13875: a` + one trailing space | direct | 1 (deadline) | 30.07 s | no TAP totals | INCOMPLETE |
| `test/dispatch/product-plan-operation.test.ts` | `--test-name-pattern=^W1-T13875(?!: a )` | group1 | 1 | 54.92 s | 10/0/10 | FAIL |
| `test/dispatch/product-plan-operation.test.ts` | `--test-skip-pattern=^W1-T10823: an?` + one trailing space, `--test-skip-pattern=^W1-T10823: (?!an? )`, `--test-skip-pattern=^W1-T13875: a` + one trailing space, `--test-skip-pattern=^W1-T13875(?!: a )` | group1 | 1 | 30.29 s | 5/0/5 | FAIL |

### Sandbox observations

- The dispatch suite's +7-day run completed with three assertion
  failures. The response reported `{"ok":false,"code":"unavailable"}`.
- The last-good-open-PR-list suite's +7-day run completed with one
  failure. Its configured GitHub shim emitted the fixture's HTTP 403,
  which surfaced as an unhandled rejection.
- The broker suite reported Unix socket listen errors with `EPERM` at
  +400 days. Its direct command had 28 tests with 8 failures in 22.28 s.
  The same child in group 4 had 28 tests with 9 failures in 120.43 s.
- The paused-instance whole-file run reached the 120 s individual
  deadline with assertions in the stream and no TAP totals.
- The managed command session dropped during both shifted
  `product-routes.test.ts` checks and on the group 3 attempts that
  started its +400-day child. Those invocations have no terminal TAP
  receipt. The separate IPv4 loopback bind and transfer succeeded.
