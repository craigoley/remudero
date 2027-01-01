# One-turn judge calls: what a first-turn reservation costs, and whether a tighter bound is supported

Task W1-T19827. Research only: no runtime behaviour changes.

Question (from the 2026-12-28 follow-up on PR #25152): do one-turn judge calls need a tighter first-turn
bound, because they make up nearly all of December's over-reservation?

## Verdict

FIRST_TURN_BOUND_RECOMMENDATION: do not tighten one bound for all one-turn judges. Tighten only the
reply-token ceiling, per lane, for the lanes whose replies never come near it (feedback-summary, triage,
verify-human-judge, and perhaps refresh-judge), and expect a small saving: about $3-7 of a $254 December
gap. For risk-judge, ci-judge and escalation-summary, which hold most of the gap, the evidence does not
support a tighter bound. Some replies reach the 8,000-token ceiling, so what they need is not observed.
The input side (one token reserved per request byte) cannot be judged because no ledger row records
request bytes. Both gaps are named under "Missing evidence".

"Nearly all" is true by count, not by money. One-turn attempts are 97.6% of attempts but 72.9% of the
dollar gap. The multi-turn `review` lane holds most of the rest.

## Evidence used

1. The supplied slice, `.rmd-evidence/W1-T19827.ledger.ndjson` (463 rows of run `W1-T10385-1798473272983`,
   window 2026-11-30 to 2026-12-31). It cannot answer the question. Its three `worker.attempt` rows are
   subscription workers (Codex, Claude): `cashBudget.reservedUsd` reads `unavailable / not-cash-provider`
   on two and `terminal-field-not-reported` on the third. Its one judge row,
   `judge_shadow.compared` (`quiet-worker-watchdog`), records `shadow_cost_usd` 0.0000777 and no reservation.
   `decision.answered` rows, which carry `reserved_usd`, are written under their own `decision-<uuid>`
   run ids, so a run-scoped slice never contains them. Reading the slice alone, the measurement is "not
   measurable".
2. So the measurement below widens to the host ledger for the whole of December
   (461 archives plus the live file, rows from 2026-12-01T00:00:08Z to 2026-12-31T22:59:07Z, so the window is
   covered; every one of the 31 days has `decision.answered` rows). Two populations:
   - Cash `worker.attempt` rows: 9,951 attempts with both `reservedUsd` and `settledUsd` observed.
   - `decision.answered` rows: 20,468 decision-model requests.

Extraction, so it can be re-run: for each December archive,
`zgrep -hF '"step":"worker.attempt"' | grep -F '"reservedUsd":{"state":"observed"'`, then read `lane`,
`turns`, `served_model`, `tokens`, and `execution_evidence.accounting.cashBudget.{reserved,settled}Usd`
(or `terminal_evidence`). Likewise `zgrep -hF '"step":"decision.answered"'`.
The positive control is that both queries returned rows on every day of the window.

## How a first-turn reservation is built

- `reserveOpenWeightBudget` (src/lib/worker-provider.ts:6018, pricing at line 6056) asks `openWeightReservationUsd`
  (line 5604) for `requestBodyBytes x input rate + outputTokenCeiling x output rate`.
- Input: the serialized body's UTF-8 bytes, counted as one token per byte. Real text is about 4 bytes per
  token (`OPENWEIGHT_BYTES_PER_TOKEN`, line 1326), so the input term overstates by design.
  A long-context rate applies above the threshold.
- Output: `OPENWEIGHT_MAX_COMPLETION_TOKENS` = 8,000 unless the caller passes `outputTokenCeiling`.
  Only the decision model (`DECISION_OUTPUT_MARGIN_TOKENS` = 64, decision-model.ts:393) and judge replay do.
  Every worker-path request, one-turn judge spawns included, reserves 8,000 output tokens.
- The first turn's body is `cashFirstTurnBody` -> `openWeightTurnBody`: system output contract, prompt,
  declared tools, and `max_completion_tokens: OPENWEIGHT_MAX_COMPLETION_TOKENS`. The same constant that is
  reserved is the cap sent to the provider, so the reservation is an upper bound only because the request is
  capped at the same number.
- Later turns (W1-T10385) reserve from the previous turn's reported usage plus appended bytes
  (`cashLaterTurnInputTokens`). The first turn has no predecessor and always prices the whole body.
- A one-turn attempt has exactly one request, so its attempt-level `reservedUsd` IS its first-turn
  reservation, and `settledUsd` its observed usage. A multi-turn attempt's figures are sums over
  requests; its first turn cannot be separated from them in the ledger.

## The one-turn judge population (December 2026, cash `worker.attempt`)

Totals over 9,951 attempts: reserved $413, settled $64.2, gap (reserved minus settled) $348. Settled never
exceeded reserved (0 of 9,717 one-turn attempts).

| shape | attempts | gap |
| --- | --- | --- |
| one-turn (`turns` = 1) | 9,717 | $254 (72.9%) |
| multi-turn (`turns` > 1) | 234 | $94.3 |

One-turn attempts by lane, ordered by gap. `res/set` is reserved over settled. Output columns are
observed reply tokens. `at 8000` counts replies that hit the ceiling.

| lane | n | gap $ | res/set (all) | res/set p50 | res/set p95 | out p50 | out p99 | out max | at 8000 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| risk-judge | 2,480 | 122 | 7.77 | 10.9 | 24.0 | 185 | 5,575 | 8,000 | 5 |
| ci-judge | 975 | 65.7 | 4.43 | 6.60 | 10.3 | 121 | 8,000 | 8,000 | 27 |
| refresh-judge | 373 | 28.9 | 6.94 | 7.18 | 14.7 | 96 | 3,917 | 4,752 | 0 |
| escalation-summary | 2,729 | 18.5 | 6.34 | 11.8 | 15.9 | 408 | 8,000 | 8,000 | 43 |
| inbox-draft | 1,645 | 8.63 | 14.1 | 23.8 | 29.3 | 185 | 1,300 | 6,640 | 0 |
| feedback-summary | 1,168 | 5.28 | 8.16 | 8.82 | 10.8 | 772 | 1,239 | 2,222 | 0 |
| review (one-turn part) | 83 | 4.27 | 5.23 | 5.03 | 42.1 | 0 | 353 | 353 | 0 |
| triage | 139 | 0.658 | 8.26 | 9.40 | 11.6 | 721 | 1,060 | 1,087 | 0 |
| verify-human-judge | 122 | 0.634 | 11.8 | 11.9 | 15.6 | 438 | 819 | 859 | 0 |
| run-task, sweep-fix | 3 | 0.02 | n/a | n/a | n/a | n/a | n/a | n/a | 0 |

Caveats on the table: `review` one-turn rows mostly report no usage (input p50 0), so its row is weak.
Output tokens are the attempt's reported completion tokens, which for a reasoning model include reasoning.
The five risk-judge replies at 8,000 were all `Kimi-K2.6`.

Model mix matters. gpt-oss-120b is 6,221 of the one-turn attempts, with reserved/settled 7.95;
gpt-6.2-sol (433 attempts) is 8.93; Kimi-K3.1 (346) is 3.05 because its replies are long (p95 8,000).

### Where the reservation goes

For rows whose `served_model` maps to a price row (9,166 of 9,717; 551 unpriced rows are excluded), the share
of the reservation that is the 8,000-token output ceiling alone: risk-judge 57%, escalation-summary 60%,
ci-judge 40%, refresh-judge 45%, inbox-draft 85%, feedback-summary 88%, triage 88%, verify-human-judge 85%.
The remainder is the byte-counted input bound.

Counterfactual, applying one output ceiling C to every priced one-turn attempt, with how many observed replies
would exceed C (and so be truncated, since the same number is the request's cap):

| C | reservation removed | share of the $253 priced gap | replies above C |
| --- | --- | --- | --- |
| 4,000 | $79 | 31% | 213 of 9,166 |
| 2,000 | $118 | 47% | 470 of 9,166 |
| 1,000 | $138 | 55% | 1,070 of 9,166 |

A per-lane ceiling of 4,000 on feedback-summary, triage and verify-human-judge removes $3.24 with 0 of 1,350
observed replies above it; adding refresh-judge at 6,000 removes $7.02 with 0 of 1,699 above it.

### The decision-model judges are not the problem

`decision.answered` (20,430 answered requests, all one-turn by construction, 31 days): reserved $6.38, settled
$2.16, gap $4.2. Their output ceiling is already 64 tokens and replies are at most 5 tokens. Reserved over
settled is 2.7-4.3 in every role (code-review-triage 16,299 answered, risk-judge 2,689, fix-progress 685,
ci-judge 300, refresh-value 125, quiet-worker-watchdog 42, verify-human 24, plus 266 replay rows). This is
about 1.7% of the one-turn gap. No tighter bound is worth a change here.

## Why not a general tighter bound

1. The ceiling doubles as the request cap. Lowering the reserved number without lowering `max_completion_tokens`
   makes the reservation stop being an upper bound; lowering both truncates real replies.
2. Risk-judge, ci-judge and refresh-judge carry 85% of the one-turn gap. Replies reach 8,000 tokens in
   risk-judge (5) and ci-judge (27), and in escalation-summary (43, 7% of the gap). A reply that stops at the cap is censored: the real need is unknown, so the
   observed maximum is a floor on the need, not an estimate of it.
3. The reservation is a safety bound for `dailyCapUsd`. Over-reservation is released at settlement, so its
   cost is lost admission headroom, not spend. This report did not measure how often a refusal was caused by
   first-turn over-reservation of a one-turn judge; the previously recorded count (98 of about 1,600 refusals
   since 2026-09-15 were on later turns) is about later turns only.

## Missing evidence

- Request body bytes per attempt. Without it, the input term (bytes counted as tokens) cannot be compared with
  observed input tokens per lane, so no input-side bound can be recommended. Recording the serialized body
  size on `worker.attempt` would close this.
- The true output need of the lanes that hit the cap. A run with a larger cap (or a `finish_reason`
  recorded per attempt) would show whether those replies were truncated answers or runaway reasoning.
- First-turn versus later-turn amounts for the 234 multi-turn attempts. The per-request rows are in the shared
  allowance file, not the ledger.
- Refusals attributable to a one-turn judge's first-turn reservation (the cost of the over-reservation, as
  opposed to its size).
- Only December was read. Earlier months were not re-measured here, so stability across months is not shown.

## Reproduce

Re-run the extraction above over `state/ledger.2026-12-*.ndjson.gz` and `state/ledger.ndjson`, filter
`turns === 1`, group by `lane`, and compare `reservedUsd` with `settledUsd` and `tokens.output`.
