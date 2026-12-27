/**
 * W1-T4066: ONE definition of "this ledger row PRODUCED spend", read by every spend series.
 *
 * A dollar is counted once, at the row of the step that produced it. The old rule — "a row with a string `model`
 * adds its `total_cost_usd`" — counted the run's last worker twice (`terminalVerdictFields` restates it on the
 * `verdict` row) and missed every producer that records `cost_usd` and no `model` (`fix.done`, the probes).
 * Measured on a 4-day union (346,646 rows): 46 of 46 verdicts restated their last `implement.*` cost, a 26.9%
 * overstatement, while ~$514 of fix-rung and probe spend was invisible.
 *
 * The row's own identity is the key, never its `session_id`: four sessions carry both `retro.synthesized` and
 * `retro.preflight_repair`, each with its own real cost.
 */

/** `produced`: this row's cost is new money. `restated`: it repeats a cost an earlier row already carried. */
export type SpendRole = "produced" | "restated";

/**
 * Every literal `log(step, …)` in src that carries `cost_usd` / `total_cost_usd` (or spreads `workerLedgerFields`), plus
 * `cost.anomaly`, which is built by `costAnomalyLine`. The census test fails when a new cost-bearing step is not
 * listed here, so a step cannot silently join or leave the total.
 */
export const SPEND_STEP_ROLES: Readonly<Record<string, SpendRole>> = {
  verdict: "restated", // the run's last worker, via `terminalVerdictFields`, or the run's running total
  "cost.anomaly": "restated", // a finding about a run's cost, never a spend of its own
  "budget.warning": "restated", // the run's accumulated cost so far, ledgered once at a threshold
  "pr.open_deferred_to_existing": "restated", // the run's accumulated cost at a deferred PR open (W1-T5520)
  "implement.done": "produced",
  "implement.resumed": "produced",
  "implement.continued": "produced",
  "implement.preopen_continued": "produced",
  "recon.done": "produced",
  "diagnose.worker_done": "produced",
  "fix.done": "produced",
  "fix.commit_line_answered": "produced",
  "fix.spawn_infra_blocked": "produced", // $0 by construction: nothing was billed
  "alert-fix.dispatched_worker": "produced",
  "main-repair.dispatched_worker": "produced",
  "census_push.strike": "produced",
  "sweep.plan_round.worker": "produced",
  "inbox.draft_synthesized": "produced",
  "plan.synthesized": "produced",
  "triage.synthesized": "produced",
  "retro.synthesized": "produced",
  "retro.preflight_repair": "produced",
  "risk_judge.decision": "produced",
  "risk_judge.learned_checked": "produced",
  "risk_judge.learned_changed": "produced",
  "risk_judge.recorded": "produced",
  "risk_judge.stop_checked": "produced",
  "risk_judge.exam_result": "produced", // all that a round spent; the paused passes before it carry no cost_usd
  "machine_judge.attempt_spend": "produced",
  "issue_revalidation.attempt_spend": "produced",
  "ci_judge.spend": "produced",
  "containment.probe": "produced",
  "isolation.probe": "produced",
  "review.reviewer": "produced",
  "review.reviewer.rerun": "produced",
  "review.calibration.result": "restated", // the model score summarizes recorded calibration cases
};

/**
 * W1-T14631: steps whose rows name a model but call none, so the pre-label rule must not read them as spend. Each
 * reason says what the row records and where its call, if any, is priced. A step here carries no cost field.
 */
export const NON_CALL_MODEL_STEPS: ReadonlySet<string> = new Set([
  "memory_budget.backtest", // the memory calibration report; its model is the forecast method, not an LLM
  "review.follow_up_finding", // one row per review follow-up; the review's cost is on review.reviewer
  "model.successor.read", // a model catalog read
  "serve.feedback_expander_resolved", // the mount resolved for feedback expansion; no call yet
  "queue_judge.prompt_bound", // the judge prompt's size bound; the judge call is priced on its own row
  "pr.head_provider", // the provider that made a PR head; the worker's cost is on its own row
  "review.provider_provenance", // the provider record of a review; the review's cost is on review.reviewer
  "prompt_evolution.shadow", // a local reflection over fix transcripts
  "retro.preflight_started", // a test suite run; the retro's worker cost is on retro.synthesized
  "retro.preflight_passed", // a test suite run result
  "retro.preflight_failed", // a test suite run result
  "retro.preflight_repair_stood_down", // a repair not started; a repair that runs is priced on retro.preflight_repair
  "judge.fallback", // a provider switch; the retried judge call is priced on its own row
  "ci_risk.scored", // a logistic score from a history table (W1-T16022); its model names the table, and no model is called
]);

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The row's cost: `total_cost_usd`, else `cost_usd`. Absent stays `undefined` — never drawn as 0. */
export function spendAmountUsd(row: Record<string, unknown>): number | undefined {
  if (row.provider === "cash" && (row.token_usage_state === "unavailable" || row.token_usage_state === "partial")) return undefined;
  return finiteNumber(row.total_cost_usd) ?? finiteNumber(row.cost_usd);
}

/**
 * W1-T5629: the row's NOTIONAL (api-equivalent, never billed) price — a codex row's `notional_cost_usd`, which its
 * worker prices from the routed model's tokens while `total_cost_usd` stays 0; every other row's {@link spendAmountUsd}.
 * For analytics that compare lanes only: no budget, cap or spend series reads it. A codex row with no price stays
 * `undefined`, so its billed 0 is never drawn as a price.
 */
export function notionalSpendUsd(row: Record<string, unknown>): number | undefined {
  return row.provider === "codex" ? finiteNumber(row.notional_cost_usd) : spendAmountUsd(row);
}

/** The row's role: its own `spend_role` label, else its step's entry, else none for a non-call step, else the
 *  pre-label rule (a string `model`). */
export function spendRoleOf(row: Record<string, unknown>): SpendRole | undefined {
  if (row.spend_role === "produced" || row.spend_role === "restated") return row.spend_role;
  if (typeof row.step === "string" && Object.hasOwn(SPEND_STEP_ROLES, row.step)) return SPEND_STEP_ROLES[row.step];
  if (typeof row.step === "string" && NON_CALL_MODEL_STEPS.has(row.step)) return undefined;
  return typeof row.model === "string" && row.model !== "" ? "produced" : undefined;
}

/** True when this row carries a cost AND is the row that produced it. The one predicate every spend series reads. */
export function isProducedSpendRow(row: Record<string, unknown>): boolean {
  return spendAmountUsd(row) !== undefined && spendRoleOf(row) === "produced";
}

/** A cash-attributed producer receipt, including an unpriced one. Never infer billing from a
 * model name or credit a restated verdict. Missing provider attribution stays outside this sum. */
export function isCashSpendProducer(row: Record<string, unknown>): boolean {
  return row.provider === "cash" && spendRoleOf(row) === "produced";
}
