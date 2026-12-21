# Later ledger errors diagnosis

Source inspected: checkout `e8714a0e5074927748dd67b803c1d02611f5b003`.
The requested artifact is absent from the locally stored `origin/main`, which
points to the same commit; its acceptance proofs therefore do not already pass.

## Error table

**Full ledger window: UNKNOWN.** The missing input is an unfiltered, readable
snapshot of the daemon's core ledger union (live file, plain rotations and gzip
rotations), including rows selected only by an error in `outcome`, and its newest
row. This session denies access to the host state directory. No attempt was made
to bypass that restriction.

The available inputs are `.rmd-evidence/W1-T16184.ledger.ndjson` and its
`.summary.json`. The summary reports one live file, zero plain archives, 32 gzip
archives and no unread archives. These are producer-reported coverage counts,
not independent host reads by this worker. The extraction covers
`[2026-12-19T00:56:59.770Z, 2026-12-21T00:56:59.770Z)` but selects only
`daemon.boot` or step names matching `fail|error|escalat|refus`.

This limitation is verified in `stageLedgerEvidence`,
`src/lib/ledger-evidence.ts:54`: `stepSelected` at lines 67–69 selects by step
alone, and the union reader's `where` at line 81 requires that selection.
It never selects on `outcome`. Moreover, `newestTs` at line 96 is updated only
from selected rows. Thus neither an exhaustive error population nor the full
ledger's newest timestamp can be inferred from the extraction's newest row.
Source-file coverage does not establish row-selection completeness.

Recounting the supplied NDJSON with Python's JSON parser gives 2,977 input rows,
2,786 distinct timestamps and 35 distinct `daemon.boot` timestamps. Both the row
total and the complete per-step totals agree with the summary, providing a
positive control on the input read. Deduplicating on `ts`, the newest extracted
boot is `2026-12-21T00:50:02.085Z`; the newest extracted row is
`2026-12-21T00:56:34.601Z`. There are no timestamp collisions after that boot.

The following table describes **only the extracted subwindow**, strictly after
that boot through that newest extracted row, inclusive. It lists all nine rows
in that subwindow, grouped by step. It does not claim to enumerate every error
in the unavailable full ledger window or establish the full population's top
group. A step omitted by the extraction is unmeasured, not a zero.

| Step | Row count | First timestamp | Last timestamp |
|---|---:|---|---|
| usage.probe_failed | 4 | 2026-12-21T00:52:28.394Z | 2026-12-21T00:56:34.601Z |
| escalation_answer.ignored | 3 | 2026-12-21T00:52:44.411Z | 2026-12-21T00:54:34.083Z |
| board_snapshot.observation_refused | 2 | 2026-12-21T00:53:52.214Z | 2026-12-21T00:53:52.404Z |

`escalation_answer.ignored` is included because its step contains `escalat`;
its three rows report reason `bot`. Both board-snapshot rows report
`foreign_snapshot`. These names are counted according to the requested filter,
without treating every included row as a malfunction.

## Reproduction

**NOT REPRODUCED.** The full ledger cannot be read from this session, so the
required UNKNOWN stop condition applies. No scratch-state reproduction command
was run and there is no observed reproduction output to paste. The four-row
group above is the most frequent extracted group, not an established top group
for the full ledger. No cause is inferred from it.

The supplied source citations were nevertheless checked at the commit above:
`ledgerUsageProbeFailure` exists at `src/run-task.ts:24433` and writes
`usage.probe_failed` at `src/run-task.ts:24438`. All four extracted probe rows
have stage `weekly-only`, a shape reporting `rate_limits.five_hour=null` and
`seven_day` fields, and this exact reason:

```text
usage control request carried no usable five-hour window; read the weekly windows only
```

`sdkProbeSnapshot` at `src/lib/headroom.ts:364` reports that reason through its
sink at line 368 when the SDK reading has usable weekly windows but no usable
five-hour window. It returns a weekly-only snapshot at line 369. This is source
inspection consistent with the extracted rows, not an executed reproduction or
proof of a failed usage read.

## Verdict

The diagnosis stops at incomplete input. An operator-provided unfiltered ledger
union with coverage for all three file forms and a newest-row bound is needed
to count outcome-only errors, establish the full window and select the group
for scratch-state reproduction. No source fix is justified by this evidence.

VERDICT: UNKNOWN: missing an unfiltered core-ledger union including outcome-only errors and its newest row
