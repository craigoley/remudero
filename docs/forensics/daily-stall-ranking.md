# Daily stall ranking

Plan PRs waiting from ready to merged on the light surface are the most frequent recorded stall signal: five of seven daily reports.

## Evidence and coverage

Measured only from `.rmd-evidence/W1-T17818.ledger.ndjson`, with coverage checked against
`.rmd-evidence/W1-T17818.summary.json`. The extract directory is `.rmd-evidence/`;
the host state directory was not read. The staged files remain uncommitted.

Window: 2026-12-15T17:23:50.041Z (inclusive) to 2026-12-22T17:23:50.041Z (exclusive).

The staged coverage line is copied verbatim below:

> Rows per step: flow.report=7, flow.input_unreadable=0, flow.gardener_failed=0, pr.stalled=0, dispatch.claim_stall.detected=0, target_job.stalled=0. Sources read: 1 live, 0 plain, 93 gzip. Unread archives: 0. Newest row: 2026-12-22T01:47:32.479Z. A step with 0 rows was read and is absent in the window, not unmeasured.

All seven NDJSON rows parse, fall within the window, and are `flow.report` rows, matching
the summary. These seven rows are the positive control for reading the selected corpus.
The five zero-count steps have no selected rows; this does not establish absence of stalls
outside those steps. Source counts and unread archives are the staging summary's coverage,
not an independent scan of the host ledger.

The newest selected row precedes the exclusive endpoint by **15 hours, 36 minutes,
17.562 seconds**. Conditions after that row remain unconfirmed.

## Ranking

Count one occurrence per `flow.report` containing a cause key in its `regressions` array,
group by the complete `class:stage:surface` key, then sort by descending count and ascending
key for ties. Each recorded array matches that row's `stages` entries with `regressed: true`.
These are recorded regression signals used as stall causes for this ranking; the aggregate
rows do not establish root causes. Counts measure report occurrences, not affected PRs or
recoverable waiting time. A report can contribute to several causes.

| Rank | Cause key | Count (of 7 reports) | Report dates (UTC, December 2026) |
| ---: | --- | ---: | --- |
| 1 | `plan:ready_to_merged:light` | 5 | 16, 19, 20, 21, 22 |
| 2 | `code:review_queue_wait:full` | 2 | 21, 22 |
| 3 | `code:review_queue_wait:light` | 2 | 21, 22 |
| 4 | `code:time_to_merge:all` | 2 | 21, 22 |
| 5 | `code:pushes:all` | 1 | 22 |
| 6 | `gardener:review_queue_wait:light` | 1 | 22 |

The six cause counts sum to **13 = 5 + 2 + 2 + 2 + 1 + 1**. Per-report totals for
December 16–22 are **1, 0, 0, 1, 1, 4, 6**, also summing to 13. December 17 and 18
each have a report with no regressions; neither day is a missing report.

## Producer

Producer matched at checkout `f69f370948488b87c031827df9ad1287a6019260`:
the daily `runFlowGardener` pass in [flow-gardener.ts](../../src/lib/flow-gardener.ts),
called by `flowGardenPass` in [garden-registry.ts](../../src/lib/garden-registry.ts).
`flowStageStats` derives the `regressed` flags from current and baseline samples;
`runFlowGardener` emits `FLOW_REPORT_STEP` (`flow.report`) with `stages` and
`regressions: regressed.map((s) => s.key)`. Every staged report also has
`gardener_origin.state: linked` and `gardener_origin.name: flow`, consistent with this match.

This report refreshes the count ranking from that producer's staged output. The producer
orders each day's regressions by p50 slowdown ratio; the table above orders their frequency
across the extraction window. The daemon's daily pass and its generated report are unchanged.
