# W1-T16863 follow-up on PR and round evidence

The selected ledger rows report 89.3 PR-minutes for `check:flake-screen`
across twelve rounds on seven pull requests. The rows give no identifiers
that tie individual PRs or rounds to that total, so the record lookup stopped
at the task record.

## Sources

Read the W1-T18276 task record at ops catalog commit
`088b2c59a521343ca4757107caaba59aeee9028b`, the commit that merged its filing
into `main`. The task record's blob SHA is
`4226f544531b07c65aa93db692bb8b8a297cbed7`. Private ops catalog record bodies withheld.

Parsed all 249 rows in the supplied export for `W1-T16863-1797960099909` and
matched the export summary's per-step counts. The requested window was
`2026-11-23T11:51:55.574Z` inclusive to `2026-12-23T11:51:55.574Z` exclusive.
Of those rows, 220 were emitted under the source run ID. The newest matching
row was at `2026-12-23T09:14:32.434Z`. The findings apply to this selected
export.

## Seven PR failure records

The `anchor.built` row reports seven PRs in aggregate. Its reference to
PR #10724 is a repository rule example. The references to ops PR #6580
identify the filing for this follow-up. Neither reference links a PR to the
reported cost. There are no attributable PR verdicts or record blob SHAs.

## Twelve round records

The same `anchor.built` row gives the round count. The `report.followups`
and `followup.harvested` rows repeat the request for individual records
without naming them. The source run's `verdict` row records `no_pr` and
describes missing failed-round evidence and a missing log. There are no
identifiable round records from which to verify check output, repairs, or
record blob SHAs.

## Reported cost reconciliation

The 89.3 PR-minutes, seven PRs, and twelve rounds are the aggregate reported
in `anchor.built`. The rows supply neither a per-round cost breakdown nor
the PR and round identifiers needed to join one. The reported total remains
unreconciled at the record level.
