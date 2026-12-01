import { fixedClock } from "./clock.js";
import { prUrlKey } from "./ledger-carry.js";
import { statSync } from "node:fs";
import { createLedgerRotationMemo, fingerprintLedgerLine, ledgerLivePath, openLedgerUnion, readLedgerUnionRecordsMemoized } from "./ledger-union.js";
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
  context?: { routed: FixRoutingContext; levels: Map<string, FixContextEvidence>;
    /** Every arm's decayed rounds on everything BUT the routed kind of red: the arms' common prior in this context. */
    pool: { acceptedWeight: number; refusedWeight: number } };
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);

/**
 * W1-T15387: THE KIND OF RED A ROUND WAS SENT AGAINST. An enum, never free text: a check name or claim a PR controls can
 * only choose among these, so it can neither grow the key space without bound nor reach a prompt.
 */
export type FixRedKind = "ci" | "codeql" | "review-proof" | "review-semantic" | "conflict" | "other";

/** A round's red and PR identity. The bucket (1, 2, or 3 for 3+) counts earlier dispatches against the same red kind. */
export interface FixRoutingContext {
  taskId?: string;
  prUrl?: string;
  kind: FixRedKind;
  /** For `ci`, the failing check names with shard indexes folded, lower-cased, sorted and JSON-encoded; otherwise "". */
  family: string;
  roundBucket: 1 | 2 | 3;
}

/** One context level's decay-weighted evidence for one arm (the PR-local level is not decayed). */
export interface FixLevelStats { acceptedWeight: number; refusedWeight: number; nEff: number; rounds: number }

/** W1-T15387: the levels below an arm, finest last. A level with no rounds is skipped, so it changes nothing. */
export const FIX_CONTEXT_LEVELS = ["kind", "family", "local"] as const;
export type FixContextLevel = (typeof FIX_CONTEXT_LEVELS)[number];
/** One arm's context evidence: each level's rounds, and `lifted`, their decayed weight taken out of the arm's base. */
export type FixContextEvidence = Partial<Record<FixContextLevel | "lifted", FixLevelStats>>;

// Only a PARENTHESIZED index is a shard: `ci-shard (3/16)`, `Lint (2 of 4)`. A bare `20/22` names a different check.
const SHARD_INDEX = /\s*\(\s*\d+\s*(?:\/|of)\s*\d+\s*\)/g;
/** The CodeQL results check, and the per-alert red the sweep names `CodeQL alert #<n> (<rule>)` for the same scanner. */
const isCodeqlCheck = (folded: string) => folded === "codeql" || /^codeql alert #\d+ \(.+\)$/.test(folded);

function checkNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((f: unknown) => {
    const name = typeof f === "string" ? f : f && typeof f === "object" ? text((f as Row).check) ?? text((f as Row).name) : undefined;
    const folded = name?.replace(SHARD_INDEX, "").trim().toLowerCase();
    return folded ? [folded] : [];
  });
}

/**
 * How each fix.dispatch mode reads its red: a conflict, the CI checks it names, or its review fields. Every named
 * FixMode and every ledger-only mode (run-task's plan rounds, the body-only repair) has a row; fix.ts holds the
 * compile-time check against FixMode (prompt-render.ts sits on a cycle from here), so a new mode is a type error
 * there, never a silent `other`. A mode the ledger holds but no writer names reads its fields.
 */
export const FIX_MODE_RED_SOURCE = {
  "merge-conflict": "conflict",
  "plan-conflict": "conflict",
  "ci-log": "checks",
  "reviewer-unmet": "fields",
  "body-coverage": "fields",
  "gate-fix": "fields",
  "proof-discrimination": "fields",
  "plan-gate": "fields",
  "body-repair": "fields",
} as const;
const redSourceOf = (mode: unknown): "conflict" | "checks" | "fields" | "legacy" =>
  mode === undefined ? "legacy" : typeof mode === "string" && Object.hasOwn(FIX_MODE_RED_SOURCE, mode)
    ? FIX_MODE_RED_SOURCE[mode as keyof typeof FIX_MODE_RED_SOURCE] : "fields";

/**
 * W1-T15387: a round's red kind and family from its `fix.dispatch` fields (or the same fields the rung holds before it
 * spawns). PURE. A conflict mode, a CodeQL check, a CI check, a reviewer-side proof failure, then any unmet claim.
 */
export function fixRedKindOf(fields: { mode?: unknown; ci_failures?: unknown; unmet_claims?: unknown;
  reviewer_proof_failures?: unknown; conflicted_files?: unknown }): { kind: FixRedKind; family: string } {
  const source = redSourceOf(fields.mode);
  if (source === "conflict") return { kind: "conflict", family: "" };
  // Check details can survive from an earlier CI round after the rung moves on to review.
  if (source === "checks" || source === "legacy") {
    const checks = [...new Set(checkNames(fields.ci_failures))].sort();
    if (checks.some(isCodeqlCheck)) return { kind: "codeql", family: "" };
    // JSON keeps `Lint+Test` one check, distinct from the pair `Lint` and `Test`.
    if (source === "checks" || checks.length > 0) return { kind: "ci", family: checks.length > 0 ? JSON.stringify(checks) : "" };
  }
  if (Array.isArray(fields.reviewer_proof_failures) && fields.reviewer_proof_failures.length > 0) return { kind: "review-proof", family: "" };
  if (Array.isArray(fields.unmet_claims) && fields.unmet_claims.length > 0) return { kind: "review-semantic", family: "" };
  return { kind: "other", family: "" };
}

const bucketOf = (index: number): 1 | 2 | 3 => (index <= 1 ? 1 : index === 2 ? 2 : 3);

/** `unfiled` and the taskless `PR-<n>` keys are shared by PRs in several repositories, so they name no task. */
const filedTask = (taskId: string | undefined): string | undefined =>
  taskId === undefined || taskId === "unfiled" || /^PR-\d+$/.test(taskId) ? undefined : taskId;

// The repair URL is the ledger's PR identity. Older filed rows can fall back to their task.
function routingSubject(taskId: string | undefined, prUrl: unknown): string | undefined {
  const pr = prUrlKey(prUrl)?.toLowerCase();
  if (pr !== undefined) return pr;
  const task = filedTask(taskId);
  return task === undefined ? undefined : `task:${task}`;
}

/**
 * The round bucket counts a FILED TASK's dispatches, whatever PR carried them: a new run of the task cuts a new branch
 * and so a new PR, and its rounds are still the task's later rounds. An unfiled or taskless PR counts its own.
 */
function bucketSubject(taskId: string | undefined, prUrl: unknown): string | undefined {
  const task = filedTask(taskId);
  if (task !== undefined) return `task:${task}`;
  const pr = prUrlKey(prUrl)?.toLowerCase();
  return pr === undefined ? undefined : pr;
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
  const pool = { acceptedWeight: 0, refusedWeight: 0 };
  let routed: FixRoutingContext | undefined;
  const target = routingSubject(round?.taskId, round?.prUrl);
  const legacyTask = routingSubject(round?.taskId, undefined);
  if (round) {
    const seenPerSubjectKind = new Map<string, number>();
    // Every dispatch is a strike spent against its kind of red, so every one counts toward the bucket: a body-only
    // repair writes its fix.dispatch with no round_id, and is counted under its own position instead.
    // A proof amendment's dispatch is an idempotency identity (W1-T5032): no repair round, so no strike against a red.
    const dispatches = rows.flatMap((row, position) => row.step === "fix.dispatch" && row.kind !== "proof_amendment"
      ? [{ row, position }] : [])
      .map(({ row, position }) => ({ row, position, ts: typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN }))
      .filter(d => !Number.isNaN(d.ts)).sort((a, b) => a.ts - b.ts);
    for (const { row, position } of dispatches) {
      const id = text(row.round_id) ?? `\u0000unrounded:${position}`;
      if (dispatched.has(id)) continue;
      const { kind, family } = typeof row.red_kind === "string"
        ? { kind: row.red_kind as FixRedKind, family: text(row.red_family) ?? "" } : fixRedKindOf(row);
      const prUrl = row.repair_pr_url ?? row.pr_url;
      const subject = routingSubject(text(row.task_id), prUrl);
      const counted = bucketSubject(text(row.task_id), prUrl);
      const counter = `${counted ?? ""}\u0000${kind}`;
      const index = counted === undefined ? 1 : (seenPerSubjectKind.get(counter) ?? 0) + 1;
      if (counted !== undefined) seenPerSubjectKind.set(counter, index);
      dispatched.set(id, { kind, family, bucket: bucketOf(index), ...(subject === undefined ? {} : { subject }) });
    }
    const counted = bucketSubject(round.taskId, round.prUrl);
    const before = counted === undefined ? 0 : seenPerSubjectKind.get(`${counted}\u0000${round.kind}`) ?? 0;
    routed = { ...round, roundBucket: bucketOf(before + 1) };
  }
  const foldContext = (key: string, row: Row, weight: number, reward: number) => {
    const round = dispatched.get(text(row.round_id) ?? "");
    if (!routed || !round || round.kind !== routed.kind) {
      pool.acceptedWeight += weight * reward;
      pool.refusedWeight += weight * (1 - reward);
      return;
    }
    const entry = levels.get(key) ?? {};
    const add = (level: FixContextLevel | "lifted", w: number) => {
      const stats = entry[level] ?? { acceptedWeight: 0, refusedWeight: 0, nEff: 0, rounds: 0 };
      stats.acceptedWeight += w * reward;
      stats.refusedWeight += w * (1 - reward);
      stats.nEff += w;
      stats.rounds += 1;
      entry[level] = stats;
    };
    // Every round of the kind counts once at its family (same family and round bucket) or kind level, on every PR
    // alike; this PR's own rounds ALSO count at `local`, decayed alike, so this PR's posterior is any other PR's plus
    // its own record: an arm that keeps failing HERE loses more of its share HERE. `lifted` is the decayed weight each
    // takes out of the arm's base, so the base is the arm's record on everything else.
    if (round.subject !== undefined && (round.subject === target || round.subject === legacyTask)) add("local", weight);
    add(round.family === routed.family && round.bucket === routed.roundBucket ? "family" : "kind", weight);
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
    ...(routed ? { context: { routed, levels, pool } } : {}),
  };
}

/**
 * W1-T15387: how much one round at each context level counts toward an arm's posterior in that context, times its
 * decay. Every round of the kind counts once, alike at family or kind level; this PR's own rounds count twice more, at
 * `local`, on top. Uniform weights make a PR's posterior any other PR's plus its own record, so one more refusal here
 * lowers it here more than anywhere else whatever either PR holds: that drop is (1 + local) / (prior + C + local * C_own)
 * against at most 1 / (prior + C), and prior + C > C_own. OBSERVED 2026-12-01 review of 289301829: a family weight above
 * the kind weight gave a round more effect on the PR whose round bucket it matched than on its own PR.
 */
export const FIX_CONTEXT_LEVEL_WEIGHT: Record<FixContextLevel, number> = { local: 2, family: 1, kind: 1 };

/**
 * W1-T15387: an arm's posterior in the routed context. An arm with no round of this kind of red keeps its context-free
 * posterior unchanged, so a context the ledger has never seen routes exactly as before. Otherwise the prior is the
 * LANE's record on every OTHER kind of red (`pool`, all arms), the same for every arm, at the lane's prior weight; never
 * the arm's own record on other kinds, which says little about this kind (OBSERVED 2026-11-30: one arm's later-red
 * share was 66% on ci and 16% on review). Its own rounds of the kind are then added at their level's weight.
 * PURE.
 */
export function contextualPosterior(alpha: number, beta: number, levels: FixContextEvidence | undefined, priorWeight: number,
  pool?: { acceptedWeight: number; refusedWeight: number }): { alpha: number; beta: number } {
  const rounds = FIX_CONTEXT_LEVELS.reduce((sum, level) => sum + (levels?.[level]?.rounds ?? 0), 0);
  if (rounds === 0) return { alpha, beta };
  // The prior holds no round of the routed kind, so a round of this kind enters once, at its levels below: it cannot
  // also move the prior, which every arm and every PR share (OBSERVED 2026-12-01 review of 26c0bcb67: counted in both,
  // a small pool let one refusal move another PR's posterior more than its own PR's).
  const pooled = (pool?.acceptedWeight ?? 0) + (pool?.refusedWeight ?? 0);
  const mean = pooled > 1e-9 ? pool!.acceptedWeight / pooled : 0.5;
  let a = priorWeight * mean, b = priorWeight * (1 - mean);
  for (const level of FIX_CONTEXT_LEVELS) {
    const stats = levels?.[level];
    if (!stats) continue;
    a += FIX_CONTEXT_LEVEL_WEIGHT[level] * stats.acceptedWeight;
    b += FIX_CONTEXT_LEVEL_WEIGHT[level] * stats.refusedWeight;
  }
  return { alpha: a, beta: b };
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
  for (const candidate of candidates) {
    const model = candidate.model ?? "";
    const key = `${candidate.provider}\u0000${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stats = evidence.arms.find((arm) => arm.provider === candidate.provider && arm.model === model);
    const acceptedWeight = stats?.acceptedWeight ?? 0;
    const refusedWeight = stats?.refusedWeight ?? 0;
    const { alpha, beta } = contextualPosterior(evidence.priorWeight * evidence.priorMean + acceptedWeight,
      evidence.priorWeight * (1 - evidence.priorMean) + refusedWeight, evidence.context?.levels.get(key), evidence.priorWeight,
      evidence.context?.pool);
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
    // W1-T15387: an arm this provider did not serve still shows the posterior and levels it would have drawn from.
    const levels = evidence.context?.levels.get(key);
    const { alpha, beta } = contextualPosterior(evidence.priorWeight * evidence.priorMean + stats.acceptedWeight,
      evidence.priorWeight * (1 - evidence.priorMean) + stats.refusedWeight, levels, evidence.priorWeight, evidence.context?.pool);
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

/** W1-T15387: the routed context as a `fix.routing_decision` row names it, applied or stood aside. */
export function fixRoutingContextFields(context: FixRoutingContext): Record<string, unknown> {
  return { kind: context.kind, family: context.family, round_bucket: context.roundBucket,
    ...(context.taskId ? { task_id: context.taskId } : {}), ...(context.prUrl ? { pr_url: context.prUrl } : {}) };
}

/**
 * W1-T15387: a decision where the learner stood aside (economy-first, operator preference) names no arms, so its
 * row carries the routed context and every arm's recorded levels, keyed `provider/model`.
 */
export function fixStoodAsideContextFields(context: NonNullable<FixArmEvidence["context"]>,
  served?: { provider?: string; model?: string }): Record<string, unknown> {
  const levels: Record<string, FixContextEvidence> = {};
  for (const [key, entry] of context.levels) levels[key.replace("\u0000", "/")] = entry;
  const servedKey = served?.provider === undefined ? undefined : `${served.provider}/${served.model ?? ""}`;
  return { context: fixRoutingContextFields(context.routed), ...(context.levels.size > 0 ? { context_levels: levels } : {}),
    // The arm that served: its levels, empty when it holds no round of this context; null when nothing served.
    served_provider: served?.provider ?? null, served_model: served?.model ?? null,
    served_context_levels: servedKey === undefined ? null : levels[servedKey] ?? {} };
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
        ...(arm.levels ? { context_levels: arm.levels } : {}),
      };
    }),
    ...(weights.context ? { context: fixRoutingContextFields(weights.context) } : {}),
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
  /**
   * W1-T15387: called once the spawn has returned (or failed) with the arm that served it. A decision where the learner
   * stood aside is decided before selection, so its row is written here, naming the serving arm and its levels.
   */
  settle?: (served: { provider?: string; model?: string } | undefined) => void;
}

const EVIDENCE_TTL_MS = 5 * 60_000;
const evidenceCache = new Map<string, { at: number; ledger: string | undefined; rows: Promise<Row[]> }>();

/**
 * W1-T15387: the live ledger's size and mtime. Another `rmd fix` process appends its dispatches to the same file, so a
 * snapshot is reused only while the file it was read from is unchanged; a rotation changes it too.
 */
function liveLedgerSignature(stateDir: string): string | undefined {
  try {
    const { size, mtimeMs } = statSync(ledgerLivePath(stateDir));
    return `${size}:${mtimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    // An unreadable stat says nothing about freshness: no snapshot is reused.
    return undefined;
  }
}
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
    if (row.kind === "proof_amendment") projected.kind = "proof_amendment";
    const { kind, family } = typeof row.red_kind === "string" ? { kind: row.red_kind, family: text(row.red_family) ?? "" } : fixRedKindOf(row);
    projected.red_kind = kind;
    projected.red_family = family;
  }
  return projected;
}

function projectEvidenceLine(row: Row, line: string): Row {
  return { ...projectEvidence(row), fingerprint: fingerprintLedgerLine(line) };
}

const evidenceMemo = () => createLedgerRotationMemo(
  (rows) => rows.filter((row) => typeof row.step === "string" && EVIDENCE_STEPS.includes(row.step)),
  { holder: "fix-routing-evidence", durableDigest: { reducerVersion: "3" },
    pattern: EVIDENCE_PATTERN, projectLine: projectEvidenceLine },
);

async function readEvidence(stateDir: string, since: string, stats?: FixRoutingReadStats): Promise<Row[]> {
  const memo = evidenceMemo();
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

/**
 * W1-T15387: the round bucket counts a task's earlier dispatches however old they are, so the dispatch rows that fell
 * out of the evidence window are read back on their own: only their projection (red kind, family, PR, task, round id).
 */
async function readDispatchHistory(stateDir: string, before: string): Promise<Row[]> {
  // The live file's rows are projected here too: an old dispatch still in the live ledger keeps only its red kind and
  // family, and carries its own line fingerprint, so two distinct dispatches never collapse as one replay.
  const live: Row[] = [];
  for await (const row of openLedgerUnion(stateDir, {
    step: ["fix.dispatch"], selectRotation: () => false, dedupe: false,
    onAcceptedRecord: (row, line) => { live.push(projectEvidenceLine(row, line)); },
  })) {
    void row;
  }
  // The evidence read's own digests: a rotation inside the window was digested by that read and is not opened again.
  const { rows } = await readLedgerUnionRecordsMemoized(stateDir, evidenceMemo(), {
    step: ["fix.dispatch"], pattern: EVIDENCE_PATTERN, dedupe: false, projectRotationLine: projectEvidenceLine,
    readLiveRecords: () => live,
  });
  const seen = new Set<unknown>();
  const history: Row[] = [];
  for (const { fingerprint, ...row } of rows) {
    if (seen.has(fingerprint) || typeof row.ts !== "string" || row.ts >= before) continue;
    seen.add(fingerprint);
    history.push(row);
  }
  return history;
}

/** Invalidate the snapshot after the rung writes new evidence. */
export function invalidateFixRoutingEvidence(stateDir: string): void {
  evidenceCache.delete(stateDir);
}

/** Drop the process cache (tests). */
export function clearFixRoutingEvidenceCache(): void {
  evidenceCache.clear();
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
): Promise<Row[]> {
  const cached = evidenceCache.get(stateDir);
  const ledger = liveLedgerSignature(stateDir);
  if (cached && ledger !== undefined && cached.ledger === ledger && nowMs - cached.at < EVIDENCE_TTL_MS) return cached.rows;
  const since = fixedClock(nowMs - FIX_ROUTING_READ_WINDOW_MS).iso();
  const rows = read ? read(stateDir, since).then((rows) => rows.map(projectEvidence))
    : readEvidence(stateDir, since, stats).then(async (recent) => [...await readDispatchHistory(stateDir, since), ...recent]);
  evidenceCache.set(stateDir, { at: nowMs, ledger, rows });
  try {
    return await rows;
  } catch (error) {
    if (evidenceCache.get(stateDir)?.rows === rows) evidenceCache.delete(stateDir);
    throw error;
  }
}
