# inbox_draft turn distribution (W1-T15264)

Measured over every `inbox.draft_synthesized` row in the retained ledger union
(417 rotated `ledger.*.ndjson.gz` archives plus the live `ledger.ndjson`, 0 plain rotations),
read raw in rotation order. 11,094 rows parsed, 0 malformed.

## Unit

The counts are in the SDK `num_turns` unit (`WorkerResult.numTurns`, logged by `src/lib/inbox.ts`),
not the `Options.maxTurns` unit. W1-T303 (PR #1208, `src/lib/worker.ts` doc on `numTurns`) records that
the two differ: failures land at cap+1 and a success can report 17 turns under a cap of 8. W1-T303 also
logs the configured input as `max_turns` on the same row. Every row that carries `max_turns` here reads
400 (1,064 rows), the current `inbox_draft` mount cap, so no per-row cap change needs converting out.
The cap to derive is the mount's `max_turns`, and this record applies the same rule to the observed
`num_turns` without a further conversion: the observed max (60) is far below the cap, so no row sits at
the cap+1 failure signature.

## Distribution

Only 1,609 of the 11,094 rows carry a numeric `num_turns` (first 2026-11-25T05:50:53Z, last
2026-12-12T21:22:49Z). The other 9,485 predate the field and are excluded, not counted as zero.

| stat | value |
| --- | --- |
| n (rows with num_turns) | 1609 |
| p50 | 6 |
| p90 | 27 |
| p99 | 42 |
| max | 60 |

## Derivation

Rule (the 1.75 x p99 cliff convention of the implement row in `.remudero/mounts.yaml`):
`max_turns_derived = ceil(1.75 x p99 / 10) x 10` = ceil(1.75 x 42 / 10) x 10 = ceil(7.35) x 10 = 80.

Finding: the observed max (60) does not exceed the derived value (80), so nothing is lowered to fit.
The current cap is 400, well above both.

max_turns_derived: 80
