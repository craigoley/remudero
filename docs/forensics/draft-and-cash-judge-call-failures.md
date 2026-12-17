# Draft and risk-judge worker-call failures

Returned worker errors can lose their detailed cause when they become attempt receipts or shadow summaries; the draft router still treats them as unsuccessful quality samples.

Source audit: 2026-12-17, revision `4a382d7c4145a90df42011b52061a07c138c7731`.
At the source audit's final ref check, HEAD is two commits behind local `origin/main`
(`d91d071b7f0a532f833b47115f422b51e9679f1c`). This establishes source behavior,
not the deployed revision or current provider health. Links below name symbols in the audited tree.

## Measured failure share per arm

Window: assignments from 2026-12-10T00:00:00Z inclusive to 2026-12-17T00:00:00Z
exclusive. An operator session read the fleet ledger read-only on 2026-12-17: the
live file and 113 gzip rotations, none unreadable, with rows to 03:05Z. Each
`worker.assignment` row was joined to its `worker.attempt` row by
`worker_assignment.id = selection_assignment_id`. No id repeated on either side.
One risk-judge attempt, a success, carried no assignment id and is left out.

| Lane | Arm (provider, model, effort) | Assigned | Joined | Failed | Failure share | Failed with no `worker_failure` |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| inbox-draft | cash gpt-oss-120b, high | 251 | 251 | 56 | 22.3% | 2 |
| inbox-draft | claude claude-haiku-5-5, high | 299 | 299 | 0 | 0% | 0 |
| inbox-draft | claude claude-sonnet-5-5, medium | 56 | 56 | 0 | 0% | 0 |
| inbox-draft | codex gpt-6-luna, high | 117 | 116 | 0 | 0% | 0 |
| risk-judge | cash DeepSeek-V4-Flash | 32 | 32 | 0 | 0% | 0 |
| risk-judge | cash Kimi-K3.1-Pro | 30 | 30 | 1 | 3.3% | 1 |
| risk-judge | cash gpt-5-nano | 14 | 14 | 1 | 7.1% | 1 |
| risk-judge | cash gpt-6-luna | 29 | 29 | 0 | 0% | 0 |
| risk-judge | cash gpt-6.1-sol, low | 27 | 26 | 0 | 0% | 0 |
| risk-judge | cash gpt-6.1-terra, low | 25 | 25 | 0 | 0% | 0 |
| risk-judge | cash gpt-6.2-sol, low | 22 | 21 | 0 | 0% | 0 |
| risk-judge | cash gpt-oss-120b | 15 | 14 | 0 | 0% | 0 |
| risk-judge | claude claude-haiku-5-5, low | 240 | 240 | 1 | 0.4% | 0 |
| risk-judge | claude claude-sonnet-5-5, low | 30 | 30 | 0 | 0% | 0 |
| risk-judge | codex gpt-6-luna, low | 171 | 170 | 0 | 0% | 0 |

Failure share is failed over joined. An assignment with no attempt row is counted
as assigned only, never as a success. The risk-judge lane holds both primary and
shadow calls.

What the failures were:

- 54 of the 56 gpt-oss drafts never reached the provider. Each row says
  `spawn-threw-before-result` with `CashDraftSkippedError`, "cash draft skipped
  before transport: window": the draft was estimated to exceed the model's window.
- The other four cash failures, two drafts and two risk-judge calls, are the only
  rows with no `worker_failure`. Their `stderr_tail` reads "fetch failed", and
  they ended after 15 to 30 seconds. They are transport failures.
- The one Claude risk-judge failure threw before a result and says so.

The router assessment of 2026-11-23 reported something else: most cash Haiku, cash
Luna, gpt-oss and Codex Luna drafts failing in under a second, and about a third
of DeepSeek risk-judge calls. None of that holds in this window. Cash Haiku and
cash Luna drew no draft at all, Codex Luna failed none of 116, and DeepSeek failed
none of 32. This read does not cover the assessment's own dates.

## Where the missing cause is written

The receipt writer is
[`benchmarkNonDispatchSpawn`](../../src/lib/benchmark-run.ts), specifically its final
`recordAttempt` call after `raw` returns. It sets `success: false` when `result.isError`,
`result.apiError`, or `result.usageRefusal` is true. That returned-result branch does not set
`worker_failure`. By contrast, its `onModelFallbackAttempt` callback writes
`worker_failure: attempt.reason`, and its thrown-error branch writes
`worker_failure: "spawn-threw-before-result"` plus `spawnFailureDetail`. The absence therefore
distinguishes a receipt-writing branch, not a known provider diagnosis.

This path has production producers: the inbox draft spawn and escalation in
[`draftProposalBatch`](../../src/run-task.ts) call `benchmarkNonDispatchSpawn("inbox-draft", rawSpawn)`;
[`realRiskJudge`](../../src/lib/risk-judge.ts) defaults to
`benchmarkNonDispatchSpawn("risk-judge")` and passes that spawn to `shadowJudgeCall` after a
parsed primary verdict. The wrapper receives returned cash and Codex errors, not only exceptions.

For cash, [`spawnOpenWeightWorker`](../../src/lib/worker-provider.ts) catches transport/tool-loop
errors and returns `openWeightResult({ error, ... })`. `openWeightResult` carries the message
in `stderr`, sets `isError` and `apiError`, and uses subtype `openweight_error` (or
`cash_allowance_exhausted` for a budget refusal). A returned error therefore reaches the
wrapper's cause-omitting final branch. Codex's `CodexJsonlAccumulator.finish` likewise returns
`isError` and subtype `error_codex` when its accumulator has failed. These paths establish how
the symptom can arise, not which exception or provider response caused the historical calls.

At this revision, missing `worker_failure` does **not** imply missing every diagnostic:
`benchmarkWorkerAttemptResources` retains `terminal_evidence`, optional `error_class`, exit,
usage and duration fields. The wrapper's inner `recordAttempt` also adds
`failedAttemptStderrTail`, a redacted, bounded `stderr_tail` when a failed subtype has stderr.
[`workerLedgerFields`](../../src/lib/worker.ts) uses `workerFailureExcerpt` to retain
`stderr_excerpt` on consumer rows such as `inbox.draft_synthesized`. Historical rows must be
checked for those fields before calling their cause unrecorded.

There is a second loss at the shadow summary: [`askShadow`](../../src/lib/judge-shadow.ts)
turns a returned error into `shadow call failed (<subtype>)`, without its stderr or detailed
error class. Thrown exceptions retain their message. `shadowJudgeCall` records the returned
failure as `judge_shadow.skipped`; `runJudgeShadow` uses `judge_shadow.unavailable` on its
older surface path. Neither generic summary proves a particular DeepSeek outage or rejection.

Empty successful replies are a separate phenomenon. Commit
`e13154d938ab9abf57744a67f031ce4b285cd46e` (#22428), inspected from this checkout, adds
`openWeightEmptyReply`: `tool-in-reasoning`, `reasoning-only`, or `no-output`, with finish and
token evidence. `spawnOpenWeightWorker` attaches it to a completed no-tool-call result, and
`draftContractMissShape` records `empty-<cause>` in the draft account. It does not turn every
empty reply into a failed worker call or backfill old receipts. Its commit message's 26/100
gpt-oss empty drafts is not a joined worker-call failure share for this investigation.

## Why the router and shadow retain arms

[`chooseDraftDeployment`](../../src/lib/draft-routing.ts) consumes `draftStatsFromRows`, not
the presence or text of `worker_failure`. `spawnWorker` produces `draft.routing.outcome` for
each returned cash rung: errors become `failed`, refusals become `refused`, and evaluation
runs only for a result without error or refusal. Ordinary failures add attempts without clean
credit. Only a fully evidenced zero-work budget refusal is excluded from the quality posterior;
it still enters recent operational history. Legacy inbox rows are deduplicated against these
outcomes by assignment/session identity.

For candidate index `i`, clean count `c`, and attempts `n`, the router samples
`p ~ Beta(1 + c, 1 + i + n - c)` and maximizes
`p / (costPerAttemptUsd + 0.18 * contractFailures / n)` (rescue term zero when `n = 0`).
Cost is total recorded dollars divided by positive-cost attempt count, or the arm's supplied
estimate if no positive-cost sample exists. Zero/missing-cost failures therefore lower clean
yield without becoming evidence of a free successful draft. Worker errors do not automatically
add contract-rescue cost, because their evaluation is skipped.

An unsuccessful but cheap arm can still beat a more expensive arm on a Thompson draw.
Exclusion requires ten consecutive recorded `refused`/`failed` outcomes and lasts one hour
from the last one, or at least 50 quality attempts with strictly less than 5% clean yield.
Each guard preserves a nonempty candidate set. Interspersed other outcomes break the streak;
contract failures alone do not meet it. These are concrete ways frequent failures remain
eligible, not proof that a particular historical selection took one of them. Read failures
also cause `spawnWorker` to log `stats-read-failed-row-order` and retain row-order routing.
This cash deployment bandit does not select Codex/Claude subscription providers itself.

The named cash shadow in `shadowJudgeCall` is an advisory observation, not this draft bandit.
`realRiskJudge` returns the primary verdict without waiting for it. A failed named shadow
does not update a draft posterior or remove its mount configuration; a later invocation can
ask it again. `shadow: auto` uses a separate pool path, so that behavior must not be inferred
for a historically named DeepSeek arm merely from today's automatic pools.

In the measured week the router made 123 choices and picked gpt-oss-120b every time.
At each one the clean-rate floor had dropped the other three arms: cash Haiku at
1.5% clean over 132 attempts, gpt-5-nano at 1.5% over 2,264 and gpt-6-luna at 0.2%
over 1,141. Those figures did not move all week, because a dropped arm is not
sampled again. The 123 choices ended as 54 window skips, 47 contract failures, 12
clean drafts, 9 not clean and one failure.

A window skip writes no `draft.routing.outcome` row, since `CashDraftSkippedError`
is thrown before `runOpenWeight` returns. `draftStatsFromRows` therefore never
counts one, and `chooseDraftDeployment` picks the same arm for the next oversized
draft. Of the 251 gpt-oss assignments, 123 have a router choice; the other 128
have none, and this audit does not say what selected them.

Proposed follow-up: check `cashDraftFit` for every eligible deployment before
`chooseDraftDeployment` draws, and leave out the arms the draft cannot fit. All 54
skips would then have been known before the draw. No score, threshold or provider
changes.
