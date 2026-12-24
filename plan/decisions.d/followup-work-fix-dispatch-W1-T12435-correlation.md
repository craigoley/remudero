# W1-T12435 historical escalation correlation

Verdict (2026-12-21): UNKNOWN. The inspected sources do not name the causal
mechanism or identify the 22 historical rows. No historical cause is established.

Origin: `followup:work-fix-dispatch-W1-T12435-1796438893420-5768:2026-12-05T02:59:15.959Z:0`.

## Sources and limits

- Checkout inspected: `e8714a0e5074927748dd67b803c1d02611f5b003`.
  Local `origin/main` was `6627f1e68a674dc48b6ee8326dfcd069e1721360`,
  two commits ahead. The requested decision file exists at neither ref;
  neither acceptance grep already resolves there. The task contract supplied
  to this worker is the task record; its ops-catalog shard is absent here.
  It cites no source file:line premise to re-verify.
- [PR #21730](https://github.com/craigoley/remudero/pull/21730), body,
  discussion and patch read through the GitHub connector on 2026-12-21.
  The body reports 22 `gardener_overseer.escalated` rows across a trailing
  window, without dates, row identities, individual causes or a causal mechanism.
  The PR is closed and **not merged**, as reported by the API.
  Its discussion records unsuccessful acceptance reviews, not a diagnosis.
  Its patch adds a synthetic scout failure-episode test that expects one
  escalation. That fixture does not establish the cause of any historical row.
- Host-supplied `.rmd-evidence/W1-T16171.ledger.ndjson` and its summary,
  parsed as JSON, contain 91 selected rows. Selection is by the named run,
  over `[2026-11-21T00:56:56.036Z, 2026-12-21T00:56:56.036Z)`.
  Coverage reports 1 live source, 0 plain rotations, 296 gzip rotations and
  no unread archives. The newest selected row is `2026-12-06T05:59:52.763Z`.
  This is a run-filtered extract, not the historical escalation population.
  The raw evidence remains outside this committed record.

## What the run actually records

Extract line numbers below refer to the supplied 91-line ledger extract.

| Line | Step and timestamp (UTC, 2026-12-05) | Observation |
| --- | --- | --- |
| 38 | `fix.dispatch`, 02:59:15.844 | One reviewer-unmet repair dispatch for PR #21730; `start_reason: escalated`, one unmet claim, empty `ci_failures` and `diff_stat`. |
| 40 | `report.followups`, 02:59:15.959 | Says “Correlate the historical 22 rows with this mechanism; their cause remains unverified.” It does not name the mechanism. |
| 41 | `fix.scope_needed`, 02:59:15.960 | Requests `src/lib/gardener-overseer.ts`; attribution is `unknown`, because “the red names no test file”. |
| 46 | `fix.scope_amendment`, 03:03:09.263 | Records a created source-scope amendment, not an implemented causal repair. |
| 47 | `fix.done`, 03:03:09.270 | `fix_outcome: NEEDS_SCOPE`, subtype `scope_amendment_pending`. |
| 48 | `fix.learnings_outcome`, 03:03:09.271 | Outcome `no_push`. |

Positive controls: parsing found all 91 rows, including exactly one `fix.dispatch`
and one `report.followups`. There are zero rows whose **step** is
`gardener_overseer.escalated`. Mentions of that string inside an unmet claim
are not escalation events. The dispatch's `start_reason: escalated` is not a
historical overseer cause. Neither the source-scope request nor the synthetic
test supplies the missing referent of “this mechanism”. Mechanism: **UNKNOWN**.

## Historical accounting

The reported population is 22 overseer escalation rows, not 22 observed
`fix.dispatch` events. Confirmed matched count: **0**. Confirmed unmatched
(demonstrably different cause) count: **0**. Unresolved count: **22 UNKNOWN**.
Thus 22 are unmatched to evidence, but none is proven causally unrelated.
The partition is 0 confirmed matches + 0 confirmed nonmatches + 22 unknowns = 22;
it is not a measured match rate over 22 inspected rows.

Every member of the reported historical population has cause **UNKNOWN**.
The following slots account for all 22; they are bookkeeping ordinals only,
not recovered row identities, timestamps or an asserted historical ordering.

| Reported population slots | Ledger row identity | Cause | Correlation |
| --- | --- | --- | --- |
| 01–22 (each of the 22 rows) | UNKNOWN: underlying rows absent | UNKNOWN for every row | UNKNOWN for every row |

Criterion (a) cannot be completed from these sources: naming a mechanism or
assigning historical matches would require inference the evidence does not
support. Criterion (b)'s unknown-cause disposition applies to all 22 rows;
individual identities also remain unavailable. No cause is attributed and no
runtime behavior is changed by this record.
