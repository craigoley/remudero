# W1-T7755 owner-comment forwarding test on this host

Task W1-T19096. Cause: **sandbox**. The worker sandbox shows the host's shared `gh` pacing directory
read-only. Each paced read then spends the 1 s lock bound, and reads that also wait behind another
process's stamp run past the admission budget of 15 s.

Measured 2026-12-26, 07:52 to 08:06 UTC, inside a worker's Bash sandbox. Host `727f50987cdb`, 8 CPUs,
load average 35 to 48, Node v24.24.0. `origin/main` was `c8e7970392`, this head `0caa73fe9d`.

The test under study is `W1-T7755: CLI owner comment forwarding preserves current-head checks and
ordinary effects` in `test/close-and-escalate-external-prs.test.ts`.

## Reproduction

```sh
node --import tsx --import ./test/setup/tmp-hygiene.ts --test \
  --test-name-pattern='W1-T7755: (CLI owner comment|a fresh existing owner)' \
  test/close-and-escalate-external-prs.test.ts
```

It fails at both shas: `1 !== 2` at line 486, the count of owner-comment reads. The test loops over
`review`, `dep-review` and `fix` and stops at the first failure, so this run reports only `review`.

To get each caller leg's own first failure, a scratch copy of the test ran one leg per test case and
printed the disposition row. The copy was not committed and the real test was not edited. Line 485
(the ordinary effect was reached) passed in every leg. Every leg's disposition row read
`owner-action`, `attempt-bound-reached`, written 15.0 s after the leg started.

| sha | leg | comment reads | first failing assertion |
| --- | --- | --- | --- |
| `c8e7970392` (main) | `review` | 1 | line 486, `1 !== 2` |
| `c8e7970392` (main) | `dep-review` | 2 | line 490, no `0.json` receipt to read |
| `c8e7970392` (main) | `fix` | 2 | line 490, no `0.json` receipt to read |
| `0caa73fe9d` (head) | `review` | 1 | line 486, `1 !== 2` |
| `0caa73fe9d` (head) | `dep-review` | 1 | line 486, `1 !== 2` |
| `0caa73fe9d` (head) | `fix` | 0 | line 486, `0 !== 2` |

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

- **Sibling test.** `W1-T7755: a fresh existing owner comment is adoptable on the first observation`
  passed at both shas, in the same invocation as the failure. It injects its reader, so it controls the
  adoption logic and says nothing about the `gh` transport.
- **`git rev-parse HEAD` inside the sandbox.** Exit 0 in this worktree (`0caa73fe9d`) and in the two
  scratch checkouts used for the per-leg runs, one at each sha. The worktree's `.git` is a file that
  points into the main checkout's gitdir, and that gitdir is readable.
- **`git rev-parse HEAD` outside the sandbox: not run.** A worker session cannot leave its sandbox. The
  nearest evidence is indirect: the worktree's `HEAD` reflog holds entries at 07:38:51 and 07:38:53,
  before the session's first command, resolving `0caa73fe9d`. They come from the harness's own git,
  taken here to run unsandboxed. To close this control, an operator runs
  `git -C <a worktree at this sha> rev-parse HEAD` on the host.
- **The directory is read-only here.** `mkdir` inside `/home/node/.cache/remudero` returned `EROFS`.
- **Other processes stamp it.** The mtime of `gh-last-read` there read 07:56:38.7, 41.3, 43.0, 47.2 and
  49.5 over twelve seconds, while this sandbox could not write it. Which processes wrote it was not
  identified.

## Cause

**Sandbox.** The mechanism has two parts, and the test fails only with both.

1. **Lock bound, from the read-only directory.** `tryGhCadenceLock` (`src/lib/github-transport.ts`)
   gets `EROFS` from `mkdirSync` of the lock and treats it like a held lock. It retries until
   `GH_CADENCE_LOCK_MAX_WAIT_MS` (1 s), then gives up and reads without a lock.
2. **Shared gap, from other processes.** The same directory holds their stamps, so a read also waits up
   to 1.5 s behind a newer one.

Each leg makes 12 reads. The lock bound alone costs 12 s of the 15 s budget.

The cadence step alone, ten calls to `applyGhReadCadenceAsync` 50 ms apart, at head:

| pacing directory | per read | ten reads |
| --- | --- | --- |
| shared, as the sandbox sees it | 1.0 to 2.4 s | 19.3 s |
| private, read-only, no other writer | 1.0 s | 10.2 s |
| private, writable, stamped by another loop every 0.5 s | 1.1 s once, then under 20 ms | 1.1 s |
| private, writable, no other writer | under 60 ms | 0.06 s |

The per-leg runs under each condition (private directories set with `RMD_GH_CACHE_HOME`; times are
until the adoption row):

| pacing directory | other writers | read gap | main legs passed | head legs passed |
| --- | --- | --- | --- | --- |
| shared, read-only | yes, live | default | 0 of 3 | 0 of 3 |
| private, read-only (`chmod 555`) | none | default | 3 of 3, 13.0 to 13.6 s | 3 of 3, 13.1 to 14.2 s |
| private, writable | every 0.5 s | default | 3 of 3, 0.7 to 13.7 s | 3 of 3, 2.2 to 14.2 s |
| private, writable | none | default | 3 of 3, 0.9 to 1.5 s | 3 of 3, 0.5 to 0.9 s |
| shared, read-only | yes, live | `RMD_GH_SHARED_READ_GAP_MS=0` | not run | 3 of 3, 13.0 to 13.4 s |

Other writers exist outside a sandbox too. With a writable directory they did not fail the test, even
stamping more often than was seen live. The read-only directory is the part only the sandbox adds. The
margin is thin: one `review` leg under the 0.5 s stamper took 14.2 s of 15 s.

What rules out the other two answers:

- **Fixture defect: ruled out.** The `review` leg does pair a real `git rev-parse HEAD` with a
  `reviewerCodeFreshness` answer fixed at forty `a`s. That is the reviewer's own code sha, not the pull
  request head, and the unchanged fixture passes wherever the reads fit the budget. `dep-review` and
  `fix` fail the same way and never call git.
- **Real defect on main: ruled out for this failure.** At `c8e7970392` all three legs read the comment
  twice and adopt it when the reads fit the budget. No `gh` call was left unrouted: each leg's 12 calls
  were `api ... -i` reads of the repository, pull 42 and comment 9, which the three shim routes answer.
- **Unreachable gitdir, the other sandbox route: ruled out.** `git rev-parse HEAD` works inside it.

Two facts make the test exposed to this, without being the cause. It reads the host's pacing state,
because `test/setup/tmp-hygiene.ts` zeroes the gap only under coverage. And the lock waits its full
second on an unwritable directory, although the `catch` beside it calls that case fail-open.

Not established here: a run of the test outside the sandbox on this host, and the hosted CI result for
either sha.

## Remedy proposal

A separate task. No test is skipped, relaxed or edited, here or there.

**Title:** A worker's sandbox can write the shared gh pacing directory.

**Operator decision first.** This widens what a worker may write, so it needs an explicit yes. A worker
that can write the directory can also delay host reads, with a future stamp or a held lock.

**Change:** grant the worker sandbox write access to the pacing directory, and nothing else under the
cache root. Workers then lock and stamp like host processes, inside one shared window. Two things the
task must handle:

- `privateRegistryWorkerSettings` (`src/lib/worker.ts:5575`) refuses a worker policy with any
  `filesystem.allowWrite` entry, so adding one to `settings/worker.json` alone would break
  private-registry workers.
- The directory follows `RMD_GH_CACHE_HOME`, then `XDG_CACHE_HOME`, then `$HOME/.cache`
  (`ghReadCadenceStampPath`). The grant must name the directory the worker's environment resolves to.

**Proof that fails on main:**
`unit test: a worker's sandbox can write the shared gh pacing directory`. No file under `test/` holds
that title at this head. The operator's live check is the command under Reproduction, run inside a
worker sandbox and reporting two passes.

**Not proposed:** a private pacing directory per worker. It passes the test, but workers would stop
pacing against the host's other readers.
