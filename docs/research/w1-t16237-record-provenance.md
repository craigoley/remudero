# W1-T16237 acceptance provenance

## PR #21960 body

The PR body could not be read in this run: `gh pr view 21960 --json body --jq .body` failed
because GitHub CLI has no authenticated session. The stored Acceptance block is therefore
not reproduced here.

## Shipped acceptance criteria

The merged PR #21960 shipped these criteria, recorded by their titles in
`test/review/a-held-dependabot-pr-whose-failing-test-file-main-changed-is-refreshed-once.test.ts`:

- W1-T16237 criterion 1
- W1-T16237 criterion 2
- W1-T16237 criterion 3

## Shipping symbol

The implementation in `src/lib/dep-review.ts` ships through
`dependabotRefreshVerdict`.

## Missing plan record

The W1-T16237 task record is absent from this checkout. The public catalog is closed to
new task records under W1-T14343, as documented in `docs/operator-guide.md`. The record
is therefore **INFERRED** to reside in the private ops catalog; that location was not
observed directly.
