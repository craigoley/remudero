# Fix preflight head-moved rate, trailing 48 hours

## 2026-12-24 re-measure (W1-T18638)

Over the supplied window the ledger records **6 head-moved rows among 31 `fix.done`
rows that carry a `commit_preflight.outcome` (6/31, 19.4%)**. The same rows name 6
distinct `round_id` values among 31, so the round count matches the row count here.
The rate is a row count over the covered part of the window. Two intervals at the ends of
the window have no supplied rows and are **UNKNOWN**, not zero (see Coverage).
This re-measures the prior result in `followup-w1-t16663-live-frequency.md`, which
recorded 0 of 48 over an interval that left the first 2h21m after the merge uncovered.
That audit is not edited.

### Method: outcome counts, no head comparison

The signal is `commit_preflight.outcome == "head-moved"`. No head-field comparison was
used. Comparing `start_head_sha` or the preflight `head_sha` with the head at completion
would count the round's own commit, because that commit moves the head and so every
pushed round would read as a head move. In `src/cli/commands/fix.ts` the `movedHead`
probe returns `head-moved` only when the remote tip is a different commit that either
rewrites the round's start history or conflicts with the round's candidate. A tip that
descends from the start head and merges cleanly is recorded as `reapplicable_heads` and
preflight continues. This measure therefore does not count cleanly reapplicable remote
head changes.

Procedure: parse each line of the supplied extract
`.rmd-evidence/W1-T18638.ledger.ndjson` as JSON, then group `fix.done` rows by
`commit_preflight.outcome`. Count `fix.gate_read_error` rows separately, requiring both
`site == "rung.preflight"` and `read == "remote_head_reapply"`. The raw evidence stays
host-side and is not committed. Its SHA-256 is
`f55bfe4c0886985875b5edf0eb964d5ff7b116ff19ac82f80336c740ea75cc28`. Source was read at
checkout `6a6f9e838ace07b672914a697839a71ae2392cb2` (no fetch performed, so the
behind-count against `origin/main` was not measured).

### Window and coverage

The window is `[2026-12-22T10:44:29.515Z, 2026-12-24T10:44:29.515Z)`, 48 hours.

| Coverage item | Supplied evidence |
| --- | --- |
| Sources read | 1 live ledger, 0 plain archives, 128 gzip archives |
| Unread archives | 0 reported |
| Selected steps | `fix.done`, `fix.gate_read_error`; no step pattern or run-ID restriction |
| Rows | 54 (`fix.done` 47, `fix.gate_read_error` 7) |
| Oldest selected timestamp | `2026-12-22T12:44:50.482Z` (a `fix.done` row) |
| Newest selected timestamp | `2026-12-24T09:26:04.797Z` (a `fix.done` row) |
| Window start to oldest row | `[2026-12-22T10:44:29.515Z, 2026-12-22T12:44:50.482Z)`, 2h 0m 20.967s: **UNKNOWN** |
| Newest row to window end | `[2026-12-24T09:26:04.797Z, 2026-12-24T10:44:29.515Z)`, 1h 18m 24.718s: **UNKNOWN** |
| Covered span | `[2026-12-22T12:44:50.482Z, 2026-12-24T09:26:04.797Z]`, 44h 41m 14.315s |

The receipt reports every archive form it read and no unread archives, so the absence of
plain archives is not a failed read. It does not show that the two end intervals hold
no `fix.done` rows: a quiet period after the newest selected row, or before the oldest,
cannot establish that nothing happened there. Both intervals are **UNKNOWN**. The rate
above is the rate over the covered span only, not a measure of the full 48 hours.

### Counts and denominator

| Population/outcome | Rows |
| --- | ---: |
| `fix.done` (positive-control population) | 47 |
| `fix.done` without `commit_preflight` (excluded, not negative) | 16 |
| `fix.done` with `commit_preflight.outcome` (denominator) | 31 |
| `passed` | 14 |
| `partial` | 8 |
| `refused` | 2 |
| `skipped` | 1 |
| `head-moved` (numerator) | 6 |
| `fix.gate_read_error`, all sites/reads | 7 |
| Read errors with `rung.preflight` and `remote_head_reapply` | 7 |

The head-moved numerator is 6 rows and the commit_preflight denominator is 31 rows.
Distinct `round_id` values: 31 among the 31 outcome-bearing rows, 6 among the 6
head-moved rows (44 among all 47 `fix.done` rows). No round appears twice among the
outcome-bearing rows, unlike the prior audit's W1-T9741 pair.

The 16 `fix.done` rows without `commit_preflight` (13 distinct rounds) are excluded
from the denominator. They are rounds that recorded no preflight outcome, so they are
neither head moves nor confirmed unchanged heads.

The positive control: `fix.done` rows are present, including the newest selected row
at `2026-12-24T09:26:04.797Z` and 31 rows with a preflight outcome, the first at
`2026-12-22T12:44:50.482Z`. This shows the extract holds live fix completions; it
does not show complete timestamp coverage.

### The head-moved rows

All six record `suites_ran: 0`, the reason "the round's commit conflicts with the moved
head" (the tip descends from the start head but does not merge cleanly), and
`fix_outcome` `NOT_LANDED` with subtype `stood_down`.

| Timestamp | Task / PR |
| --- | --- |
| `2026-12-22T19:29:19.996Z` | W1-T10786 / #23231 |
| `2026-12-23T07:53:20.099Z` | W1-T17714 / #23341 |
| `2026-12-24T01:04:41.522Z` | W1-T18365 / #23571 |
| `2026-12-24T08:01:51.492Z` | W1-T18594 / #23647 |
| `2026-12-24T08:15:45.833Z` | W1-T18600 / #23657 |
| `2026-12-24T08:35:53.137Z` | W1-T18464 / #23659 |

Three of the six fall between 08:00 and 08:36 UTC on 2026-12-24, so the covered-span
rate is not uniform in time.

### Unread probes

All 7 `fix.gate_read_error` rows have `site == "rung.preflight"` and
`read == "remote_head_reapply"`, with the reason "the remote branch has no readable
head". They all belong to PR #23606, W1-T18552, one round, between
`2026-12-24T04:20:54.891Z` and `2026-12-24T04:40:14.770Z`. That round's `fix.done` at
`2026-12-24T04:41:32.943Z` records `partial`. These are unread probes, not head
moves and not confirmed unchanged heads, and they are not added to the denominator
because several reads can belong to one preflight.

### Limits

- The 6/31 figure is a row count over the covered span; the two end intervals are
  **UNKNOWN**, so the full-window frequency is unavailable rather than 19.4% or zero.
- The 16 rows without `commit_preflight` could shift the rate if they had been
  observed; their absence is unexplained here.
- The window is 48 hours, which would not establish a long-term rate.
- The outcome count does not measure remote head changes that stay cleanly
  reapplicable.
