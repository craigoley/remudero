# Reviewer known-answer calibration, divergence incidents and refusal

Production paths from historical verdict outcomes to frozen reviewer cases, model divergence incidents and code-PR review eligibility.

Inspected at `f52a38c23bfff5e93c068772fa4d2c98dc01f4fe`. In this recon, no source or test file changed.

## Where the known answers come from

1. The [measurement cadence](../../src/lib/measurement-cadence.ts) calls `verdictOutcomeRows` in
   [verdict-calibration.ts](../../src/lib/verdict-calibration.ts) with the review ledger and Git history.
   The report writes one `verdict_calibration.outcome` row per measured head and outcome kind through
   the production hook in [run-task.ts](../../src/run-task.ts). That hook calls
   `scoreReviewersAgainstKnownAnswers` after the report writes the outcome rows.
2. In [reviewer-calibration.ts](../../src/lib/reviewer-calibration.ts), `calibrationPorts` reads the ledger
   across rotations. `calibrationInputsFromRows` joins outcomes by head to passing `review.posted`
   rows for the PR and incumbent, and to `review.semantic_mode` by run for risk. Recent posted verdicts
   supply the models under test. Evaluator provenance supplies the provider and the model in routed,
   served, then requested order.
3. `buildCalibrationCases` labels `reverted` and `followup_fixed` heads as escaped defects with
   expected verdict **FAIL**. A clean control has expected verdict **PASS**. It drops heads without a
   usable reviewed PR and draws up to one seeded control per escaped defect within each risk stratum.
   `freezeCalibrationEpoch` exclusively creates `state/reviewer-calibration/epoch-<n>.json` with
   the cases, seed and preregistered protocol. The freezing pass starts zero cases. Later passes use
   the frozen list, and `NEW_EPOCH_ESCAPED_DEFECTS` sets the threshold of 20 new escaped defects for
   freezing an epoch.

## How cases run and score

`scoreReviewersAgainstKnownAnswers` invokes `runCalibrationCase` through the production ports.
Each case runs a pinned [`rmd review`](../../src/cli/commands/review.ts) child in shadow mode on the recorded PR and head, with no
published status, comment or label. The attempt must produce a shadow verdict at that head and a
completed review by the pinned model to count as measured. Attempts write `review.calibration.case`.
`scoreCalibrationModel` measures control false-FAIL and escaped-defect detection with Wilson
intervals and counts, plus cost, duration and incumbent rerun agreement. `calibrationPairDecisions`
applies sequential stopping by model pair and metric. The pass writes `review.calibration.result`
with scores and stopped decisions, `no-cases` if it started zero cases, and `refused` rows with reasons
for blocked work. Later passes read recorded pair decisions back.

Ordinary subscription cases require a fleet idle signal and all measured windows below
`IDLE_LIMIT_PCT` (80%). Cash cases reserve against `EVALUATOR_CASH_CAP_USD` ($25 across seven days
of cash cases, spanning epochs). For subscription cases involving an open divergence incident,
`readDivergenceIncidents` supplies the diverged model and the baseline models named in its evidence.
The production ports supply measured provider capacity and the configured routing reserve. These
cases require subscription headroom above that reserve. An undecided comparison with a baseline
can hold the current epoch while the diverged model has unrun cases for that metric. Result rows
for the incident participants carry `incident_id` and `baseline_models`.

## Who opens incidents and who reads them

- **Health state.** [reviewer-health.ts](../../src/lib/reviewer-health.ts) ingests posted reviewer
  verdicts. `judgeEvaluatorModels` compares FAIL rates, using shared reviewer-code SHAs where
  available and falling back to healthy SHAs. A model whose Wilson interval lies wholly above
  the baseline can open an incident. The evaluator persists open incidents in the `modelIncidents`
  map in `state/reviewer-health.json`, including model, provider, opening time and baseline evidence.
  When the intervals overlap, the evaluator can close the associated issue and remove the entry.
- **Routing refusal.** `refusedReviewerModels` in
  [reviewer-model-incidents.ts](../../src/lib/reviewer-model-incidents.ts) reads that state directly.
  For open entries it checks `review.calibration.result` across ledger rotations. An incident stops
  blocking routing when the entry is removed or when a result with the same incident ID, dated at
  or after the opening, records a `control-false-fail` stop that favors the incident model. That
  decision can restore routing while the health entry remains open.
- **Code-PR consumers.** [worker.ts](../../src/lib/worker.ts) passes the Codex-applicable refusals
  from unpinned disposable review spawns to the Codex capacity reader in
  [worker-provider.ts](../../src/lib/worker-provider.ts). Model selection filters matching candidates
  and records the incident ID on the refusal. Explicitly pinned reviews, including calibration cases,
  bypass the auction. Non-review spawns skip this incident filter. [sweep.ts](../../src/lib/sweep.ts)
  passes the refusal set to `stickyReviewerExclusion` in
  [review-sticky-provider.ts](../../src/lib/review-sticky-provider.ts). If the model that judged the
  newest judged earlier head is refused, the sweep adds no sticky provider exclusion from that head.

## Adjacent judge calibration

[judge-calibration.ts](../../src/lib/judge-calibration.ts) also reads `verdict_calibration.outcome`.
`typedAnswersWithOutcomes` joins those outcomes to typed judge answers, and
`growPrivateRiskReplayAtMeasurement` uses the outcome rows with paired risk-judge evidence to grow
the private risk replay corpus. Its human-labelled judge report measures agreement and corrected
pass rates. The reviewer epoch, pinned case runs and routing refusal use the modules above.

## Existing tests

| Test under `test/review/` | Coverage |
| --- | --- |
| [a-diverged-reviewer-model-is-calibrated-on-known-answers.test.ts](../../test/review/a-diverged-reviewer-model-is-calibrated-on-known-answers.test.ts) | Evaluator model identity, measured subscription headroom, epoch hold and release, and incident attribution on results. |
| [a-diverged-reviewer-model-serves-no-code-pr-review.test.ts](../../test/review/a-diverged-reviewer-model-serves-no-code-pr-review.test.ts) | Codex auction and sticky refusals, release on state removal or favorable calibration, and pinned and non-review behavior. |
| [the-reviewer-is-scored-against-known-answers.test.ts](../../test/review/the-reviewer-is-scored-against-known-answers.test.ts) | Case labels and sampling, freeze before spend, pinned shadow execution, score rows, budget gates and early stopping. |
| [reviewer-health-judges-fail-rates-per-evaluator-model.test.ts](../../test/review/reviewer-health-judges-fail-rates-per-evaluator-model.test.ts) | FAIL-rate populations, model incident opening, issue delivery and closure on overlap. |
| [a-closed-reviewer-incident-closes-the-issue-it-was-escalated-on.test.ts](../../test/review/a-closed-reviewer-incident-closes-the-issue-it-was-escalated-on.test.ts) | Issue tracking and closure for reviewer-code regression incidents, which have their own lifecycle in reviewer health. |
