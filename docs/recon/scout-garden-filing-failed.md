# Measure the scout gardener's own garden-filing failures and which refusal drives them

The seven-day UTC window ends at `2026-12-16T07:59:06.987Z`.
It starts at `2026-12-09T07:59:06.987Z` and splits at `2026-12-12T19:59:06.987Z`.
Each half includes its start and excludes its end. I counted exact ledger step names in
the daemon's staged, deduplicated extract. The daemon used the same ledger
union as `rmd ledger-grep`. Both readers cover the live ledger and recognize
plain and gzip rotations. [Evidence extractor](../../src/lib/ledger-evidence.ts#L49)
and [ledger union](../../src/lib/ledger-union.ts#L317).

Positive control: the extraction summary records one live file, zero plain
rotations in the scan, 227 gzip rotations read, and zero unread archives.
The extract contains 40 `scout.scorecard` rows, including 17 in the newer
half. The newest selected row was at `2026-12-15T21:43:54.756Z`.

| Source form | Files read | Filing-failure rows | Record-refusal rows | Repeat-skip rows |
| --- | ---: | ---: | ---: | ---: |
| Live `ledger.ndjson` | 1 | 0 | 0 | 0 |
| Plain `ledger.*.ndjson` | 0 | 0 | 0 | 0 |
| Gzip `ledger.*.ndjson.gz` | 227 | 0 | 0 | 0 |

The three event counts are zero for the whole union, so each form also
contributed zero. The staged summary gives aggregate row counts. It does not
attribute the 40 scorecards to source files.

Adjacent steps: the same extract counted record refusals and repeat landing
skips alongside the filing failure step.

| Ledger step | Older half | Newer half | Seven-day total |
| --- | ---: | ---: | ---: |
| `scout.garden_filing_failed` | 0 | 0 | 0 |
| `scout.record_refused` | 0 | 0 | 0 |
| `scout.landing_repeat_skipped` | 0 | 0 | 0 |
| `scout.scorecard` | 23 | 17 | 40 |

The window used the three exact event names in the table. The checkout has the
W1-T13428 change covering the step-name issue raised by W1-T13285. The scout
passes the rejected record's step as `symptom_step`, so the logger's
top-level `step` stays `scout.record_refused`.
[Scout refusal emitter](../../src/lib/scout-gardener.ts#L637),
[ledger logger](../../src/run-task.ts#L28824), and
[step-name regression test](../../test/a-scout-refusal-row-keeps-its-own-step-name.test.ts#L80).

Dominant refusal: none observed. All families had zero filing-failure rows,
so there is no observed `reason`, `refusal`, or `attempt` value to rank.
The two fixture-backed families and their throw sites are listed below.

| Refusal family | Filing-failure rows | Reason and fields expected from the code if emitted |
| --- | ---: | --- |
| Unreadable plan destination | 0 | The destination snapshot throws `plan destination is unreadable at <stage>` as an ordinary error. The filing catch would log `attempt` without a typed `refusal`. [Snapshot throw](../../src/run-task.ts#L13018) |
| Landing PR did not open | 0 | The shared gardener throws when the landing returns neither a PR URL nor a waiting result. The filing catch would log the PR-not-opened message with `refusal: not_opened` and `attempt`. [Landing throw](../../src/lib/gardener.ts#L1757) |
| Any other reason | 0 | The shared catch logs the thrown message as `reason`, the failure streak as `attempt`, and `refusal` when the error is a typed landing refusal. Typed repeats go to the adjacent skip step. [Filing catch](../../src/lib/gardener.ts#L1789) |

Verdict: the symptom did not recur in the measured window. The newer half
had **0** filing failures, **0** record refusals, and **0** repeat skips.
All 40 scorecards reported `blocked: true`, `actions: 0`, and
`pr_url: null`. The unprioritized share ranged from 71.4% to 85.7%, above
the scout's 25% selection bound. The scout selected no new symptoms in
these passes, so recovery under an attempted filing remains unverified.
[Selection guard](../../src/lib/scout-gardener.ts#L469).

Recommendation: no follow-up task on the strength of 0 failure or refusal
rows across the three steps. The oracle for revisiting that decision is a
deduplicated ledger-union read of scout runs with observed filing attempts,
joining their scorecards and landing outcomes by run ID and counting all
three steps by recorded reason.
