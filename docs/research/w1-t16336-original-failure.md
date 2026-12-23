# W1-T16336 original failure: revision, environment and TAP record

The original shifted-heartbeat failure was observed by the W1-T14237 worker at revision `ad9f5904d575bb6f0240114dd3beffa5685a7c7f`. The worker kept only a one-line TAP summary, not a transcript. This report records what survives and marks each field's provenance.

## Revision

FAILURE_REVISION: ad9f5904d575bb6f0240114dd3beffa5685a7c7f
REVISION_EVIDENCE: ledger row `report.followups` (run `W1-T14237-1797525927336`, ts 2026-12-17T18:29:08Z) carries `"head_sha":"ad9f5904d575bb6f0240114dd3beffa5685a7c7f"` and the follow-up `investigate the shifted heartbeat control failure; only 3/6 tests passed.`; the same SHA is the head of PR #22701 (`sweep.update_branch.skipped_not_open`, live_state MERGED), squash-merged as `a9668ee000`.
REVISION_PARENT: `f80a34383bc35adb4921fb8d85d85929ff0bbfd1`; the commit changes 7 files (178 insertions, 22 deletions) under the move-copy verification, none of them the heartbeat suite, its shell script or the clock preload.
REVISION_CAVEAT: the failing census run was made in the worker's worktree before the commit existed; the ledger ties the run to the commit the worker then published, not to a SHA the test process recorded. The T16336 diagnosis measured a different checkout (`22128687a34d0a33da4eb40d878bfd50e75f8980`) and found no failure there.

## Environment

ENVIRONMENT: host `d9aa24b8e84d` (ledger `host` field), harness-launched, sandboxed worker, worker lane `run-task`, branch `run-W1-T14237-1797525927336`; the worker reported that the host did not permit tsx IPC (three census suites failed on "IPC restrictions") and that typecheck never started because memory admission did not allow it.
ENVIRONMENT_PROVENANCE: the worker's REPORT, stored in ledger row `fallback_push.cause` (`evidence` field, ts 2026-12-17T18:17:54Z). Node, tsx and kernel versions were not recorded for that run. The versions measured later on a similar host (Node v24.24.0, tsx 4.23.15, Linux 7.0.0-1017-azure) are in `docs/forensics/heartbeat-shift-control.md` and are NOT claimed for the original run.

## Verified test files

VERIFIED_TEST_FILES: `test/the-beat-publishes-each-daemons-memory-high.test.ts` (6 tests), run through the shifted gardener control `test/gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts` (test "the heartbeat fixture keeps its interval assertions under the census control and future shift", shifts `DEFUSE_CONTROL_SHIFT_DAYS` and 8).
VERIFIED_PROVENANCE: both paths exist at `ad9f5904d575bb6f0240114dd3beffa5685a7c7f` (checked with `git cat-file` on that revision); the worker's report says the failure sat in the census set (123 suites run sequentially, "1,164 passed, 8 failed"), and names it as "one heartbeat failure". The exact file list the worker ran is not recorded; the ledger names the census size only.

## TAP summary

TAP_FAILURE: original worker run reported the shifted heartbeat control with only 3 of 6 tests passing, so `# fail 3` is inferred from `# tests 6`, `# pass 3` (nonzero); no TAP line was captured.
TAP_PROVENANCE: the 3/6 figure is quoted from the worker's follow-up in ledger rows `report.followups` and `followup.harvested` (ts 2026-12-17T18:29:08Z and 19:46:47Z). The worker's own report counts the census as "8 failed", 7 remaining after one cleared on rerun: three IPC restrictions, three untracked-file population mismatches and one heartbeat failure.
TAP_TRANSCRIPT_STATUS: not preserved. The ledger holds only the worker's prose; the worker's scratch artifacts were cleaned, and no state file under the T14237 run keeps the stream. No current rerun is substituted for it.
TAP_REPRODUCTION: a later `git archive` of the same SHA, run by W1-T17532 (recorded in `docs/forensics/heartbeat-shift-control.md`, section `DIAGNOSIS(ad9f5904d575bb6f0240114dd3beffa5685a7c7f)`), failed at +2 and +8 days with `# tests 6`, `# pass 5`, `# fail 1`. The count differs from the original 3/6, so that reproduction is corroboration of the class, not the original transcript.

## Failing test and termination

FAILING_TEST: the original run did not name the failing subtest. The reproduction at the same SHA failed `not ok 4 - a published beat keeps the raw counters so the next beat can take a delta` at `test/the-beat-publishes-each-daemons-memory-high.test.ts:125` (`1 !== 0`); the original 3/6 failure is attributed to the same suite but not to a named subtest.
TERMINATION: the original test process's exit code and signal were not recorded. The surviving run-level facts are: the worker ended its turn with a REPORT and no `git push` (ledger `fallback_push.cause` = `push_not_attempted`, ts 2026-12-17T18:17:54Z); the pre-open gate was `unmeasured` after 961663 ms against a 959864 ms backstop (`implement.preopen_gate`, ts 2026-12-17T18:11:13Z); the harness published PR #22701 at 18:29Z; and the failing control later recovered on retry in CI (`test.flake_retry`, ts 2026-12-17T21:33:26Z, PR #22700, ci_run_id 50146454467, head `06a28c9cb9749aa829af09858b8e1f1f3d737db1`, shard 11).

## What remains unrecovered

- The raw TAP stream, per-test names and exit status of the original failing process.
- Node, tsx and kernel versions of the original host run.
- Whether the original failure shared the 18:11Z pre-open-gate overrun, or the host's tsx IPC limits, as a cause.

Each is absent from the ledger, the PR record and the repository at this head. This document makes no claim about them.
