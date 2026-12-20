# W1-T16237 acceptance provenance

## Source task record

The source task record is the W1-T16642 ops catalog shard at
`plan/tasks.d/W1-T16642-carry-w1-t16237-s-shipped-acceptance-into-a-research-note-since-its-plan.yaml`.
It identifies PR #21960's stored body as the source of the original contract.
W1-T16642 ops catalog shard is the source task record.

## PR #21960 Acceptance contract

The stored contract requires a held Dependabot PR to request one refresh when a failing test
file named by the CI log has changed on main. Any test path the CI log names counts, including
the runner's absolute path form. Existing higher priority base-red and fixed-on-main verdicts
remain in force, and incomplete or non-qualifying evidence preserves the existing verdict.
any test path the CI log names counts.

## Shipped acceptance criteria and test evidence

The tests are in
`test/review/a-held-dependabot-pr-whose-failing-test-file-main-changed-is-refreshed-once.test.ts`.

- W1-T16237 criterion 1 maps to `dependabotRefreshVerdict` and
  `failingTestFilesChangedOnMain`. The titled test `W1-T16237 criterion 1: a red whose spec main changed asks for a refresh`
  checks both repo-relative and runner-absolute failing paths, verifies the changed-file match,
  and confirms base-red and fixed-on-main precedence.
criterion 1 maps to dependabotRefreshVerdict and failingTestFilesChangedOnMain
- W1-T16237 criterion 2 exercises `runSweep` through `dep-review`. The titled test
  `W1-T16237 criterion 2: the sweep refreshes a held dependabot PR whose failing spec main changed`
  checks that the sweep requests the refresh and records `test-changed-on-main` in its
  disposition, then checks the once-per-head behavior when main did not change the spec.
criterion 2 exercises runSweep through dep-review
- W1-T16237 criterion 3 covers truncated and absent evidence. The titled test
  `W1-T16237 criterion 3: every other refresh verdict is unchanged` checks that unrelated,
  partial, unbounded, truncated, absent, not-behind, and non-test evidence leaves the existing
  `own` verdict and recorded disposition intact.
criterion 3 covers truncated and absent evidence

## Production implementation

`src/lib/dep-review.ts` defines `dependabotRefreshVerdict`. `src/lib/sweep.ts` defines
`failingTestFilesChangedOnMain` and contains the `runSweep` call site. That call site passes the failing test paths and
base-changed-file evidence into the verdict logic, then passes the resulting refresh request
through `dep-review` and records it in the sweep disposition.
src/lib/dep-review.ts failingTestFilesChangedOnMain
