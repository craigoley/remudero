# W1-T7755 owner-comment forwarding test on this host

Task W1-T19096. Cause: **fixture defect**. The test does not keep its `gh` read pacing to itself. Its
reads wait behind whatever the host's other processes stamp in the shared pacing file, inside a 15 s
real-time admission budget. The worker sandbox makes this worse.

**One exclusion is not confirmed.** The sandbox is set aside on runs made inside it. The test filter was
not run outside a sandbox, so that part of the verdict waits for the host check under Cause.

The test under study is `W1-T7755: CLI owner comment forwarding preserves current-head checks and
ordinary effects` in `test/close-and-escalate-external-prs.test.ts`. The failure depends on host
traffic, so a run in a quiet window can pass: a pre-PR reviewer reported both tests of the command
below passing at `b98ee43a0e` in its own sandbox.

Measured 2026-12-26, 08:18 to 08:52 UTC, inside a worker's Bash sandbox. Host `727f50987cdb`, load
average 27 to 50, Node v24.24.0.

- **This head:** `b98ee43a0e`, which adds only this record and its index entry to `0caa73fe9d`.
- **`origin/main`:** `c76efd624e` when measured. `main` has moved since, to `cbf3a613c2` at the last
  check, with no change to the test, its `gh` shim, `test/setup`, `action-executor.ts`,
  `contributor-admission.ts` or `github-transport.ts`.

## Reproduction

```sh
node --import tsx --import ./test/setup/tmp-hygiene.ts --test \
  --test-name-pattern='W1-T7755: (CLI owner comment|a fresh existing owner)' \
  test/close-and-escalate-external-prs.test.ts
```

In the sandbox as it stands, this failed every time it was run here: 6 of 6 runs at `b98ee43a0e` and 3
of 3 at `c76efd624e`. The usual assertion is `1 !== 2` at line 486, the count of owner-comment reads.
The test loops over `review`, `dep-review` and `fix` and stops at the first failure, so this command
reports only `review`.

To get each caller leg's own first failure, a scratch copy of the test ran one leg per test case and
printed the disposition row. The copy was not committed and the real test was not edited. Line 485
(the ordinary effect was reached) passed in every leg. Every leg's disposition row read
`owner-action`, `attempt-bound-reached`, written 15.0 to 15.1 s after the leg started.

| sha | leg | comment reads | first failing assertion |
| --- | --- | --- | --- |
| `b98ee43a0e` (head) | `review` | 1 | line 486, `1 !== 2` |
| `b98ee43a0e` (head) | `dep-review` | 1 | line 486, `1 !== 2` |
| `b98ee43a0e` (head) | `fix` | 0 | line 486, `0 !== 2` |
| `c76efd624e` (main) | `review` | 1 | line 486, `1 !== 2` |
| `c76efd624e` (main) | `dep-review` | 1 | line 486, `1 !== 2` |
| `c76efd624e` (main) | `fix` | 2 | line 490, `ENOENT` reading the `0.json` receipt |

The failing line moves with how far the leg got before the 15 s bound. At line 490 both comment reads
had started, but the adoption was never committed.

The two comment reads come from the disposition observer, not from the `contributorAdmission` port
that each leg replaces with a no-op. `observeAdmissionDisposition` is called at
`src/cli/commands/review.ts:4822`, `src/run-task.ts:12034` (`dep-review`) and
`src/cli/commands/fix.ts:9099`. It reaches the reads at `src/lib/action-executor.ts:385` and `:397`,
under the bound computed at `:340`.

The earlier sighting, in run `W1-T15751-1798215271424`, records `1 !== 2` with main's `fix.ts`. Its
ledger rows do not name a caller leg or a line.

## Positive controls

All on host `727f50987cdb`.

| control | at `c76efd624e` (main) | at `b98ee43a0e` (head) |
| --- | --- | --- |
| sibling test, in the same invocation as the failure | passed | passed |
| `git rev-parse HEAD` inside the sandbox | exit 0 | exit 0 |
| `git rev-parse` of `HEAD` outside the sandbox | succeeded, 08:28:54 | succeeded, 08:14:15 |

- **Sibling test.** `W1-T7755: a fresh existing owner comment is adoptable on the first observation`.
  It injects its reader, so it controls the adoption logic and says nothing about the `gh` transport.
- **Outside the sandbox.** A worker cannot leave its sandbox, so these two runs are the harness's own,
  read from the host ledger.
  - `daemon.boot` at 08:28:54.602Z carries `head_sha` `c76efd624e`. It is the output of
    `git -C <the daemon's checkout> rev-parse HEAD` (`src/cli/commands/daemon.ts:2011`).
  - `implement.preopen_gate` at 08:14:15.436Z, run `W1-T19096-1798270676201`, carries `head`
    `b98ee43a0e`. It is the output of `git rev-parse HEAD^{tree} HEAD` in this worktree
    (`pushGateKeySteps`, `src/lib/git-push.ts`, through `hostWorktreeGitAsync`).

## Cause

**Fixture defect.** The test gives each leg its own temp root and `gh` shim, but not its own pacing
directory. `ghReadCadenceStampPath` therefore resolves to the host's, here
`/home/node/.cache/remudero`. Each paced read can wait up to 1.5 s behind another process's stamp, and
each leg makes 12 reads. `test/setup/tmp-hygiene.ts` zeroes that gap only under coverage.

Results by what the test could see:

| pacing directory | the host's live stamps | passed |
| --- | --- | --- |
| own, writable and empty | not seen | 6 of 6 legs, under 0.7 s each |
| own, read-only (`chmod 555`) | not seen | 6 of 6 legs, 12.7 to 14.1 s each |
| writable copy of the host's | seen | 10 of 18 legs; 4 of 5 whole runs |
| the host's, read-only (the sandbox) | seen | 0 of 6 legs; 0 of 9 whole runs |

No leg failed without the host's stamps. Every failed leg with a writable directory read
`attempt-bound-reached`, the same row as in the sandbox.

**How the writable copy was made.** An unsandboxed process could not be started, so a loop stood in for
one. Every 50 ms it copied the live `gh-last-read` mtime, when newer, to a private writable directory
(`RMD_GH_CACHE_HOME`), and held a lock there while the live lock existed. The unmodified test
alternated between the real directory and the copy in one window, 08:38 to 08:45:

| sha | real directory, read-only | writable copy |
| --- | --- | --- |
| `b98ee43a0e` | failed, failed, failed | passed, passed, passed |
| `c76efd624e` | failed, failed | passed, **failed** |

The live file took 33 to 92 new stamps during a run of 21 to 53 s.

**Why the sandbox still fails more often.** It shows the host's directory read-only. `tryGhCadenceLock`
(`src/lib/github-transport.ts`) treats that error like a held lock and waits 1 s
(`GH_CADENCE_LOCK_MAX_WAIT_MS`) before reading without it. Ten paced reads against a read-only
directory took 10.2 s, so one leg spends about 12 of its 15 s before any gap.

What rules out the other two answers:

- **Sandbox: argued against, not ruled out.** Its read-only directory alone did not fail a leg. With a
  writable directory the test still failed while the host's stamps reached it. `git` and the `gh` shim
  work inside it. All of these runs were inside the sandbox.
- **Real defect on main: ruled out for this failure.** At `c76efd624e` all three legs read the comment
  twice and adopt it when the reads fit the budget. No `gh` call was left unrouted: each passing leg's
  12 calls were `api ... -i` reads of the repository, pull 42 and comment 9, which the three shim
  routes answer.

The `review` leg also pairs a real `git rev-parse HEAD` with a `reviewerCodeFreshness` answer fixed at
forty `a`s. That is not this defect: it is the reviewer's own code sha, not the pull request head, and
the unchanged values pass wherever the reads fit the budget.

**Limits.** The writable copy is an approximation: other readers never saw the test's own stamps, so
they did not take turns with it. Two earlier trials with a loop stamping every 0.5 s passed 6 of 6 legs
each, so evenly spaced artificial stamps do not reproduce what live traffic does.

**Not run: the filter outside a sandbox.** A worker session cannot leave its sandbox. The live ledger
and its 573 archives were searched for this file. The daemon runs of it found there are whole-file runs
at other commits, dated 2026-10-30 and 2026-11-19, so they decide nothing here.

**Host check that would settle it.** On the host, outside any sandbox, at `b98ee43a0e` or `c76efd624e`,
with the cache variables the daemon uses:

```sh
stamp="${RMD_GH_CACHE_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}}/remudero/gh-last-read"
for run in 1 2 3 4 5 6 7 8 9 10; do
  stat -c %y "$stamp"
  node --import tsx --import ./test/setup/tmp-hygiene.ts --test \
    --test-name-pattern='W1-T7755: (CLI owner comment|a fresh existing owner)' \
    test/close-and-escalate-external-prs.test.ts 2>&1 | grep -E '^ℹ (pass|fail)|!=='
done
```

- Any run failing on the comment count or the receipt confirms the fixture defect: it fails with no
  sandbox.
- Ten passing runs, with the stamp time moving between them, would overturn this verdict. The read-only
  directory would then be the cause, and the fix an operator action on the sandbox.
- Runs where the stamp time does not move show nothing either way.

## Remedy proposal

A separate test-fixture task. No test is skipped, relaxed or edited in this one.

**Title:** The owner-comment forwarding test keeps its gh read pacing to itself.

**Change:** in `test/close-and-escalate-external-prs.test.ts`, point `RMD_GH_CACHE_HOME` at a directory
under each leg's temp root, and restore it afterwards. No assertion changes. The test's `gh` is a shim
that never reaches GitHub, so there is no host budget for it to respect.

**Proof, which fails on main today:**

```
grep: RMD_GH_CACHE_HOME in test/close-and-escalate-external-prs.test.ts
```

`grep -arn -- 'RMD_GH_CACHE_HOME' test/close-and-escalate-external-prs.test.ts` exits 1 with no match
at this head, and `git grep` finds none on `origin/main`. The text proves only that the variable is
named. The behaviour check is the command under Reproduction, run inside a worker sandbox while the
host is reading GitHub, reporting two passes. The private directory used here gave 6 of 6 legs. File
this task after the host check above.

**Not part of this remedy:** the 1 s wait on a read-only directory, and whether production reaches the
15 s bound while pacing. Both concern shipped code and need their own tasks.
