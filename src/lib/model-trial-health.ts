/**
 * lib/model-trial-health.ts — names a running model trial that can never decide.
 *
 * A trial that gets no tasks, or whose arm another model answers, does not fail: it stays `running` until its stop date.
 * {@link evaluateModelTrial} already refuses to promote on such data but tells nobody. The daily pass turns each fault named
 * here into an incident, which the incident lane files as a fix. The trial's own decision, stage and shares do not change.
 */
import type { InvariantFinding } from "./incident-invariants.js";
import { armDelivery, trialPairs, type ModelTrial, type ModelTrialResult } from "./model-trial.js";

export const MODEL_TRIAL_FAULT_RULE_ID = "model-trial-fault";
/** Days without a task after which a trial, or an arm of a new one, is starved. */
const STARVED_DAYS = 3;
/** The calls and settled tasks an arm needs before its served models and its costs are judged. */
const MIN_CALLS = 10;
const MIN_SETTLED = 5;
const DAY_MS = 24 * 3_600_000;

const live = ({ arms }: ModelTrialResult): number => arms.baseline.assigned + arms.candidate.assigned;

/** The faults of one trial's result today, given its earlier results. Pure; empty for a healthy, young, closed or decided trial. */
export function modelTrialFaults(trial: ModelTrial, today: ModelTrialResult, earlier: readonly ModelTrialResult[]): InvariantFinding[] {
  if (today.status !== "running" || trial.closed === true) return [];
  const faults: string[] = [];
  const daysBefore = (day: string): number => (Date.parse(today.day) - Date.parse(day)) / DAY_MS;
  const arms = [today.arms.baseline, today.arms.candidate];
  // Past its stop date, or once it has handed its tasks over, a trial takes no new one by design; it only waits for the last ones to settle.
  if (today.handed_over === undefined && today.day <= trial.decision.stopOn && daysBefore(trial.startedOn) >= STARVED_DAYS) {
    // A trial that waits for another has only sealed builds, so those are its tasks until the first live one.
    const waiting = trial.after !== undefined && live(today) === 0;
    const taken = waiting ? trialPairs : live;
    const total = taken(today);
    const then = earlier.filter((row) => daysBefore(row.day) >= STARVED_DAYS).sort((a, b) => a.day.localeCompare(b.day)).at(-1);
    if (total === 0 || (then !== undefined && total <= taken(then))) {
      faults.push(`no new task since ${total === 0 ? trial.startedOn : then!.day}, ${total} in all`);
    } else if (!waiting) {
      for (const arm of arms) {
        if (arm.assigned === 0) faults.push(`the ${arm.arm} arm got none of ${total} tasks since ${trial.startedOn}; ${arm.elsewhere} drawn for it ran elsewhere`);
      }
    }
  }
  for (const arm of arms) {
    if (arm.calls >= MIN_CALLS) {
      const { ownModel, recorded } = armDelivery(arm);
      if (!recorded) faults.push(`${arm.servedUnknown} of ${arm.calls} calls of the ${arm.arm} arm name no served model`);
      else if (!ownModel) faults.push(`another model answered ${arm.servedOther} of ${arm.calls - arm.servedUnknown} calls of the ${arm.arm} arm`);
    }
    if (arm.settled >= MIN_SETTLED && arm.costTasks < arm.settled / 2) {
      faults.push(`${arm.costTasks} of ${arm.settled} settled tasks of the ${arm.arm} arm have a cost`);
    }
  }
  return faults.map((fault) => ({
    ruleId: MODEL_TRIAL_FAULT_RULE_ID, message: `model trial ${trial.id} cannot decide: ${fault}`,
    longMs: STARVED_DAYS * DAY_MS, shortMs: DAY_MS,
  }));
}
