# Live fix preflight head move frequency

The supplied ledger records **0 `head-moved` outcomes among 48 `fix.done` rows
with `commit_preflight` outcomes**. This is an observed row count, not an established
zero frequency for the full period since merge: the supplied time coverage is incomplete,
and three remote-head reads failed. The full post-merge frequency is **unavailable**.

## Window and evidence coverage

The intended post-merge observation window begins at PR #22666's supplied merge time,
`2026-12-17T11:34:21Z`, and ends at `2026-12-19T13:56:00.909Z` (exclusive).
The implementation is present in commit `9bdc1122a01595b2dc81eb6f759f657c7158737e`
(W1-T16663); its Git commit time is `2026-12-17T11:34:20Z`, which is not a
separate verification of the GitHub merge time.

Measurements use the supplied host extract `.rmd-evidence/W1-T17463.ledger.ndjson`
and coverage receipt `.rmd-evidence/W1-T17463.summary.json`. The raw evidence remains
host-side and is not committed. The NDJSON SHA-256 is
`0718c2413bb2b87816de06279485a74c628adc2efb72d6961e957bcaf84fe442`.
Source/schema verification used checkout `aaae41eafe6a8703b5fe8a7fb9d17b41fc7cb889`,
also the local `origin/main` at measurement (behind-count: 0; no fetch performed).
The audit file was absent from that `origin/main`.

| Coverage item | Supplied evidence |
| --- | --- |
| Extraction interval | `[2026-12-17T13:56:00.909Z, 2026-12-19T13:56:00.909Z)`; 48 hours |
| Uncovered interval after merge | `[2026-12-17T11:34:21Z, 2026-12-17T13:56:00.909Z)`; 2h 21m 39.909s |
| Sources read | 1 live ledger, 0 plain archives, 25 gzip archives |
| Unread archives | 0 reported |
| Selected steps | `fix.done`, `fix.gate_read_error`; no step pattern or run-ID restriction |
| Rows parsed | 123; all within the extraction interval |
| Oldest supplied row | `2026-12-17T14:11:48.906Z` |
| Newest supplied timestamp | `2026-12-19T13:29:37.285Z` |
| End minus newest supplied timestamp | 26m 23.624s |

The source receipt establishes which archive forms were read; the absence of plain
archives is not a failed read. It does not supply rows before the extraction start,
or a timestamp reaching the requested end. Quiet time after the newest selected row
cannot establish whether head-move evidence exists there.

## Counts and denominator

Parse each NDJSON line as JSON, filter `ts` to the extraction interval above, and
group `fix.done` rows by `commit_preflight.outcome`. Count read errors separately,
requiring both `site == "rung.preflight"` and `read == "remote_head_reapply"`.
This yields:

| Population/outcome | Rows |
| --- | ---: |
| `fix.done` (positive-control population) | 120 |
| `fix.done` without `commit_preflight` | 72 |
| `fix.done` with `commit_preflight.outcome` (denominator) | 48 |
| `passed` | 25 |
| `partial` | 16 |
| `refused` | 7 |
| `skipped` | 0 |
| `head-moved` (numerator) | 0 |
| `fix.gate_read_error`, all sites/reads | 3 |
| Read errors matching both required fields | 3 |

The descriptive fraction in supplied outcome-bearing rows is **0/48 (0%)**.
The denominator counts rows, not distinct rounds: these 48 rows name 47 distinct
`round_id` values. W1-T9741 emitted two `refused` rows for the same round at
`2026-12-19T06:50:05.976Z` and `2026-12-19T06:50:08.775Z`; both remain in this
row-based count. The 72 rows lacking preflight evidence are excluded rather than
treated as negative head-move observations. Read-error rows are not added to this
denominator because multiple reads can belong to one preflight.

The positive control: fix.done is present, including the row at
`2026-12-19T13:29:37.285Z` for W1-T14646, PR #22853, run
`work-fix-dispatch-W1-T14646-1797682201978-572e` (`subtype=commit_refused`).
This proves the extract contains live fix completions. A separate outcome-bearing
control is W1-T16636, PR #22851, at `2026-12-19T12:48:26.567Z`, with
`commit_preflight.outcome=passed`. Neither control proves complete timestamp coverage.

## Meaning and limits

At the measured checkout, `src/cli/commands/fix.ts` defines `FixPreflightResult`,
constructs `commitPreflight` from `checkFixRoundPreflight` in `refuseRedCandidate`,
and includes it in `logFixDoneRow`. The `movedHead` probe returns `head-moved`
when a different remote tip rewrites the start history or conflicts with the
candidate. A cleanly reapplicable tip continues preflight and is recorded through
`reapplicable_heads`; none of the supplied outcome-bearing rows has that field.
Comparing `start_head_sha` with the candidate `head_sha` would instead count the
round's own commit, so those differences are not head-move evidence.

The three qualifying read errors are:

| Timestamp | Task / PR | Failure |
| --- | --- | --- |
| `2026-12-18T20:08:32.258Z` | W1-T14449 / #22766 | `ls-remote` HTTP 503 |
| `2026-12-18T20:09:36.764Z` | W1-T14449 / #22766 | `ls-remote` HTTP 503 |
| `2026-12-19T00:04:57.800Z` | W1-T9741 / #22792 | `ls-remote` SSL connection timeout |

The two W1-T14449 errors share a round, whose `fix.done` at
`2026-12-18T20:44:38.126Z` records `partial`. The W1-T9741 error's round records
`partial` at `2026-12-19T00:19:29.805Z`. The production catch logs these errors
and continues without evidence of supersession. Thus these are three unread
probes across two rounds, not three head moves and not confirmed unchanged heads.

Zero matching `head-moved` rows is measured within the supplied corpus; absence
of full-window timestamp coverage makes the requested full-window frequency
unavailable rather than zero. Even with complete coverage, this short post-merge
window would not establish a long-term rate, nor would this outcome count measure
every remote head change that remains cleanly reapplicable.
