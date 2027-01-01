# inbox_draft turn distribution (W1-T15264)

Measured over every `inbox.draft_synthesized` row in the retained ledger union
(417 rotated `ledger.*.ndjson.gz` archives plus the live `ledger.ndjson`, 0 plain rotations),
read raw in rotation order. 11,094 rows parsed, 0 malformed.
That first measurement (W1-T15264) is kept below as history; the cap is now derived from the
clean-draft measurement of W1-T14785 (see Derivation).

## Unit

The counts are in the SDK `num_turns` unit (`WorkerResult.numTurns`, logged by `src/lib/inbox.ts`),
not the `Options.maxTurns` unit. W1-T303 (PR #1208, `src/lib/worker.ts` doc on `numTurns`) records that
the two differ: failures land at cap+1 and a success can report 17 turns under a cap of 8. W1-T303 also
logs the configured input as `max_turns` on the same row. Every row that carries `max_turns` here reads
400 (1,064 rows), the prior `inbox_draft` mount cap, so no per-row cap change needs converting out.
The cap to derive is the mount's `max_turns`, and this record applies the same rule to the observed
`num_turns` without a further conversion: the observed max is far below the prior cap, so no row sits at
the cap+1 failure signature.

## Distribution

First measurement (W1-T15264), every row with a numeric `num_turns`: n = 1609 of 11,094 rows
(first 2026-11-25T05:50:53Z, last 2026-12-12T21:22:49Z), p50 6, p90 27, p99 42, max 60.

Clean-draft measurement (W1-T14785): the 35 days ending 2026-12-31. Each lint-clean `inbox.drafted`
receipt takes the last preceding `inbox.draft_synthesized` turn count for the same `run_id`,
`proposal_id` and `draft_input_key`. The per-turn counts are pinned in
`test/routing/inbox-draft-turn-cap-criterion-1.test.ts`.

| stat | value |
| --- | --- |
| n (clean drafts) | 1564 |
| p50 | 7 |
| p90 | 27 |
| p99 | 43 |
| max | 59 |

## Derivation

Rule (W1-T14785): the 99th percentile of `num_turns` over the clean drafts, rounded up, plus 25 percent
headroom rounded up. The cap stays below 400.
`max_turns_derived = p99 + ceil(0.25 x p99)` = 43 + ceil(10.75) = 43 + 11 = 54.

Finding: the observed max (59) exceeds the derived value (54), by design: the 1 percent of clean drafts
above p99 are the long tail the cap no longer pays for. The prior cap was 400, well above both.
The mount value in `.remudero/mounts.yaml` and this derivation change together, and the test reads this
line, so a later change to either must change the other.

max_turns_derived: 54
