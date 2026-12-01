import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fixedClock } from "./clock.js";
import { NEVER_ROTATE_FILENAME } from "./log-rotation.js";
import { prUrlKey } from "./ledger-carry.js";
import { createLedgerRotationMemo, fingerprintLedgerLine, openLedgerUnion, readLedgerUnionRecordsMemoized } from "./ledger-union.js";
import { betaDraw, DISPATCH_VALUE_PRIOR_WEIGHT } from "./dispatch-value.js";

/**
 * W1-T5535: THE FIX LANE LEARNS WHICH ARM'S ROUNDS THE HARNESS ACCEPTS.
 *
 * Measured over 2026-09-26..10-03, the fix lane's harness refused 62% of codex/gpt-6.1-sol rounds and
 * 22% of claude-sonnet-5 ones, while the auction weighed only subscription headroom. This module folds
 * `fix.done` rows into per-arm evidence and turns it into a seeded Thompson draw per arm. It is PURE:
 * rows in, numbers out. The auction mixes those draws with its own headroom probabilities
 * (`selectWorkerProvider`'s `mixing` input); only `runFixRung` ever supplies them, so every other lane
 * routes exactly as before.
 */
export const FIX_ROUTING_LEARNER = "fix-acceptance/v1";

/** Rounds fade by this half-life, so there is no window edge and an old failure stops suppressing an arm. */
export const FIX_ROUTING_HALF_LIFE_MS = 72 * 3_600_000;

/** How far back the ledger read reaches: about five half-lives, past which a round weighs under 4%. */
export const FIX_ROUTING_READ_WINDOW_MS = 14 * 24 * 3_600_000;

/** Pseudo-rounds of fix-lane-wide evidence each arm starts from (the dispatch-value.ts pooled-prior pattern). */
export const FIX_ROUTING_PRIOR_WEIGHT = DISPATCH_VALUE_PRIOR_WEIGHT;

/** What one fix round is worth: refused by the harness, pushed but CI red, or pushed and CI not red. */
export const FIX_ROUND_REWARD = { refused: 0, ciNotGreen: 0.5, accepted: 1 } as const;

const PRIOR_MEAN_EPSILON = 1e-3;

type Row = Record<string, unknown>;

export interface FixArmStats {
  provider: string;
  model: string;
  rounds: number;
  /** Decay-weighted reward earned. */
  acceptedWeight: number;
  /** Decay-weighted reward not earned. */
  refusedWeight: number;
  /** Total decay weight: the arm's effective sample size. */
  nEff: number;
}

export interface FixArmEvidence {
  arms: FixArmStats[];
  /** `fix.done` rows with no provider or no selected_model: counted, never pooled into an arm. */
  unattributedExcluded: number;
  /** W1-T6028: rounds whose worker a signal ended with nothing pushed: counted, never pooled into an arm. */
  signalExcluded: number;
  infrastructureExcluded: number;
  /** W1-T9618: rounds whose commit never reached the remote: a push or credential fault, not the arm's work. */
  pushFailedExcluded: number;
  /** Pooled fix-lane acceptance mean, the prior's centre. */
  priorMean: number;
  priorWeight: number;
  halfLifeMs: number;
  /** W1-T15387: present only when the caller named a context; per arm key (provider NUL model), each level's evidence. */
  context?: { routed: FixRoutingContext; levels: Map<string, FixContextEvidence> };
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

/**
 * W1-T15387: THE KIND OF RED A ROUND WAS SENT AGAINST. An enum, never free text: a check name or claim a PR controls can
 * only choose among these, so it can neither grow the key space without bound nor reach a prompt.
 */
const FIX_RED_KINDS = ["ci", "codeql", "review-proof", "review-semantic", "conflict", "other"] as const;
export type FixRedKind = (typeof FIX_RED_KINDS)[number];

const isFixRedKind = (value: unknown): value is FixRedKind => FIX_RED_KINDS.some(kind => kind === value);

/** A round's red and PR identity. The bucket counts the task's same-kind dispatches, capped at 3. */
export interface FixRoutingContext {
  taskId?: string;
  prUrl?: string;
  kind: FixRedKind;
  /** For `ci`, the canonical set of exact failing check names; otherwise "". */
  family: string;
  roundBucket: 1 | 2 | 3;
}

/** One context level's decay-weighted evidence for one arm. */
export interface FixLevelStats { acceptedWeight: number; refusedWeight: number; nEff: number; rounds: number }

/** W1-T15387: the levels below an arm, finest last. A level with no rounds is skipped, so it changes nothing. */
export const FIX_CONTEXT_LEVELS = ["kind", "family", "local"] as const;
export type FixContextLevel = (typeof FIX_CONTEXT_LEVELS)[number];
/** One arm's context evidence: each level's rounds, and `lifted`, their decayed weight taken out of the arm's base. */
export type FixContextEvidence = Partial<Record<FixContextLevel | "lifted", FixLevelStats>>;

// Display names cannot distinguish static jobs from matrix jobs.
const CODEQL_CHECK = /^(?:codeql(?: alert #\d+(?: \(.+\))?)?|security-merge-policy)$/i;
const SYNTHETIC_TASK_ID = /^(?:unfiled|pr-\d+|retro|(?:triage|plan|approve)-.+)$/i;

function filedRoutingTask(taskId: string | undefined): string | undefined {
  return taskId && !SYNTHETIC_TASK_ID.test(taskId) ? taskId : undefined;
}

function checkNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((f: unknown) => {
    const name = typeof f === "string" ? f : f && typeof f === "object" ? text((f as Row).check) ?? text((f as Row).name) : undefined;
    return name?.trim() ? [name] : [];
  });
}

/**
 * W1-T15387: a round's red kind and family from its `fix.dispatch` fields (or the same fields the rung holds before it
 * spawns). PURE. A conflict mode, a CodeQL check, a CI check, a reviewer-side proof failure, then any unmet claim.
 */
export function fixRedKindOf(fields: { mode?: unknown; ci_failures?: unknown; unmet_claims?: unknown;
  reviewer_proof_failures?: unknown; conflicted_files?: unknown }): { kind: FixRedKind; family: string } {
  if (fields.mode === "merge-conflict") return { kind: "conflict", family: "" };
  // Check details can survive from an earlier CI round after the rung moves on to review.
  if (fields.mode === "ci-log" || fields.mode === undefined) {
    const checks = [...new Set(checkNames(fields.ci_failures))].sort();
    if (checks.some(name => CODEQL_CHECK.test(name.trim()))) return { kind: "codeql", family: "" };
    if (fields.mode === "ci-log" || checks.length > 0) return { kind: "ci", family: checks.length > 0 ? JSON.stringify(checks) : "" };
  }
  if (Array.isArray(fields.reviewer_proof_failures) && fields.reviewer_proof_failures.length > 0) return { kind: "review-proof", family: "" };
  if (Array.isArray(fields.unmet_claims) && fields.unmet_claims.length > 0) return { kind: "review-semantic", family: "" };
  return { kind: "other", family: "" };
}

const bucketOf = (index: number): 1 | 2 | 3 => (index <= 1 ? 1 : index === 2 ? 2 : 3);

// The repair URL is the ledger's PR identity. Older filed rows can fall back to their task;
// unfiled is shared by several PRs and cannot identify a PR on its own.
function routingSubject(taskId: string | undefined, prUrl: unknown): string | undefined {
  const pr = prUrlKey(prUrl)?.toLowerCase();
  if (pr !== undefined) return pr;
  return filedRoutingTask(taskId);
}

/**
 * W1-T6028: A SIGNAL-ENDED ROUND THAT PUSHED NOTHING TEACHES THE LEARNER NOTHING. A process ended from outside
 * (orphan sweep, deploy, OOM) says nothing about whether its arm's rounds commit. W1-T5999 writes it as
 * `worker_exit: "signal"`, as does W1-T6073's fall-through row for a round that LEFT work. The
 * `error_exit_null` arm reads older rows without that field; remove it once the newest pre-change row
 * leaves FIX_ROUTING_READ_WINDOW_MS, 14 days after W1-T6073 merges. A round whose leftover work was
 * committed and pushed made a commit, so it is scored like any pushed round.
 */
function endedBySignalWithNothingPushed(row: Row): boolean {
  if (row.worker_exit === "signal") return !text(row.pushed_head_sha);
  return (row.subtype === "error_exit_null" || row.worker_subtype === "error_exit_null") && !text(row.pushed_head_sha);
}

/** Fold the ledger's `fix.done` and `fix.ci_not_green` rows into per-(provider, selected_model) evidence. */
export function fixArmEvidence(rows: readonly Row[], nowMs: number,
  round?: Omit<FixRoutingContext, "roundBucket">): FixArmEvidence {
  const redShas = new Map<string, Set<string>>();
  const orphanedAssignments = new Set(rows.filter(row => row.step === "worker.attempt"
    && row.worker_failure === "orphaned-by-process-exit").flatMap(row =>
      text(row.selection_assignment_id) ? [text(row.selection_assignment_id)!] : []));
  for (const row of rows) {
    if (row.step !== "fix.ci_not_green") continue;
    const task = text(row.task_id);
    const sha = text(row.sha);
    if (!task || !sha) continue;
    const set = redShas.get(task) ?? new Set<string>();
    set.add(sha);
    redShas.set(task, set);
  }
  const byArm = new Map<string, FixArmStats>();
  // W1-T15387: each round's red kind, family and round index, from the fix.dispatch row its fix.done shares a round_id with.
  const dispatched = new Map<string, { kind: FixRedKind; family: string; bucket: 1 | 2 | 3; subject?: string }>();
  const levels = new Map<string, FixContextEvidence>();
  let routed: FixRoutingContext | undefined;
  const target = routingSubject(round?.taskId, round?.prUrl);
  const legacyTask = routingSubject(round?.taskId, undefined);
  if (round) {
    // Filed tasks carry their round count across PRs. An unfiled round uses its PR
    // because the shared task ID does not identify a task's history.
    const bucketKey = (taskId: string | undefined, subject: string | undefined, kind: FixRedKind) => {
      const scope = filedRoutingTask(taskId) ?? subject;
      return scope === undefined ? undefined : `${scope}\u0000${kind}`;
    };
    const counts = new Map<string, number>();
    const dispatches = rows.filter(row => row.step === "fix.dispatch")
      .map(row => ({ row, ts: typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN }))
      .filter(d => d.ts <= nowMs).sort((a, b) => a.ts - b.ts);
    for (const { row } of dispatches) {
      const id = text(row.round_id);
      if (id !== undefined && dispatched.has(id)) continue;
      const { kind, family } = isFixRedKind(row.red_kind)
        ? { kind: row.red_kind, family: row.red_kind === "ci" ? text(row.red_family) ?? "" : "" }
        : fixRedKindOf(row);
      const taskId = text(row.task_id);
      const subject = routingSubject(taskId, row.repair_pr_url ?? row.pr_url);
      const key = bucketKey(taskId, subject, kind);
      const index = key === undefined ? 1 : (counts.get(key) ?? 0) + 1;
      if (key !== undefined) counts.set(key, index);
      // A dispatch can count toward the bucket without having an outcome or an ID to join.
      if (id !== undefined) dispatched.set(id, { kind, family, bucket: bucketOf(index), subject });
    }
    const key = bucketKey(round.taskId, target, round.kind);
    const before = key === undefined ? 0 : counts.get(key) ?? 0;
    routed = { ...round, roundBucket: bucketOf(before + 1) };
  }
  const foldContext = (key: string, row: Row, weight: number, reward: number) => {
    const round = dispatched.get(text(row.round_id) ?? "");
    if (!routed || !round || round.kind !== routed.kind) return;
    const entry = levels.get(key) ?? {};
    const add = (level: FixContextLevel | "lifted", w: number) => {
      const stats = entry[level] ?? { acceptedWeight: 0, refusedWeight: 0, nEff: 0, rounds: 0 };
      stats.acceptedWeight += w * reward;
      stats.refusedWeight += w * (1 - reward);
      stats.nEff += w;
      stats.rounds += 1;
      entry[level] = stats;
    };
    // The levels are DISJOINT, so no round is counted twice: this PR's own rounds against this kind of red, else
    // rounds at the same family and round bucket, else the rest of the kind. `lifted` is the decayed weight each
    // takes out of the arm's base, so the base is the arm's record on everything else.
    // PR-local rounds receive extra influence in the posterior, with the same age decay.
    if (round.subject !== undefined && (round.subject === target || round.subject === legacyTask)) add("local", weight);
    else if (round.family === routed.family && round.bucket === routed.roundBucket) add("family", weight);
    else add("kind", weight);
    add("lifted", weight);
    levels.set(key, entry);
  };
  let unattributedExcluded = 0;
  let signalExcluded = 0;
  let infrastructureExcluded = 0;
  let pushFailedExcluded = 0;
  for (const row of rows) {
    if (row.step !== "fix.done") continue;
    const provider = text(row.provider);
    const model = text(row.selected_model);
    if (!provider || !model) {
      unattributedExcluded += 1;
      continue;
    }
    if (endedBySignalWithNothingPushed(row)) {
      signalExcluded += 1;
      continue;
    }
    if (orphanedAssignments.has(text(row.selection_assignment_id) ?? "")) {
      infrastructureExcluded += 1;
      continue;
    }
    if (row.subtype === "push_failed") {
      pushFailedExcluded += 1;
      continue;
    }
    const ts = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
    if (Number.isNaN(ts)) continue;
    const pushed = text(row.pushed_head_sha);
    const task = text(row.task_id);
    const reward = row.subtype === "commit_refused"
      ? FIX_ROUND_REWARD.refused
      : pushed && task && redShas.get(task)?.has(pushed)
        ? FIX_ROUND_REWARD.ciNotGreen
        : FIX_ROUND_REWARD.accepted;
    const weight = 0.5 ** (Math.max(0, nowMs - ts) / FIX_ROUTING_HALF_LIFE_MS);
    const key = `${provider}\u0000${model}`;
    if (routed) foldContext(key, row, weight, reward);
    const arm = byArm.get(key) ?? { provider, model, rounds: 0, acceptedWeight: 0, refusedWeight: 0, nEff: 0 };
    arm.rounds += 1;
    arm.acceptedWeight += weight * reward;
    arm.refusedWeight += weight * (1 - reward);
    arm.nEff += weight;
    byArm.set(key, arm);
  }
  const arms = [...byArm.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  const accepted = arms.reduce((sum, arm) => sum + arm.acceptedWeight, 0);
  const total = arms.reduce((sum, arm) => sum + arm.nEff, 0);
  const mean = total > 0 ? accepted / total : 0.5;
  return {
    arms,
    unattributedExcluded,
    signalExcluded,
    infrastructureExcluded,
    pushFailedExcluded,
    priorMean: Math.min(Math.max(mean, PRIOR_MEAN_EPSILON), 1 - PRIOR_MEAN_EPSILON),
    priorWeight: FIX_ROUTING_PRIOR_WEIGHT,
    halfLifeMs: FIX_ROUTING_HALF_LIFE_MS,
    ...(routed ? { context: { routed, levels } } : {}),
  };
}

const CONTEXT_WEIGHTS: Record<FixContextLevel, number> = { kind: 1, family: 1, local: 2 };

interface ContextPosteriorOptions {
  drawMass?: number;
  min?: number;
  max?: number;
}

// Neutral smoothing keeps this prior independent of the outcome being compared.
const contextualPrior = (nEff: number) => nEff / 4;

function sameKindMean(stats: FixLevelStats): number {
  const prior = contextualPrior(stats.nEff);
  return (stats.acceptedWeight + prior / 2) / (stats.nEff + prior);
}

/** Give local outcomes more influence within the range allowed by the lane's
 * same-kind ordering. Matched arms share draw concentration.
 */
export function contextualPosterior(alpha: number, beta: number,
  levels: FixContextEvidence | undefined, options: ContextPosteriorOptions = {},
): { alpha: number; beta: number } {
  const lifted = levels?.lifted;
  if (!lifted || lifted.nEff <= 0) return { alpha, beta };
  const prior = contextualPrior(lifted.nEff);
  let a = prior / 2;
  let b = prior / 2;
  for (const level of FIX_CONTEXT_LEVELS) {
    const stats = levels?.[level];
    if (!stats) continue;
    a += CONTEXT_WEIGHTS[level] * stats.acceptedWeight;
    b += CONTEXT_WEIGHTS[level] * stats.refusedWeight;
  }
  const mean = Math.max(options.min ?? 0, Math.min(options.max ?? 1, a / (a + b)));
  const drawMass = options.drawMass ?? 8;
  return { alpha: drawMass * mean, beta: drawMass * (1 - mean) };
}

export interface FixRoutingCandidate {
  provider: string;
  /** The concrete model the provider would serve; absent when unknown (the arm then rests on the prior alone). */
  model?: string;
}

export interface FixWeighedArm {
  provider: string;
  model: string;
  rounds: number;
  acceptedWeight: number;
  refusedWeight: number;
  nEff: number;
  alpha: number;
  beta: number;
  /** `null`: evidence names this arm but no candidate would serve it at this decision, so it was not drawn. */
  draw: number | null;
  /** W1-T15387: the context levels that moved this arm's posterior, with their own evidence. */
  levels?: FixContextEvidence;
}

export interface FixRoutingWeights {
  arms: FixWeighedArm[];
  /** Each provider's multiplier: the draw of the arm that provider would serve (its highest-drawing arm). */
  multipliers: Record<string, number>;
  /** The model each provider would serve under those draws. */
  preferredModel: Record<string, string>;
  /** Share of probability left to the pure-headroom auction: k / (k + n_eff_min). */
  epsilon: number;
  nEffMin: number;
  unattributedExcluded: number;
  signalExcluded: number;
  infrastructureExcluded: number;
  halfLifeMs: number;
  /** W1-T15387: the context this decision was routed for, when the caller named one. */
  context?: FixRoutingContext;
}

/**
 * One seeded Thompson draw per candidate arm, `Beta(alpha0 + accepted, beta0 + refused)` over a pooled prior.
 * The exploration share has no fixed floor: it is `k / (k + n_eff_min)` over the arms providers would serve,
 * so it falls as evidence accumulates, and stays positive because decay keeps `n_eff` bounded.
 */
export function fixRoutingWeights(
  evidence: FixArmEvidence,
  candidates: readonly FixRoutingCandidate[],
  seed: string,
): FixRoutingWeights {
  const seen = new Set<string>();
  const arms: FixWeighedArm[] = [];
  const contextLevels = evidence.context?.levels;
  const means = new Map<string, number>();
  let familyMass = 0;
  for (const [key, levels] of contextLevels ?? []) {
    const lifted = levels.lifted;
    if (lifted && lifted.nEff > 0) means.set(key, sameKindMean(lifted));
    familyMass += levels.family?.nEff ?? 0;
  }
  const drawMass = 8 + Math.min(4, familyMass);
  const ordered = [...new Set(means.values())].sort((a, b) => a - b);
  const limits = new Map(ordered.map((mean, index) => {
    const below = ordered[index - 1];
    const above = ordered[index + 1];
    return [mean, {
      drawMass,
      min: below === undefined ? 0 : mean - (mean - below) / 3,
      max: above === undefined ? 1 : mean + (above - mean) / 3,
    }];
  }));
  const posteriorOptions = (key: string) => limits.get(means.get(key) ?? -1) ?? { drawMass };
  for (const candidate of candidates) {
    const model = candidate.model ?? "";
    const key = `${candidate.provider}\u0000${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stats = evidence.arms.find((arm) => arm.provider === candidate.provider && arm.model === model);
    const acceptedWeight = stats?.acceptedWeight ?? 0;
    const refusedWeight = stats?.refusedWeight ?? 0;
    const { alpha, beta } = contextualPosterior(evidence.priorWeight * evidence.priorMean + acceptedWeight,
      evidence.priorWeight * (1 - evidence.priorMean) + refusedWeight, contextLevels?.get(key), posteriorOptions(key));
    arms.push({
      provider: candidate.provider,
      model,
      rounds: stats?.rounds ?? 0,
      acceptedWeight,
      refusedWeight,
      nEff: stats?.nEff ?? 0,
      alpha,
      beta,
      draw: betaDraw(alpha, beta, seed, key),
      ...(evidence.context?.levels.get(key) ? { levels: evidence.context.levels.get(key) } : {}),
    });
  }
  const multipliers: Record<string, number> = {};
  const preferredModel: Record<string, string> = {};
  const served = new Map<string, FixWeighedArm & { draw: number }>();
  for (const arm of arms) {
    if (arm.draw === null) continue;
    const best = served.get(arm.provider);
    if (!best || arm.draw > best.draw) served.set(arm.provider, { ...arm, draw: arm.draw });
  }
  for (const [provider, arm] of served) {
    multipliers[provider] = arm.draw;
    preferredModel[provider] = arm.model;
  }
  // The row names EVERY arm the evidence holds for a provider in play, drawn or not, so no acceptance rate is hidden.
  for (const stats of evidence.arms) {
    const key = `${stats.provider}\u0000${stats.model}`;
    if (seen.has(key) || !served.has(stats.provider)) continue;
    const levels = evidence.context?.levels.get(key);
    const { alpha, beta } = contextualPosterior(evidence.priorWeight * evidence.priorMean + stats.acceptedWeight,
      evidence.priorWeight * (1 - evidence.priorMean) + stats.refusedWeight, levels, posteriorOptions(key));
    arms.push({
      provider: stats.provider,
      model: stats.model,
      rounds: stats.rounds,
      acceptedWeight: stats.acceptedWeight,
      refusedWeight: stats.refusedWeight,
      nEff: stats.nEff,
      alpha,
      beta,
      draw: null,
      ...(levels ? { levels } : {}),
    });
  }
  const nEffMin = served.size > 0 ? Math.min(...[...served.values()].map((arm) => arm.nEff)) : 0;
  return {
    arms,
    multipliers,
    preferredModel,
    epsilon: evidence.priorWeight / (evidence.priorWeight + nEffMin),
    nEffMin,
    unattributedExcluded: evidence.unattributedExcluded,
    signalExcluded: evidence.signalExcluded,
    infrastructureExcluded: evidence.infrastructureExcluded,
    halfLifeMs: evidence.halfLifeMs,
    ...(evidence.context ? { context: evidence.context.routed } : {}),
  };
}

/**
 * W1-T6360: THE LEARNER RANKS ONLY WHAT THE LANE MOUNTS. The evidence arms for `provider` whose model the lane's
 * current capability row offers. An arm the row no longer names (gpt-6-sol after the 2026-10-02 Sol 6.1 switch) is
 * left out, so its history can never route a round back to it; its rows stay in the ledger, so a re-mount restores it.
 *
 * W1-T13450: A TRAILING ENTRY IS ONLY A FALLBACK. The mounts table's Codex rows state the rule (mounts.yaml): every
 * model shares one quota bucket, so row order decides and a trailing entry is reached only when the ones ahead are
 * absent or cannot serve the effort. So only the arms AHEAD of `served` in `mounted` are rivals: with the lead served
 * there is none, and an older Sol kept for availability never takes a round however high its weight. A `served`
 * model the row does not name (or none) keeps every mounted arm, as before.
 */
export function mountedFixArms(
  evidence: FixArmEvidence,
  provider: string,
  mounted: readonly string[],
  served: string | undefined,
): FixRoutingCandidate[] {
  const at = served === undefined ? -1 : mounted.indexOf(served);
  const offered = new Set(at >= 0 ? mounted.slice(0, at) : mounted);
  return evidence.arms.filter((arm) => arm.provider === provider && offered.has(arm.model)).map((arm) => ({ provider, model: arm.model }));
}

/** One provider's probability at the decision: the headroom auction's, the learned one's, and the mix. */
export interface FixProviderProbability {
  provider: string;
  headroom: number;
  learned: number;
  final: number;
}

export function fixRoutingContextFields(context: FixRoutingContext | undefined): Record<string, unknown> {
  if (!context) return {};
  return { context: { kind: context.kind, family: context.family, round_bucket: context.roundBucket,
    ...(context.taskId ? { task_id: context.taskId } : {}), ...(context.prUrl ? { pr_url: context.prUrl } : {}) } };
}

/** Retain context from arms that were ineligible or bypassed by the auction. */
export function fixRoutingDecisionContextFields(evidence: FixArmEvidence, fields: Record<string, unknown> = {}): Record<string, unknown> {
  const context = evidence.context;
  if (!context) return fields;
  const arms = Array.isArray(fields.arms) ? fields.arms : [];
  const recorded = new Set(arms.map(arm => `${arm.provider}\u0000${arm.model}`));
  const selectedProvider = text(fields.selected_provider);
  const selectedModel = text(fields.selected_model);
  const observed = evidence.arms.map(({ provider, model }) => ({ provider, model }));
  if (selectedProvider && selectedModel && !observed.some(arm => arm.provider === selectedProvider && arm.model === selectedModel)) {
    observed.push({ provider: selectedProvider, model: selectedModel });
  }
  const undrawn = observed.flatMap(({ provider, model }) => {
    const key = `${provider}\u0000${model}`;
    if (recorded.has(key)) return [];
    return [{ provider, model, draw: null, p_headroom: null, p_final: null,
      context_levels: context.levels.get(key) ?? {} }];
  });
  return { ...fields, ...fixRoutingContextFields(context.routed), arms: [...arms, ...undrawn] };
}

/** The `fix.routing_decision` ledger fields. `applied: false` names why the learner stood aside. */
export function fixRoutingDecisionFields(input: {
  weights: FixRoutingWeights;
  probabilities: readonly FixProviderProbability[];
  selected: { provider: string; model?: string };
}): Record<string, unknown> {
  const { weights, probabilities, selected } = input;
  return {
    learner: FIX_ROUTING_LEARNER,
    applied: true,
    epsilon: weights.epsilon,
    n_eff_min: weights.nEffMin,
    unattributed_excluded: weights.unattributedExcluded,
    signal_excluded: weights.signalExcluded,
    infrastructure_excluded: weights.infrastructureExcluded,
    half_life_ms: weights.halfLifeMs,
    arms: weights.arms.map((arm) => {
      const serves = arm.draw !== null && weights.preferredModel[arm.provider] === arm.model;
      const p = serves ? probabilities.find((entry) => entry.provider === arm.provider) : undefined;
      return {
        provider: arm.provider,
        model: arm.model,
        rounds: arm.rounds,
        accepted_weight: arm.acceptedWeight,
        refused_weight: arm.refusedWeight,
        n_eff: arm.nEff,
        alpha: arm.alpha,
        beta: arm.beta,
        draw: arm.draw,
        // null: this provider serves a different arm at this decision, so this arm held no share of it.
        p_headroom: p ? p.headroom : null,
        p_final: p ? p.final : null,
        ...(weights.context ? { context_levels: arm.levels ?? {} } : {}),
      };
    }),
    ...fixRoutingContextFields(weights.context),
    selected_provider: selected.provider,
    ...(selected.model ? { selected_model: selected.model } : {}),
  };
}

/** What the worker's auction receives from the fix rung: evidence, a weigher bound to this module, and a sink. */
export interface FixLearnedArms {
  evidence: FixArmEvidence;
  weigh: (candidates: readonly FixRoutingCandidate[], seed: string) => FixRoutingWeights;
  /** Called once per spawn with the `fix.routing_decision` fields (the rung owns the ledger row). */
  onDecision?: (fields: Record<string, unknown>) => void;
}

const EVIDENCE_TTL_MS = 5 * 60_000;
const evidenceCache = new Map<string, { at: number; rows: Promise<Row[]>; contextualRows?: Promise<Row[]>; contextualVersion?: string }>();
const EVIDENCE_STEPS = ["fix.done", "fix.ci_not_green", "worker.attempt", "fix.dispatch"];
const EVIDENCE_PATTERN = /"fix\.done"|"fix\.ci_not_green"|"worker\.attempt"|"fix\.dispatch"/;
const EVIDENCE_FIELDS = [
  "step", "ts", "task_id", "sha", "provider", "selected_model", "subtype", "worker_exit",
  "worker_subtype", "worker_failure", "selection_assignment_id", "pushed_head_sha", "round_id",
] as const;

interface FixRoutingReadStats {
  rotations_from_digest: number;
  rotations_parsed: number;
}

function projectEvidence(row: Row): Row {
  const projected: Row = {};
  for (const field of EVIDENCE_FIELDS) {
    if (Object.hasOwn(row, field)) projected[field] = row[field];
  }
  // W1-T15387: a dispatch row keeps only its derived red kind and family, never its CI excerpts or claim text.
  if (row.step === "fix.dispatch") {
    const prUrl = text(row.repair_pr_url) ?? text(row.pr_url);
    if (prUrl !== undefined) projected.repair_pr_url = prUrl;
    const { kind, family } = fixRedKindOf(row);
    projected.red_kind = kind;
    projected.red_family = family;
  }
  return projected;
}

function projectEvidenceLine(row: Row, line: string): Row {
  return { ...projectEvidence(row), fingerprint: fingerprintLedgerLine(line) };
}

async function readEvidence(stateDir: string, since: string, stats?: FixRoutingReadStats): Promise<Row[]> {
  const memo = createLedgerRotationMemo(
    (rows) => rows.filter((row) => typeof row.step === "string" && EVIDENCE_STEPS.includes(row.step)),
    { holder: "fix-routing-evidence", durableDigest: { reducerVersion: "9" },
      pattern: EVIDENCE_PATTERN, projectLine: projectEvidenceLine },
  );
  const live: Row[] = [];
  // Stream the live file once. The memoized union can make several passes while loading digests.
  for await (const row of openLedgerUnion(stateDir, {
    since, step: EVIDENCE_STEPS, selectRotation: () => false, dedupe: false,
    onAcceptedRecord: (row, line) => { live.push(projectEvidenceLine(row, line)); },
  })) {
    void row;
  }
  try {
    const { rows } = await readLedgerUnionRecordsMemoized(stateDir, memo, {
      since, step: EVIDENCE_STEPS, pattern: EVIDENCE_PATTERN, dedupe: false,
      projectRotationLine: projectEvidenceLine, readLiveRecords: () => live,
    });
    // A byte replay counts once. Distinct ledger lines can project to the same learner fields.
    const seen = new Set<unknown>();
    const evidence: Row[] = [];
    for (const { fingerprint, ...row } of rows) {
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      evidence.push(row);
    }
    return evidence;
  } finally {
    if (stats) {
      const { digestHits = 0, digestMisses = 0 } = memo.retention();
      stats.rotations_from_digest = digestHits;
      stats.rotations_parsed = digestMisses;
    }
  }
}

/** Refresh contextual evidence after a write while the lane-wide snapshot keeps its original TTL. */
export function invalidateFixRoutingEvidence(stateDir: string): void {
  const cached = evidenceCache.get(stateDir);
  if (cached) delete cached.contextualRows;
}

/** Drop the process cache (tests). */
export function clearFixRoutingEvidenceCache(): void {
  evidenceCache.clear();
}

async function liveLedgerVersion(stateDir: string): Promise<string | undefined> {
  try {
    const file = await stat(join(stateDir, NEVER_ROTATE_FILENAME), { bigint: true });
    return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Read compact evidence from durable rotation digests and the live ledger. Strikes in the same rung
 * reuse the projected rows for a short TTL. A failed read is retried by the next caller.
 */
export async function readFixRoutingRows(
  stateDir: string,
  nowMs: number,
  read?: (stateDir: string, since: string) => Promise<Row[]>,
  stats?: FixRoutingReadStats,
  contextual = false,
): Promise<Row[]> {
  const cached = evidenceCache.get(stateDir);
  const warm = cached && nowMs - cached.at < EVIDENCE_TTL_MS;
  if (warm && !contextual) return cached.rows;
  const version = read ? undefined : await liveLedgerVersion(stateDir);
  const since = fixedClock(nowMs - FIX_ROUTING_READ_WINDOW_MS).iso();
  const load = () => read ? read(stateDir, since).then(rows => rows.map(projectEvidence)) : readEvidence(stateDir, since, stats);
  if (warm) {
    if (!cached.contextualRows || cached.contextualVersion !== version) {
      cached.contextualRows = load();
      cached.contextualVersion = version;
    }
    const rows = cached.contextualRows;
    try {
      return await rows;
    } catch (error) {
      if (cached.contextualRows === rows) delete cached.contextualRows;
      throw error;
    }
  }
  const rows = load();
  evidenceCache.set(stateDir, { at: nowMs, rows, contextualRows: rows, contextualVersion: version });
  try {
    return await rows;
  } catch (error) {
    if (evidenceCache.get(stateDir)?.rows === rows) evidenceCache.delete(stateDir);
    throw error;
  }
}

/** Use fresh rows for matched contexts. An unseen context keeps the same lane-wide snapshot as the old auction. */
export async function readFixRoutingEvidence(stateDir: string, nowMs: number,
  context?: Omit<FixRoutingContext, "roundBucket">, stats?: FixRoutingReadStats,
): Promise<{ evidence: FixArmEvidence; rows: number }> {
  const base = await readFixRoutingRows(stateDir, nowMs, undefined, stats);
  const rows = context ? await readFixRoutingRows(stateDir, nowMs, undefined, stats, true) : base;
  const contextual = fixArmEvidence(rows, nowMs, context);
  if (rows === base || !contextual.context || contextual.context.levels.size > 0) return { evidence: contextual, rows: rows.length };
  return { evidence: { ...fixArmEvidence(base, nowMs), context: contextual.context }, rows: rows.length };
}
