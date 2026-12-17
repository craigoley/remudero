# Draft and risk-judge worker-call failures

Returned worker errors can lose their detailed cause when they become attempt receipts or shadow summaries; the draft router still treats them as unsuccessful quality samples.

Source audit: 2026-12-17, revision `4a382d7c4145a90df42011b52061a07c138c7731`.
At the source audit's final ref check, HEAD is two commits behind local `origin/main`
(`d91d071b7f0a532f833b47115f422b51e9679f1c`). This establishes source behavior,
not the deployed revision or current provider health. Links below name symbols in the audited tree.

## Measurement boundary

The supplied investigation describes frequent, subsecond failures of cash Haiku, cash Luna,
cash gpt-oss and Codex Luna inbox drafts, contrasting with successful Claude subscription drafts,
and roughly one-third failures of a DeepSeek risk-judge arm. Those are investigation leads,
not measurements reproduced here. In particular, the task title's "most" risk-judge calls and
the supplied approximately one-third description do not establish the same proportion.

No measured window or joined runtime rows were supplied. No tracked task record for W1-T14477
or matching runtime extract was found in this checkout. The supplied contract is the acceptance
source; its named source symbol and file were checked at HEAD. The requested document is absent
from local `origin/main`, so its three document grep proofs do not already pass there.
The retained production ledger is outside this worker's permitted read access. It was not read.
Consequently, this audit cannot supply failure counts, medians, or a provider root cause.

The per-arm failure-share acceptance criterion remains unmet: the staged runtime extract needed
to join assignments to terminal calls was not supplied. Assignment counts from the read models
cannot provide either the failure numerator or the terminal-call denominator. Treating missing
terminal rows as zero, or inventing a UTC window, would misstate the measurement. The evidence
availability class is therefore unresolved until an authorized extract or verified aggregate is
provided; no local source test can establish a historical runtime rate.

| Lane | Reported arm | Joined failures / terminal calls | Failure share |
| --- | --- | --- | --- |
| inbox-draft | cash Haiku | unavailable | unknown |
| inbox-draft | cash Luna | unavailable | unknown |
| inbox-draft | cash gpt-oss | unavailable | unknown |
| inbox-draft | Codex Luna | unavailable | unknown |
| inbox-draft | Claude subscription arms, separately by model | unavailable | unknown |
| risk-judge | cash DeepSeek shadow | unavailable | unknown |

These entries denote missing evidence, not zero calls or zero failures. Friendly arm names above
come from the investigation; exact deployment, effort and provider identities require assignments.
The current [mounts table](../../.remudero/mounts.yaml) instead pins `risk_judge.shadow` to
`systemone-eastus2` and `inbox_draft.provider` to `cash`; it cannot establish the historical
DeepSeek configuration or that every configured arm actually ran during the unknown window.

### Evidence availability recheck

The review correctly identified that the table above does not satisfy the requested failure-share
measurement. A join description or a passing keyword proof cannot replace its numerator,
denominator and UTC window. The following additional checks were made on 2026-12-17:

- The checkout has no `.rmd-evidence` directory. The installed
  [`stageLedgerEvidence`](../../src/lib/ledger-evidence.ts) writes an authorized extract to
  `.rmd-evidence/W1-T14477.ledger.ndjson` and its coverage to
  `.rmd-evidence/W1-T14477.summary.json`. `prepareLedgerEvidenceBlock` only stages evidence when
  the dispatched task supplies `ledger_evidence`; a review request alone does not supply rows.
- Read-only SQLite queries inspected the accessible `core`, `console`, `site`, `ops`,
  `wreckterra` and `oleyarcade` read models under `/home/node/rmd-scratch/read-model/`.
  Every `fact` table contained `worker.assignment` rows and no `worker.attempt` rows.
  As a positive control, core contained 102,912 assignments, including 12,909 inbox-draft
  and 23,384 risk-judge assignments. Its assignment timestamps ranged from
  `2026-09-15T02:13:43.713Z` through `2026-12-17T01:56:01.201Z`.
  These are corpus-availability counts, **not** terminal-call denominators or a measured
  failure window. Zero retained terminals is not evidence of zero production calls or failures.
- [`isFactRow`](../../src/lib/ledger-projector.ts) keeps selected fact steps and rows with
  numeric `cost_usd`; it does not preserve every ledger row. Each read model's `activity_ring`
  contained only 500 recent events. `ACTIVITY_RING_PROJECTION` trims that table to the newest
  events, so it cannot reconstruct the historical terminal population from the fact assignments.

The missing material is therefore an operator-staged assignment/terminal extract with its
coverage summary, or a verifiable aggregate of that join with the window declared. Reading
the protected state directory is not an available remedy. No provider failure percentage is
inferred from the incomplete read models, and the source audit below does not resolve this
measurement gap.

## Reproducible aggregation contract

The join is `worker.assignment.worker_assignment.id = worker.attempt.selection_assignment_id`.
It is a worker-call join, not a task, proposal, session, or final draft outcome join.
`benchmarkNonDispatchSpawn` can issue several assignments during one walking fallback ladder.
Counting only `inbox.draft_synthesized` would omit departed rungs and bias the denominator.

To produce the missing aggregate from an authorized extract:

1. Declare an assignment-time UTC interval `[start, end)` and the actual source/deployment revision.
   Read all retained compressed rotations, plain rotations and the live ledger, recording file
   counts for each form, read failures, malformed lines, and earliest/latest timestamps. A known
   assignment/terminal pair is the positive control; the newest timestamp must cover the window.
2. Select `worker.assignment` rows for lanes `inbox-draft` and `risk-judge`. Group by
   `worker_assignment.selected.provider`, `.model` and `.effort`, retaining assignment IDs privately.
   Use trial/routing metadata and shadow receipts to distinguish primary from shadow risk calls;
   the lane alone includes both. Do not infer the historical arm from today's mounts table.
3. Join terminal `worker.attempt` rows by `selection_assignment_id`, including terminals after
   `end` for assignments in the interval. Report duplicate IDs, multiple terminals, missing
   assignments and assignments without terminals separately. Unresolved calls are censored,
   not successful. Do not count an additional observer receipt as another call.
4. For each arm publish assigned calls, uniquely joined terminal calls, `success: false` calls,
   unknown-success terminals and censored calls. Report failed / joined terminals and the
   unknown-success count beside it; also report failed / assigned and censoring so completion
   bias is visible. Separately count failed terminals lacking `worker_failure`, those lacking
   all retained diagnostic fields, and pre-request refusals versus invoked failures.
5. Compute duration quantiles only from numeric `worker_duration_ms` on the relevant failed
   terminals, with their own denominator. Preserve unknown duration as missing. Export only
   aggregates, never prompts, stderr, credentials, task text, or individual call identities.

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

Proposed follow-up: use an authorized aggregate extract following the join contract above to
replay the actual draft choices, comparing their recorded posteriors, costs and skip reasons
with failed-call diagnostics. That would distinguish intentional cheap-arm exploration,
row-order fallback and provider failure before proposing a routing change. No threshold or
provider configuration is changed by this source audit.

## Follow-ups

task: Stage an authorized assignment/terminal extract with a declared UTC window, then compute the per-arm joined counts and shares.
