# PR #20348 follow-up retry: the unknown outcome did not reproduce

Retry run: `work-fix-dispatch-PR-20348-1795393422901-b5e4`, the fix-lane round on PR 20348 at
head `0a55a8bd7e9a3a226de8d3ed94b5dfe7cd4a3f24` (2026-11-23).

## Source and controls

The rows below come from `rmd ledger-grep 'work-fix-dispatch-PR-20348-1795393422901-b5e4'` on the
host, read on 2026-12-15 from the ledger union (16 archives dated 2026-11-22 and 2026-11-23 were
present, including `ledger.2026-11-23T11-46-30-458Z.ndjson.gz`). The grep exited 0 with 155 output
lines; 135 parsed as ledger rows. The 20 lines that did not parse are continuation lines of
multi-line text fields, not rows of this run.

Positive control: the same read returns the run's own dispatch and settle rows (`fix.dispatch`,
`fix.done`, `run_child.settled`), so the query saw the archive that holds the run.

## What the retry reported

The fix worker answered the red `test-slow-shard` job (suite
`test/console-api/serve/product-routes.test.ts`) with `FIX_OUTCOME: FLAKE`, so the harness took
the rerun-once path. Its terminal row is `fix.done` at 2026-11-23T01:12:35.667Z with
`verdict: success` and `fix_outcome: FLAKE`. The run settled as `run_child.settled` (`fulfilled`,
`verdict: no_pr`) at 01:12:39.790Z. A FLAKE round pushes no commit, so `no_pr` is its expected
verdict.

No row of this run records an `unknown` outcome, verdict or result. The only `unknown` value in
the run's rows is `plugin_inventory.state: "unknown"` on that `fix.done` row. That field describes
the Codex worker's plugin inventory, not the round's outcome. Every other `unknown` match in the
read is the follow-up's own text or this report's file name.

## Classification

PLANNER EXIT: not applicable (NOT REPRODUCED). The retry did not report unknown. For the record,
the fix worker's last row is `fix.done` at 2026-11-23T01:12:35.667Z (`fix_outcome: FLAKE`); no
exit code is recorded on it.

FIRST READ: not applicable (NOT REPRODUCED). The first settle read after the worker exited is
`run_child.settled` at 2026-11-23T01:12:39.790Z, result `fulfilled` with `verdict: no_pr`. It did
not return unknown.

OUTCOME: NOT REPRODUCED

## Rows read, in order

LEDGER ROW: 2026-11-23T00:33:54.987Z `fix.census_snapshot` (available)
LEDGER ROW: 2026-11-23T00:37:36.348Z `worker.assignment`
LEDGER ROW: 2026-11-23T00:40:02.457Z `worker.attempt` (success true; Codex, served model not named)
LEDGER ROW: 2026-11-23T00:40:29.210Z `fix.census_check` (passed)
LEDGER ROW: 2026-11-23T00:40:30.761Z `fix.dispatch` (red `test-slow-shard`, suite `product-routes`)
LEDGER ROW: 2026-11-23T00:40:38.593Z `run.awaiting_external` (ci)
LEDGER ROW: 2026-11-23T01:09:20.685Z `followup.harvested`
LEDGER ROW: 2026-11-23T01:12:17.769Z `followup.file_refused` (reason `draft-bound`)
LEDGER ROW: 2026-11-23T01:12:35.667Z `fix.done` (verdict success, fix_outcome FLAKE)
LEDGER ROW: 2026-11-23T01:12:39.790Z `run_child.settled` (fulfilled, verdict no_pr)
LEDGER ROW: 2026-11-23T01:12:39.791Z `daemon.child_work_settled` (terminal)

PR 20348 merged at 2026-11-23T02:02:28Z on head `5db459c215`, after main was merged into it.

## What this settles

The follow-up asked for exit timing and the first read only "if the retry reproduces unknown".
It did not, so there is no timing race or handoff failure to classify for this run. Neither
related contract (W1-T6529, W1-T11742) needs a change on this evidence.
