/**
 * lib/skill-eval.ts — the held-out skill eval for a skill-workshop draft: the task SELECTOR (phase 2 of 5)
 * and the RUNNER with its verdict (phase 3 of 5).
 *
 * A self-generated skill averages about zero benefit unless it is tested on tasks it never saw
 * (SkillsBench, SkillLearnBench). Operator ruling 2026-10-13: every draft is attempted with and
 * without the skill on K = 3 held-out tasks × R = 2 trials per arm before it reaches the inbox.
 * A sealed, never-pushed attempt of an unapproved draft is not a release.
 *
 * The selector is pure. The draft is frozen first, because its sha256 seeds the draw. The runner
 * spends, so it refuses unless the operator passed --confirm-spend (or the fleet passed the operator's standing
 * approval, W1-T13861) and the fleet is up with measured headroom below the limit, and it
 * dispatches only through an injected sealed dispatcher. Every refusal is a value the caller sees,
 * never an empty success. The drafter (skill-workshop.ts, workflow-mining.ts) must never import this
 * module or golden-corpus.ts; the dependency-cruiser rule `drafter-never-sees-held-out-set` refuses that edge.
 */
import { createHash } from "node:crypto";
import { heldOutLeaks, type CorpusProofOutcome, type GoldenCorpusItem, type ReplayGate, type ReplayIdleSignal } from "./golden-corpus.js";
import { HEADROOM_LIMIT_PCT, headroomExhausted } from "./headroom.js";
import { gradeHeadWithReviewerExecutor, PAIRED_ATTEMPT_MAX_BUDGET_USD, type PairedAttemptDispatch, type PairedAttemptRequest,
  type PairedAttemptResult, type PairedGrade, type PairedGrader } from "./paired-trial.js";
import { promotionFloor } from "./promotion-bars.js";
import { replayOptIn } from "./replay-harness.js";
import { createSkillEvalControl, type SkillEvalControl, type SkillEvalControlInput } from "./skill-eval-control.js";

/** K: held-out tasks per draft, per the operator's 2026-10-13 ruling. A promotion bar: scripts/promotion-floors-baseline.json's
 *  `skillEvalHeldOutTasks` (src/lib/promotion-bars.ts), like {@link SKILL_EVAL_TRIALS_PER_ARM} and {@link SKILL_EVAL_MIN_MEAN_GAIN}. */
export const SKILL_EVAL_HELD_OUT_TASKS = promotionFloor("skillEvalHeldOutTasks");

/** Task types a held-out attempt can run: the sealed attempt path renders `renderImplementPrompt`. */
export const SKILL_EVAL_ATTEMPTABLE_TASK_TYPES: readonly string[] = ["implement"];

/** Picks `k` of `eligible`, deterministically from `seed`. A seam so a test can reach the overlap refusal. */
export type HeldOutDraw = (eligible: readonly GoldenCorpusItem[], seed: string, k: number) => GoldenCorpusItem[];

export interface HeldOutSelectionInput {
  corpus: readonly GoldenCorpusItem[];
  draft: { markdown: string; taskType: string };
  /** The draft's supporting tasks, the mined workflow's tasks, and every task merged in the mining window. */
  excludedTaskIds: Iterable<string>;
  k?: number;
  draw?: HeldOutDraw;
}

export type HeldOutRefusalReason =
  | "invalid-k"
  | "type-not-attemptable"
  | "proof-text-leak"
  | "task-id-leak"
  | "too-few-eligible"
  | "excluded-task-selected";

export interface HeldOutSelected {
  ok: true;
  items: GoldenCorpusItem[];
  draftSha256: string;
  heldOutSetHash: string;
  eligibleCount: number;
}

/** `taskIds` names the tasks behind the refusal: the leaked or overlapping ids, or the eligible ones. */
export interface HeldOutRefused {
  ok: false;
  reason: HeldOutRefusalReason;
  detail: string;
  taskIds: string[];
  draftSha256: string;
  eligibleCount: number;
}

export type HeldOutSelection = HeldOutSelected | HeldOutRefused;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The default draw: rank every eligible task by sha256(seed, taskId) and take the lowest `k`. */
export function seededHeldOutDraw(eligible: readonly GoldenCorpusItem[], seed: string, k: number): GoldenCorpusItem[] {
  return eligible
    .map((item) => ({ item, rank: sha256(`${seed}\n${item.taskId}`) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0))
    .slice(0, k)
    .map((r) => r.item);
}

/** A sha256 over the sorted task ids, so the same set hashes the same whatever order it was drawn in. */
export function heldOutSetHash(taskIds: readonly string[]): string {
  return sha256([...taskIds].sort().join("\n"));
}

/** Does `text` name `taskId` as a whole token? `W1-T12` inside `W1-T123` is a different task. */
function namesTaskId(text: string, taskId: string): boolean {
  const escaped = taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`).test(text);
}

/**
 * Select the held-out tasks a draft is attempted on. Keeps corpus items of the draft's own task type
 * that the caller did not exclude, then refuses a draft that leaks any eligible task's proof text or
 * id, refuses fewer than `k` eligible tasks, and draws `k` seeded by the draft's sha256.
 */
export function selectHeldOutTasks(opts: HeldOutSelectionInput): HeldOutSelection {
  const k = opts.k ?? SKILL_EVAL_HELD_OUT_TASKS;
  const draftSha256 = sha256(opts.draft.markdown);
  const excluded = new Set(opts.excludedTaskIds);
  const eligible = opts.corpus.filter((item) => item.spec?.type === opts.draft.taskType && !excluded.has(item.taskId));
  const refuse = (reason: HeldOutRefusalReason, detail: string, taskIds: string[]): HeldOutRefused => ({
    ok: false, reason, detail, taskIds, draftSha256, eligibleCount: eligible.length,
  });
  if (!Number.isInteger(k) || k < 1) return refuse("invalid-k", `k must be a positive integer, got ${k}`, []);
  if (!SKILL_EVAL_ATTEMPTABLE_TASK_TYPES.includes(opts.draft.taskType)) {
    return refuse("type-not-attemptable", `a sealed attempt cannot run a ${opts.draft.taskType} task`, []);
  }
  const proofLeaks = heldOutLeaks(opts.draft.markdown, eligible);
  if (proofLeaks.length > 0) return refuse("proof-text-leak", "the draft quotes an eligible task's held-out proof", proofLeaks);
  const idLeaks = eligible.filter((item) => namesTaskId(opts.draft.markdown, item.taskId)).map((item) => item.taskId);
  if (idLeaks.length > 0) return refuse("task-id-leak", "the draft names an eligible task id", idLeaks);
  if (eligible.length < k) {
    return refuse("too-few-eligible", `${eligible.length} eligible ${opts.draft.taskType} task(s), need ${k}`, eligible.map((i) => i.taskId));
  }
  const items = (opts.draw ?? seededHeldOutDraw)(eligible, draftSha256, k);
  const overlap = items.filter((item) => excluded.has(item.taskId)).map((item) => item.taskId);
  if (overlap.length > 0) return refuse("excluded-task-selected", "the draw returned a task the caller excluded", overlap);
  return { ok: true, items, draftSha256, heldOutSetHash: heldOutSetHash(items.map((i) => i.taskId)), eligibleCount: eligible.length };
}

/** R: trials per arm per held-out task, per the operator's 2026-10-13 ruling. */
export const SKILL_EVAL_TRIALS_PER_ARM = promotionFloor("skillEvalTrialsPerArm");

/** The mean with-skill minus without-skill pass rate a draft must EXCEED; at 0 any gain passes and none refuses. */
export const SKILL_EVAL_MIN_MEAN_GAIN = promotionFloor("skillEvalMinMeanGain");

/** The two arms. They share one pinned stack; the draft in the prompt's skills part is the only difference. */
export const SKILL_EVAL_ARMS = ["with-skill", "without-skill"] as const;
export type SkillEvalArm = (typeof SKILL_EVAL_ARMS)[number];

/** PRIMARY CONTROL on one draft's eval spend: K tasks × R trials × 2 arms × the per-attempt BACKSTOP
 *  `PAIRED_ATTEMPT_MAX_BUDGET_USD` (12 × $15 = $180). A run that could exceed it refuses before any dispatch. */
export const SKILL_EVAL_MAX_SPEND_USD = SKILL_EVAL_HELD_OUT_TASKS * SKILL_EVAL_TRIALS_PER_ARM * SKILL_EVAL_ARMS.length
  * PAIRED_ATTEMPT_MAX_BUDGET_USD;

export const SKILL_EVAL_STEPS = { attempt: "skill_eval.attempt", result: "skill_eval.result", refused: "skill_eval.refused", cancelled: "skill_eval.cancelled" } as const;

/** One attempt's place in a task's run order: `trial` is its block, `position` its slot within the block. */
export interface SkillEvalSlot {
  arm: SkillEvalArm;
  trial: number;
  position: 0 | 1;
}

/**
 * A task's attempt order: R blocks of one attempt per arm. The seed (the draft's sha256) picks the arm that opens the
 * first block and the blocks alternate (A B, B A), so neither arm always runs first and, with R even, both arms sit
 * at the same mean position in time.
 */
export function skillEvalTrialOrder(seed: string, taskId: string): SkillEvalSlot[] {
  const first: SkillEvalArm = Number.parseInt(sha256(`${seed}\n${taskId}`).slice(0, 8), 16) % 2 === 0 ? "with-skill" : "without-skill";
  const second: SkillEvalArm = first === "with-skill" ? "without-skill" : "with-skill";
  return Array.from({ length: SKILL_EVAL_TRIALS_PER_ARM }, (_, trial) => (trial % 2 === 0 ? [first, second] : [second, first])
    .map((arm, position) => ({ arm, trial, position: position as 0 | 1 }))).flat();
}

/** One graded attempt. `verdict` is unmeasurable for a breach, a missing head, a failure or an unmeasurable grade. */
export interface SkillEvalAttempt {
  taskId: string;
  arm: SkillEvalArm;
  trial: number;
  position: 0 | 1;
  verdict: CorpusProofOutcome;
  /** Null when the dispatcher reported no cost; 0 for an attempt the spend ceiling kept from dispatching. */
  costUsd: number | null;
  servedModel: string | null;
  breach: string | null;
  headSha: string | null;
  reasons: string[];
}

export interface SkillEvalTaskRate {
  taskId: string;
  /** False when any of the task's attempts was unmeasurable, or an arm has none. Its rates are then null. */
  measurable: boolean;
  passRateWith: number | null;
  passRateWithout: number | null;
}

export type SkillEvalVerdictReason = "held-out-benefit" | "too-few-measurable-tasks" | "no-benefit" | "per-task-regression";

export interface SkillEvalVerdict {
  verdict: "pass" | "refuse";
  reason: SkillEvalVerdictReason;
  detail: string;
  perTask: SkillEvalTaskRate[];
  /** Mean over measurable tasks of (with-skill pass rate − without-skill pass rate); null when none is measurable. */
  delta: number | null;
  /** Exact one-sided Fisher p-value for pooled measurable attempts, or null when none were measurable. */
  pValueOneSided: number | null;
  tasksImproved: string[];
  tasksMeasured: number;
  measurableTasks: number;
  totalCostUsd: number;
}

/** Upper hypergeometric tail conditional on the pooled pass count and the two arm sizes. */
function pooledPassPValue(withPasses: number, withTrials: number, withoutPasses: number, withoutTrials: number): number {
  const passes = withPasses + withoutPasses;
  const trials = withTrials + withoutTrials;
  if (withPasses === Math.max(0, passes - withoutTrials)) return 1;
  const ln = [0];
  for (let i = 1; i <= trials; i += 1) ln.push(ln[i - 1]! + Math.log(i));
  const lnChoose = (n: number, k: number): number => ln[n]! - ln[k]! - ln[n - k]!;
  const denominator = lnChoose(trials, withTrials);
  let tail = 0;
  for (let k = withPasses; k <= Math.min(withTrials, passes); k += 1) {
    tail += Math.exp(lnChoose(passes, k) + lnChoose(trials - passes, withTrials - k) - denominator);
  }
  return Math.min(1, tail);
}

/**
 * The draft's verdict over its attempts. It refuses when fewer than K tasks are measurable (a task with any
 * unmeasurable attempt is unmeasurable, never a win), when the mean delta is ≤ 0, or when any task's with-skill
 * pass rate is below its without-skill rate, whatever the mean.
 */
export function skillEvalVerdict(attempts: readonly Pick<SkillEvalAttempt, "taskId" | "arm" | "verdict" | "costUsd">[]): SkillEvalVerdict {
  const pooled = { withPasses: 0, withTrials: 0, withoutPasses: 0, withoutTrials: 0 };
  const scored = [...new Set(attempts.map((a) => a.taskId))].map((taskId) => {
    const own = attempts.filter((a) => a.taskId === taskId);
    const count = (arm: SkillEvalArm) => {
      const runs = own.filter((a) => a.arm === arm);
      return { trials: runs.length, passes: runs.filter((a) => a.verdict === "pass").length };
    };
    const withSkill = count("with-skill"), withoutSkill = count("without-skill");
    if (withSkill.trials === 0 || withoutSkill.trials === 0 || own.some((a) => a.verdict === "unmeasurable")) {
      return { row: { taskId, measurable: false, passRateWith: null, passRateWithout: null }, diff: null };
    }
    pooled.withPasses += withSkill.passes;
    pooled.withTrials += withSkill.trials;
    pooled.withoutPasses += withoutSkill.passes;
    pooled.withoutTrials += withoutSkill.trials;
    const passRateWith = withSkill.passes / withSkill.trials;
    const passRateWithout = withoutSkill.passes / withoutSkill.trials;
    return { row: { taskId, measurable: true, passRateWith, passRateWithout }, diff: passRateWith - passRateWithout };
  });
  const perTask = scored.map((s) => s.row);
  const diffs = scored.flatMap((s) => (s.diff === null ? [] : [{ taskId: s.row.taskId, diff: s.diff }]));
  const delta = diffs.length === 0 ? null : diffs.reduce((sum, d) => sum + d.diff, 0) / diffs.length;
  const pValueOneSided = diffs.length === 0 ? null
    : pooledPassPValue(pooled.withPasses, pooled.withTrials, pooled.withoutPasses, pooled.withoutTrials);
  const tasksImproved = diffs.filter((d) => d.diff > 0).map((d) => d.taskId);
  const base = { perTask, delta, pValueOneSided, tasksImproved, tasksMeasured: diffs.length, measurableTasks: diffs.length,
    totalCostUsd: attempts.reduce((sum, a) => sum + (a.costUsd ?? 0), 0) };
  const refuse = (reason: SkillEvalVerdictReason, detail: string): SkillEvalVerdict => ({ verdict: "refuse", reason, detail, ...base });
  if (delta === null || diffs.length < SKILL_EVAL_HELD_OUT_TASKS) {
    return refuse("too-few-measurable-tasks", `${diffs.length} of ${SKILL_EVAL_HELD_OUT_TASKS} held-out tasks were measurable`);
  }
  if (delta <= SKILL_EVAL_MIN_MEAN_GAIN) return refuse("no-benefit", `the mean with-skill minus without-skill pass rate is ${delta}`);
  const regressed = diffs.filter((d) => d.diff < 0).map((d) => d.taskId);
  if (regressed.length > 0) return refuse("per-task-regression", `the draft lowers the pass rate on ${regressed.join(", ")}`);
  return { verdict: "pass", reason: "held-out-benefit", detail: `mean pass-rate gain ${delta} with no task regressed`, ...base };
}

/**
 * W1-T13861: the operator's standing approval (2026-11-19) for the fleet to run a held-out eval by itself, inside the
 * spend limits that already exist. It is a value in code only: {@link runSkillEval} accepts exactly this object, by
 * identity, so no argv, environment variable or config file can produce it, not even a copy with the same text.
 */
export const SKILL_EVAL_STANDING_APPROVAL: Readonly<{ ref: string }> = Object.freeze({ ref: "operator-session#skill-eval-runs-itself-2026-11-19" });

export interface SkillEvalRunInput {
  selection: HeldOutSelected;
  draftMarkdown: string;
  /** One dispatcher per held-out task. Both arms start at `item.baseSha`, with the draft in the with-skill arm's skills part. */
  dispatcherFor: (item: GoldenCorpusItem) => PairedAttemptDispatch<SkillEvalArm>;
  /** The one stack both arms run on. */
  stack: Pick<PairedAttemptRequest<SkillEvalArm>, "pin" | "revisions" | "stackEvidence">;
  /** Absent: the item's proofs through the reviewer's own executor. */
  grade?: PairedGrader;
  /** The invocation's argv: the run spends only with `--confirm-spend` (`replayOptIn`), or with the standing approval. */
  argv: readonly string[];
  /** W1-T13861: in place of `--confirm-spend`, only when it is {@link SKILL_EVAL_STANDING_APPROVAL} itself. Every other
   *  check (the capacity gate, the draft, the held-out task count, the spend ceiling) still applies unchanged. */
  standingApproval?: Readonly<{ ref: string }>;
  idle: ReplayIdleSignal;
  log: (step: string, row: Record<string, unknown>) => void;
  /** Default OFF. A fixed whole-loop cancellation control, never capacity-release authority. */
  control?: SkillEvalControlInput;
}

export type SkillEvalRunRefusal = "spend-not-confirmed" | "fleet-not-idle" | "draft-not-selected" | "too-few-held-out-tasks"
  | "over-spend-ceiling" | "invalid-run-control";

export type SkillEvalRun =
  | { state: "refused"; reason: SkillEvalRunRefusal; detail: string; dispatched: 0 }
  | { state: "evaluated"; verdict: SkillEvalVerdict; attempts: SkillEvalAttempt[] }
  | CancelledSkillEval;
export type CancelledSkillEval = { state: "cancelled"; attempts: SkillEvalAttempt[]; detail: string;
  /** Cancellation/SDK settlement is not positive proof that dependencies, graders and detached descendants are gone. */
  capacityReleaseAllowed: false };

/** A failure's label with its own message, bounded, so a paid attempt that died says why in its ledger row. */
const failureReason = (label: string, error: unknown): string =>
  `${label}: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;

async function runSkillEvalAttempt(input: SkillEvalRunInput, item: GoldenCorpusItem, slot: SkillEvalSlot,
  dispatch: PairedAttemptDispatch<SkillEvalArm>, control?: SkillEvalControl): Promise<SkillEvalAttempt> {
  const draftSha256 = input.selection.draftSha256;
  const reasons: string[] = [];
  let attempt: PairedAttemptResult | null = null;
  try {
    attempt = await dispatch({ pilotId: `skill-eval-${draftSha256.slice(0, 16)}`, taskId: item.taskId, arm: slot.arm,
      pairId: `skill-eval-${sha256(`${draftSha256}\0${item.taskId}\0${slot.trial}`).slice(0, 16)}`, position: slot.position,
      ...input.stack, isolation: { worktree: "fresh-detached", push: false, openPr: false, merge: false },
      ...(control === undefined ? {} : { signal: control.signal }) });
  } catch (error) {
    const reason = failureReason("attempt-failed", error);
    reasons.push(reason);
  }
  const breach = attempt?.pushedRef || attempt?.prUrl || attempt?.breach || null;
  const headDir = breach === null ? attempt?.headDir ?? null : null;
  let grade: PairedGrade | null = null;
  if (control?.checkpoint() === false) reasons.push("eval-cancelled");
  else if (breach !== null) reasons.push("isolation-breach");
  else if (attempt !== null && headDir === null) reasons.push("no-head");
  else if (headDir !== null) {
    try {
      grade = await (input.grade ?? ((req) => gradeHeadWithReviewerExecutor(req.criteria, req.headDir)))({ taskId: item.taskId,
        headDir, criteria: item.proofs });
    } catch (error) {
      const reason = failureReason("grading-failed", error);
      reasons.push(reason);
    }
  }
  if (control?.checkpoint() === false && !reasons.includes("eval-cancelled")) reasons.push("eval-cancelled");
  if (grade?.verdict === "unmeasurable") reasons.push(`ungradeable:${grade.reasons.join("+")}`);
  const verdict: CorpusProofOutcome = grade !== null && reasons.length === 0 ? grade.verdict : "unmeasurable";
  try { await attempt?.cleanup?.(); }
  catch (error) {
    const reason = failureReason("cleanup-failed", error);
    reasons.push(reason);
    control?.cancel(`eval-cleanup-unverified: ${reason}`);
  }
  return { taskId: item.taskId, ...slot, verdict: reasons.some(reason => reason.startsWith("cleanup-failed:")) || control?.checkpoint() === false ? "unmeasurable" : verdict,
    costUsd: attempt?.costUsd ?? null, servedModel: attempt?.servedModel ?? null,
    breach, headSha: attempt?.headSha ?? null, reasons };
}

/**
 * The capacity gate a skill eval reads: the fleet is up and measured headroom is below the limit on every window.
 * It does not ask for quiet mode. An unmeasured liveness or headroom refuses.
 */
export function skillEvalCapacityGate(signal: ReplayIdleSignal, limitPct: number = HEADROOM_LIMIT_PCT): ReplayGate {
  if (signal.liveness === undefined) return { enabled: false, reason: "refusing a skill eval: fleet liveness was not measured" };
  if (signal.liveness.state !== "up") return { enabled: false, reason: `refusing a skill eval: the fleet is ${signal.liveness.state}` };
  if (signal.headroom === undefined) return { enabled: false, reason: "refusing a skill eval: headroom was not measured" };
  const over = headroomExhausted(signal.headroom, limitPct);
  if (over !== null) return { enabled: false, reason: `refusing a skill eval: ${over.window} is at ${over.percentUsed}% (limit ${limitPct}%)` };
  return { enabled: true, reason: "the fleet is up and measured headroom is below the limit" };
}

/**
 * Attempt the draft on each held-out task, R trials per arm in {@link skillEvalTrialOrder}, grade every head and
 * clean it up, log one `skill_eval.attempt` row per attempt and one `skill_eval.result` row, and return the verdict.
 * Refuses, having dispatched nothing, without `--confirm-spend`, when the capacity gate is closed, when the draft is not
 * the one the selection was drawn for, or when the attempts could exceed {@link SKILL_EVAL_MAX_SPEND_USD}.
 */
async function skillEvalRun(input: SkillEvalRunInput, control?: SkillEvalControl): Promise<SkillEvalRun> {
  const { selection } = input;
  const tag = { draft_sha256: selection.draftSha256, held_out_set_hash: selection.heldOutSetHash };
  const refuse = (reason: SkillEvalRunRefusal, detail: string): SkillEvalRun => {
    input.log(SKILL_EVAL_STEPS.refused, { ...tag, reason, detail });
    return { state: "refused", reason, detail, dispatched: 0 };
  };
  const optIn = spendApproval(input);
  if (!optIn.enabled) return refuse("spend-not-confirmed", optIn.reason);
  const capacity = skillEvalCapacityGate(input.idle);
  if (!capacity.enabled) return refuse("fleet-not-idle", capacity.reason);
  if (sha256(input.draftMarkdown) !== selection.draftSha256) {
    return refuse("draft-not-selected", "the draft's sha256 is not the one that drew this held-out set");
  }
  const tasks = selection.items.length;
  if (tasks < SKILL_EVAL_HELD_OUT_TASKS) return refuse("too-few-held-out-tasks", `${tasks} held-out task(s), a pass needs ${SKILL_EVAL_HELD_OUT_TASKS}`);
  const planned = tasks * SKILL_EVAL_TRIALS_PER_ARM * SKILL_EVAL_ARMS.length;
  if (planned * PAIRED_ATTEMPT_MAX_BUDGET_USD > SKILL_EVAL_MAX_SPEND_USD) {
    return refuse("over-spend-ceiling", `${planned} attempts at up to $${PAIRED_ATTEMPT_MAX_BUDGET_USD} each could exceed $${SKILL_EVAL_MAX_SPEND_USD}`);
  }
  const attempts: SkillEvalAttempt[] = [];
  let committedUsd = 0;
  let cleanupUnverified: string | undefined;
  attemptsLoop: for (const item of selection.items) {
    if (control?.checkpoint() === false) break;
    const dispatch = input.dispatcherFor(item);
    for (const slot of skillEvalTrialOrder(selection.draftSha256, item.taskId)) {
      if (control?.checkpoint() === false) break attemptsLoop;
      // An unreported cost counts at the cap. An attempt that overshot its budget can leave too little room for one more.
      const attempt = committedUsd + PAIRED_ATTEMPT_MAX_BUDGET_USD > SKILL_EVAL_MAX_SPEND_USD
        ? { taskId: item.taskId, ...slot, verdict: "unmeasurable" as const, costUsd: 0, servedModel: null, breach: null, headSha: null,
          reasons: ["spend-ceiling-reached"] }
        : await runSkillEvalAttempt(input, item, slot, dispatch, control);
      committedUsd += attempt.costUsd ?? PAIRED_ATTEMPT_MAX_BUDGET_USD;
      attempts.push(attempt);
      input.log(SKILL_EVAL_STEPS.attempt, { ...tag, task_id: attempt.taskId, arm: attempt.arm, trial: attempt.trial,
        position: attempt.position, verdict: attempt.verdict, cost_usd: attempt.costUsd, served_model: attempt.servedModel,
        breach: attempt.breach, head_sha: attempt.headSha, reasons: attempt.reasons });
      cleanupUnverified = attempt.reasons.find(reason => reason.startsWith("cleanup-failed:"));
      if (cleanupUnverified !== undefined) break attemptsLoop;
    }
  }
  if (cleanupUnverified !== undefined || control?.checkpoint() === false) {
    const detail = cleanupUnverified === undefined ? String(control!.signal.reason).slice(0, 200) : `eval-cleanup-unverified: ${cleanupUnverified}`;
    input.log(SKILL_EVAL_STEPS.cancelled, { ...tag, detail, attempts: attempts.length, committed_usd: committedUsd,
      capacity_release_allowed: false, termination: "unverified" });
    return { state: "cancelled", attempts, detail, capacityReleaseAllowed: false };
  }
  const verdict = skillEvalVerdict(attempts);
  input.log(SKILL_EVAL_STEPS.result, { ...tag, verdict: verdict.verdict, reason: verdict.reason, detail: verdict.detail,
    per_task: verdict.perTask, delta: verdict.delta, measurable_tasks: verdict.measurableTasks, total_cost_usd: verdict.totalCostUsd,
    pValueOneSided: verdict.pValueOneSided, tasksImproved: verdict.tasksImproved, tasksMeasured: verdict.tasksMeasured,
    attempts: attempts.length });
  return { state: "evaluated", verdict, attempts };
}

/** Consent to spend: `--confirm-spend` in argv, or the standing approval passed as the code value itself. */
function spendApproval(input: Pick<SkillEvalRunInput, "argv" | "standingApproval">): { enabled: boolean; reason: string } {
  if (input.standingApproval === SKILL_EVAL_STANDING_APPROVAL) return { enabled: true, reason: `standing approval ${SKILL_EVAL_STANDING_APPROVAL.ref}` };
  return replayOptIn(input.argv);
}

/** Optional fixed whole-loop control is inert when absent and cannot bypass capacity/spend gates.
 * Synchronous setup/grading and escaped descendants still require an independently qualified
 * whole-process boundary. No successful or cancelled return here releases a capacity lease. */
export async function runSkillEval(input: SkillEvalRunInput): Promise<SkillEvalRun> {
  if (!spendApproval(input).enabled) return skillEvalRun(input);
  let control: SkillEvalControl | undefined;
  try { control = createSkillEvalControl(input.control); }
  catch (error) {
    const detail = failureReason("invalid-run-control", error);
    input.log(SKILL_EVAL_STEPS.refused, { reason: "invalid-run-control", detail });
    return { state: "refused", reason: "invalid-run-control", detail, dispatched: 0 };
  }
  try { return await skillEvalRun(input, control); }
  finally { control?.dispose(); }
}
