/**
 * lib/risk-judge-trial.ts — W1-T19191: a risk judge that won its exam rules beside the old one first, and goes back by itself.
 *
 * The judge that plan/policy.yaml states is always asked first, so each ruling of a learned judge has the old ruling beside
 * it. INVARIANT the-gate-is-not-looser-in-a-trial: on trial, a stop of either judge stands. After the trial the learned
 * ruling decides, and in one of ten changes that it lets go against the old judge, the old stop stands all the same.
 *
 * Few labels come in, so the way back does not wait for them: no fresh proof for four weeks is enough. A good end does wait:
 * "no confirmed fault let go" says nothing when nobody looked (W1-T19755). Each limit below is set before a trial starts and
 * is written to the ledger with its result.
 */
import { readRiskExamState, type SettledCorpusLocation } from "./judge-replay-settled-corpus.js";
import {
  EXAM_MAX_P, promptWithLesson, signTest, type ExamState, type JudgeBasis, type JudgeSetup, type LearnedJudge,
} from "./risk-judge-exam.js";
import { planRiskJudgeAction, RISK_JUDGE_INPUT_VERSION, type LearnedDiffPrompt, type RiskJudgeAction, type RiskJudgeVerdict, type RiskPolicy } from "./risk-judge.js";

const DAY_MS = 24 * 60 * 60_000;
export const TRIAL_MIN_MS = 14 * DAY_MS;
/** Fewer changes than this ruled on by both judges is too little evidence. */
export const TRIAL_MIN_PAIRS = 20;
/** PRIMARY CONTROL: a trial ends well only with this many of its stops looked at after the fact, whatever the label says. */
export const TRIAL_MIN_LABELS = 5;
/** PRIMARY CONTROL: and one of those labels is no older than this, so that a labeller that broke down on the way is noticed. */
export const TRIAL_LABEL_FRESH_MS = 3 * DAY_MS;
/** PRIMARY CONTROL: at this age a trial with too little evidence ends, and a judge with no fresh proof goes back. */
export const TRIAL_MAX_MS = 28 * DAY_MS;
export const PROOF_EVERY_MS = 7 * DAY_MS;
/** One in this many go-aheads against the old judge is held after the trial. */
const HELD_ONE_IN = 10;

export const judgeBasis = (model: string, policy: Pick<RiskPolicy, "confidenceThreshold">): JudgeBasis =>
  ({ inputVersion: RISK_JUDGE_INPUT_VERSION, model, policyLimit: policy.confidenceThreshold });

export const sameBasis = (a: JudgeBasis, b: JudgeBasis): boolean =>
  a.inputVersion === b.inputVersion && a.model === b.model && a.policyLimit === b.policyLimit;

/** The learned judge in force, or undefined: none, switched off, tried with another prompt, model or limit, or not readable.
 *  One with no fresh proof is off here too, since the measurement that would bring the old judge back may be what stands still. */
export function learnedJudgeInForce(location: SettledCorpusLocation, basis: JudgeBasis, policy: Pick<RiskPolicy, "learnedJudge">, nowMs: number): LearnedJudge | undefined {
  if (policy.learnedJudge === false) return undefined;
  try {
    const { learned } = readRiskExamState(location);
    return learned !== undefined && sameBasis(learned.basis, basis) && nowMs - Date.parse(learned.provenAt) < TRIAL_MAX_MS ? learned : undefined;
  } catch (error) {
    // The error can carry a private path. The judge that policy states rules, as it did before anything was learned.
    console.error(`### rmd: the learned risk judge can't be read, so it is off (${(error as Error)?.name ?? "error"})`);
    return undefined;
  }
}

export interface Ruled { verdict: RiskJudgeVerdict; action: RiskJudgeAction }
/** `verdict` is the one behind `action`, so that whoever settles a stop reads the reasons of the judge that gave it. */
export interface LearnedRuling extends Ruled { fields: Record<string, unknown>; prompt?: string }

const held = (headSha: string): boolean => Number.parseInt(headSha.slice(0, 8), 16) % HELD_ONE_IN === 0;

/** What the gate does, from the old ruling and the learned judge's own. `ask` is one ruling on the exact prompt it gets.
 *  With `readDiff`, the old judge let the change go without its diff. A lesson on trial is asked about that too, and looks at the
 *  diff before it objects, as the old judge does. After the trial, and for a limit, nothing is asked there: a lower limit
 *  can't stop what a higher one lets go. */
export async function ruleWithLearnedJudge(
  learned: LearnedJudge, old: Ruled, at: { headSha: string; prompt: string | undefined; readDiff?: LearnedDiffPrompt }, ask: (prompt: string) => Promise<RiskJudgeVerdict>,
): Promise<LearnedRuling> {
  const name = { learned: learned.name, learned_round: learned.round, learned_phase: learned.phase };
  // A STOP names a consequence for a gate; no learned part takes that back.
  if (old.verdict.gateConsequence === "STOP") return { ...old, fields: {} };
  const ruling = async (setup: JudgeSetup): Promise<Ruled> => {
    let verdict = old.verdict;
    if (setup.lesson !== undefined) {
      if (at.prompt === undefined) throw new Error("the prompt of the old ruling is not known");
      verdict = await ask(promptWithLesson(at.prompt, setup.lesson));
      if (verdict.availability === "unavailable") throw new Error("it gave no ruling");
    }
    return { verdict, action: planRiskJudgeAction(verdict, { confidenceThreshold: setup.limit }) };
  };
  const says = (action: RiskJudgeAction): RiskJudgeAction => ({ ...action, reason: `${action.reason} (${learned.name}, ${learned.phase === "trial" ? "on trial" : "learned"})` });
  try {
    if (at.readDiff !== undefined) {
      const { lesson, limit } = learned.setup;
      if (learned.phase !== "trial" || lesson === undefined || lesson === learned.before?.setup.lesson) return { ...old, fields: {} };
      let mine = await ruling(learned.setup);
      const diff = mine.action.kind === "escalate" && mine.verdict.gateConsequence !== "STOP" ? await at.readDiff(mine.verdict) : undefined;
      let unread: string | undefined;
      if (diff !== undefined) {
        try {
          const verdict = await ask(promptWithLesson(diff, lesson));
          mine = { verdict, action: planRiskJudgeAction(verdict, { confidenceThreshold: limit }) };
        } catch (error) {
          // It has objected already. A second look that brings no ruling takes nothing back.
          unread = String((error as Error)?.message ?? error).slice(0, 200);
        }
      }
      const looked = diff !== undefined && unread === undefined;
      const fields = { ...name, learned_action: mine.action.kind, learned_confidence: mine.verdict.confidence, old_action: old.action.kind, learned_read_diff: looked, ...(unread === undefined ? {} : { learned_diff_unread: unread }) };
      return mine.action.kind === "escalate" ? { ...mine, action: says(mine.action), fields, ...(looked ? { prompt: diff } : {}) } : { ...old, fields };
    }
    const mine = await ruling(learned.setup);
    const fields = { ...name, learned_action: mine.action.kind, learned_confidence: mine.verdict.confidence, old_action: old.action.kind };
    const holds = (action: RiskJudgeAction): boolean => action.kind === "proceed" && old.action.kind === "escalate" && held(at.headSha);
    if (learned.phase === "live") {
      if (holds(mine.action)) return { ...old, fields: { ...fields, learned_held: true } };
      return { ...(mine.action.kind === old.action.kind ? old : { ...mine, action: says(mine.action) }), fields };
    }
    const before = learned.before === undefined ? old : await ruling(learned.before.setup);
    // The judge in force until now keeps its own one in ten while another is on trial beside it.
    if (holds(before.action)) return { ...old, fields: { ...fields, learned_held: true } };
    if (before.action.kind === "escalate" || mine.action.kind !== "escalate") return { ...before, fields };
    return { ...mine, action: says(mine.action), fields };
  } catch (error) {
    // The old ruling is there, so nothing waits. The row says that the learned judge did not rule.
    return { ...old, fields: { ...name, learned_unavailable: String((error as Error)?.message ?? error).slice(0, 200) } };
  }
}

export interface LearnedReview { result: "stays" | "ends-well" | "goes-back"; reason: string; bar: boolean; counts: Record<string, number> }

/** Judge the learned judge from the ledger: its own rulings since it started, and the labels its changes got. */
export function reviewLearnedJudge(learned: LearnedJudge, rows: Iterable<Readonly<Record<string, unknown>>>, nowMs: number): LearnedReview {
  const rulings = new Map<string, { mine: unknown; old: unknown }>();
  const labels = new Map<string, { label: unknown; byMain: boolean; at: number }>();
  for (const row of rows) {
    const key = `${String(row.pr_number)}@${String(row.head_sha)}`;
    if (row.learned_round === learned.round && row.learned === learned.name && row.learned_action !== undefined) {
      rulings.set(key, { mine: row.learned_action, old: row.old_action });
    } else if (row.step === "risk_judge.stop_checked") {
      const byMain = row.decided_by === "main_check";
      // The check against main outranks the second model, whichever came later.
      if (byMain || labels.get(key)?.byMain !== true) labels.set(key, { label: row.label, byMain, at: Date.parse(String(row.ts)) });
    }
  }
  let missed = 0;
  let fewer = 0;
  let more = 0;
  const labelledAt: number[] = [];
  for (const [key, { mine, old }] of rulings) {
    const { label, at } = labels.get(key) ?? {};
    if (at !== undefined && (mine === "escalate" || old === "escalate")) labelledAt.push(at);
    if (label === "confirmed" && mine === "proceed") missed++;
    if (label === "false_alarm" && mine === "proceed" && old === "escalate") fewer++;
    if (label === "false_alarm" && mine === "escalate" && old === "proceed") more++;
  }
  const counts = { ruled_by_both: rulings.size, confirmed_let_go: missed, false_alarms_fewer: fewer, false_alarms_more: more, stops_labelled: labelledAt.length };
  const back = (reason: string, bar: boolean): LearnedReview => ({ result: "goes-back", reason, bar, counts });
  if (missed > 0) return back(`it let ${missed} confirmed faults go`, true);
  if (more > 0 && signTest(more, fewer) <= EXAM_MAX_P) return back(`it raised ${more} false alarms that the old judge did not, and ${fewer} fewer`, true);
  if (nowMs - Date.parse(learned.provenAt) >= TRIAL_MAX_MS) return back("for four weeks nothing showed that it still finds the known faults", false);
  const age = nowMs - Date.parse(learned.since);
  if (learned.phase === "live" || age < TRIAL_MIN_MS) return { result: "stays", reason: "no fault let go", bar: false, counts };
  const missing = rulings.size < TRIAL_MIN_PAIRS ? `${rulings.size} of ${TRIAL_MIN_PAIRS} changes ruled on by both`
    : labelledAt.length < TRIAL_MIN_LABELS ? `${labelledAt.length} of ${TRIAL_MIN_LABELS} stops labelled`
      : !labelledAt.some((at) => nowMs - at <= TRIAL_LABEL_FRESH_MS) ? "no stop labelled in the last three days"
        : !(Date.parse(learned.provenAt) > Date.parse(learned.since)) ? "the known faults not asked again since it began" : undefined;
  if (missing === undefined) {
    return { result: "ends-well", reason: `${rulings.size} changes ruled on by both, ${labelledAt.length} stops labelled and no confirmed fault let go`, bar: false, counts };
  }
  if (age < TRIAL_MAX_MS) return { result: "stays", reason: missing, bar: false, counts };
  return back(`too little evidence in four weeks: ${missing}`, false);
}

/** The state after a way back: the judge before it, or the one policy states. A limit that failed is not tried again. */
export function withoutLearnedJudge(state: ExamState, bar: boolean, nowIso: string): ExamState {
  const { learned, ...rest } = state;
  const before = learned?.before;
  const limitChanged = learned !== undefined && learned.setup.limit !== (before?.setup.limit ?? learned.basis.policyLimit);
  return {
    ...rest,
    ...(bar && limitChanged ? { barredLimit: Math.max(state.barredLimit ?? 0, learned.setup.limit) } : {}),
    ...(before === undefined ? {} : { learned: { ...before, provenAt: nowIso } }),
  };
}

export const afterGoodTrial = (state: ExamState, learned: LearnedJudge): ExamState => ({ ...state, learned: { ...learned, phase: "live" } });
