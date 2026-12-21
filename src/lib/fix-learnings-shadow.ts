import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { globalArtifactPath, userOverallLearningsHome, type Config } from "./config.js";
import { DEFAULT_KNOWLEDGE_BUDGET_CHARS, loadLayeredLearningsForTaskFiles, projectLearningsHome, selectLearnings,
  entryBudgetWeight, learningIdRecord, observeLearningSourceChanges, renderMatchedLearnings, type LearningEntry } from "./learnings.js";
import { protocolHash, twoProportionSampleSize, type EvalCardTrial } from "./eval-card.js";
import { updateProposalRegistry } from "./inbox.js";
import { createLedgerRotationMemo, readLedgerUnionRecordsMemoized } from "./ledger-union.js";
import { fixedClock, systemClock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import type { FixEvidence } from "./prompt-render.js";
import type { CiFailure } from "./sweep.js";
import { TASK_ARM_UNIT, taskArmWithheld } from "./task-arm.js";

const EPOCH = "fix-learnings-shadow-v1";
const LOG_TAIL_CHARS = 6_000;
const MATCH_KINDS = ["symbol", "error"] as const;
const OUTCOMES = ["green", "red", "no_push"] as const;
type MatchKind = typeof MATCH_KINDS[number];
type Conclusion = typeof OUTCOMES[number];
type Arm = "offered" | "withheld";
type Match = { id: string; kinds: readonly MatchKind[] };
type Row = Readonly<Record<string, unknown>>;

export interface FixLearningsRound {
  run_id: string;
  task_id: string;
  pr_number: number | undefined;
  pr_url: string;
  round_id: string;
  attempt: number;
  round: string;
  /** Null, never absent: these rows measure a round and are not rung activity, but `codeScanningHeadSettled`
   *  (sweep.ts) takes a `fix.*` row with an absent head as the rung's own. */
  head_sha: null;
}

interface MatchInput {
  config: Config;
  repo: string;
  failures: readonly CiFailure[];
  review: FixEvidence["review"];
}

function observeFixLearnings(taskId: string, input: MatchInput, availableChars = DEFAULT_KNOWLEDGE_BUDGET_CHARS) {
  const { config, repo, failures, review } = input;
  const arm: Arm = taskArmWithheld({ taskId, unit: "fix-learnings", share: 0.25, epoch: EPOCH }) ? "withheld" : "offered";
  const fields = { arm, arm_unit: TASK_ARM_UNIT, arm_epoch: EPOCH, budget_chars: DEFAULT_KNOWLEDGE_BUDGET_CHARS,
    failing_checks: [...new Set(failures.map(failure => failure.name))] };
  const context = { includeMatchDetails: true, text: [
    ...failures.flatMap(failure => [failure.name, failure.title ?? "", failure.logTail.slice(-LOG_TAIL_CHARS)]),
    ...(review?.unmetCriteria ?? []).map(criterion => criterion.claim),
    ...(review?.findings ?? []).flatMap(finding => [finding.mechanism, finding.remedy ?? ""]),
  ] };
  try {
    const { entries, globalRefusedReason } = loadLayeredLearningsForTaskFiles({
      projectDir: projectLearningsHome(join(config.root, "repos", repo)),
      userOverallDir: userOverallLearningsHome(config),
      globalArtifactPath: globalArtifactPath(config),
    }, undefined, context);
    const { selectedMatches = [] } = selectLearnings(entries, undefined, fields.budget_chars, context);
    const matches: Match[] = selectedMatches.map(({ id, counts }) => ({ id, kinds: MATCH_KINDS.filter(kind => counts[kind] > 0) }));
    const injectable = selectLearnings(entries.filter(entry => entryBudgetWeight(entry) <= availableChars), undefined, availableChars, context).selected;
    return { selected: injectable, fields: { ...fields, selection: "observed" as const, matches, global_refused_reason: globalRefusedReason } };
  } catch (error) {
    return { selected: [] as LearningEntry[], fields: { ...fields, selection: "unavailable" as const, reason: String(error).slice(0, 500) } };
  }
}

export function fixLearningsShadowFields(round: FixLearningsRound, input: MatchInput) {
  return { ...round, ...observeFixLearnings(round.task_id, input).fields };
}

/** Count completed, accounted worker rounds through the green round, deduping replayed rows. */
export function fixLearningsRoundsToGreen(rows: readonly Row[], taskId: string): number {
  const dispatched = new Set<string>();
  const done = new Set<string>();
  for (const row of rows) {
    if (row.task_id !== taskId || typeof row.round_id !== "string") continue;
    if ((row.step === "fix.dispatch" && row.kind !== "proof_amendment") || row.step === "fix.retrigger") dispatched.add(row.round_id);
    if (row.step === "fix.done") done.add(row.round_id);
  }
  return [...dispatched].filter(id => done.has(id)).length;
}

function joinKey(row: Row): string | undefined {
  if (typeof row.task_id !== "string" || typeof row.round_id !== "string") return undefined;
  return JSON.stringify([row.task_id, row.round_id]);
}

/** Rates count rounds with a hit of each kind. Missing selections and conclusions stay visible in the counts. */
export function summarizeFixLearningsShadow(rows: readonly Row[]) {
  const shadows = new Map<string, Row>();
  const conclusions = new Map<string, Conclusion>();
  for (const row of rows) {
    const key = joinKey(row);
    if (key === undefined) continue;
    if (row.step === "fix.learnings_shadow") shadows.set(key, row);
    const conclusion = OUTCOMES.find(outcome => outcome === row.outcome);
    if (row.step === "fix.learnings_outcome" && conclusion !== undefined) conclusions.set(key, conclusion);
  }
  const summarize = (arm: Arm) => {
    let rounds = 0, measured = 0, matched = 0, concluded = 0;
    const byKind: Record<MatchKind, number> = { symbol: 0, error: 0 };
    const outcomes: Record<Conclusion, number> = { green: 0, red: 0, no_push: 0 };
    for (const [key, row] of shadows) {
      if (row.arm !== arm) continue;
      rounds++;
      if (row.selection === "observed" && Array.isArray(row.matches)) {
        measured++;
        if (row.matches.length > 0) matched++;
        for (const kind of MATCH_KINDS) {
          if (row.matches.some((match: Match | null) => Array.isArray(match?.kinds) && match.kinds.includes(kind))) byKind[kind]++;
        }
      }
      const conclusion = conclusions.get(key);
      if (conclusion !== undefined) { concluded++; outcomes[conclusion]++; }
    }
    return { rounds, measured, matched, concluded,
      matchRate: { symbol: measured ? byKind.symbol / measured : null, error: measured ? byKind.error / measured : null },
      outcomeRate: { green: concluded ? outcomes.green / concluded : null, red: concluded ? outcomes.red / concluded : null,
        no_push: concluded ? outcomes.no_push / concluded : null },
    };
  };
  return { offered: summarize("offered"), withheld: summarize("withheld") };
}

const WINDOW_MS = 28 * 86_400_000;
export const FIX_LEARNINGS_FLOOR = Math.ceil(twoProportionSampleSize(0.5, 0.6, 0.05, 0.8));
const ESTIMAND = "offered minus withheld matching rounds: next-head green rate and rounds to green per task";
const PROTOCOL_TEXT = JSON.stringify({ estimand: ESTIMAND, unit: "task", epoch: EPOCH,
  withheldShare: 0.25, baselineRate: 0.5, difference: 0.10, power: 0.8, confidence: 0.95,
  perArmFloor: FIX_LEARNINGS_FLOOR, horizonDays: 28,
  stopForHarm: "offered worse than withheld by more than two standard errors on either estimand" });
const HISTORY_STEPS = ["fix.learnings_shadow", "fix.learnings_outcome"];
const historyMemo = createLedgerRotationMemo(rows => rows.filter(row => HISTORY_STEPS.includes(String(row.step))), {
  holder: "fix-learnings", durableDigest: { reducerVersion: "1" }, requireObjects: true,
});

/** Project distinct matching tasks, rather than treating repeated strikes as independent units. */
export function summarizeFixLearningsInjection(rows: readonly Row[], nowMs: number) {
  const matching = new Set<string>();
  const observed = rows.filter(row => row.step === "fix.learnings_shadow" && row.selection === "observed" &&
    Number.isFinite(Date.parse(String(row.ts))) && Date.parse(String(row.ts)) <= nowMs &&
    Date.parse(String(row.ts)) >= nowMs - WINDOW_MS);
  for (const row of observed) {
    if (typeof row.task_id === "string" && Array.isArray(row.matches) && row.matches.length > 0) matching.add(row.task_id);
  }
  const start = observed.reduce((min, row) => Math.min(min, Date.parse(String(row.ts))), nowMs);
  const days = Math.max(1, (nowMs - start) / 86_400_000);
  const projectedWithheld = observed.length ? matching.size / days * 28 * 0.25 : null;
  const reachable = projectedWithheld !== null && projectedWithheld >= FIX_LEARNINGS_FLOOR;
  return { shadow: summarizeFixLearningsShadow([...observed, ...rows.filter(row => row.step === "fix.learnings_outcome")]), perArmFloor: FIX_LEARNINGS_FLOOR,
    matchingTasks: matching.size, projectedWithheld, reachable,
    reason: reachable ? "per-arm floor reachable within 28 days" : projectedWithheld === null
      ? "per-arm floor unassessed: no observed match rate for the 28-day projection"
      : "per-arm floor unreachable within 28 days at observed match rate" };
}

async function fixLearningsProtocolPath(worktreePath: string): Promise<string> {
  const gitDir = (await hostWorktreeGitAsync(worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  return join(gitDir, "fix-learnings-protocol.json");
}

function registerProtocol(stateDir: string, nowMs: number, protocolPath?: string): EvalCardTrial {
  const path = protocolPath ?? join(stateDir, "fix-learnings-protocol.json");
  const trial: EvalCardTrial = { trialId: EPOCH, kind: "ab", protocolText: PROTOCOL_TEXT,
    preRegisteredAt: fixedClock(nowMs).iso(), registeredProtocolHash: protocolHash(PROTOCOL_TEXT),
    estimand: ESTIMAND, randomizationUnit: "task", plannedAllocation: { offered: 0.75, withheld: 0.25 },
    power: { baselineRate: 0.5, minimumDetectableEffect: 0.10, alpha: 0.05, power: 0.8 } };
  mkdirSync(stateDir, { recursive: true });
  try { writeFileSync(path, JSON.stringify(trial), { flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stored = JSON.parse(readFileSync(path, "utf8")) as EvalCardTrial;
  if (stored.protocolText !== PROTOCOL_TEXT || stored.registeredProtocolHash !== trial.registeredProtocolHash ||
      !Number.isFinite(Date.parse(stored.preRegisteredAt ?? ""))) throw new Error("fix learnings protocol unavailable or changed");
  return stored;
}

function harmReason(rows: readonly Row[], hash: string): string | undefined {
  const conclusions = new Map<string, Row>();
  const assignments = new Map<string, Row>();
  for (const row of rows) {
    const key = joinKey(row);
    if (!key) continue;
    if (row.step === "fix.learnings_outcome") conclusions.set(key, row);
    if (row.step === "fix.learnings_shadow" && row.injection_enabled === true && row.protocol_hash === hash &&
        Array.isArray(row.matches) && row.matches.length > 0) assignments.set(key, row);
  }
  const tasks = new Map<string, { arm: Arm; greens: number[]; rounds: number[] }>();
  for (const [key, row] of assignments) {
    const outcome = conclusions.get(key);
    if (!outcome || !OUTCOMES.includes(outcome.outcome as Conclusion) || (row.arm !== "offered" && row.arm !== "withheld")) continue;
    const id = String(row.task_id);
    const task = tasks.get(id) ?? { arm: row.arm, greens: [], rounds: [] };
    task.greens.push(outcome.outcome === "green" ? 1 : 0);
    if (outcome.outcome === "green" && typeof outcome.rounds_to_green === "number" && outcome.rounds_to_green > 0) {
      task.rounds.push(outcome.rounds_to_green);
    }
    tasks.set(id, task);
  }
  const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const varianceOfMean = (xs: number[]) => {
    const average = mean(xs);
    return xs.reduce((sum, x) => sum + (x - average) ** 2, 0) / (xs.length - 1) / xs.length;
  };
  for (const metric of ["next-head green rate", "rounds to green"] as const) {
    const values = (arm: Arm) => [...tasks.values()].filter(task => task.arm === arm &&
      (metric === "next-head green rate" || task.rounds.length > 0))
      .map(task => metric === "next-head green rate" ? mean(task.greens) : Math.min(...task.rounds));
    const offered = values("offered"), withheld = values("withheld");
    if (offered.length < 2 || withheld.length < 2) continue;
    const worse = (mean(offered) - mean(withheld)) * (metric === "next-head green rate" ? -1 : 1);
    const se = Math.sqrt(varianceOfMean(offered) + varianceOfMean(withheld));
    if (worse > 2 * se) return `harm: ${metric}; offered worse by ${worse}, standard error ${se}`;
  }
  return undefined;
}

/** The fix lane consumes this decision and records precisely the selection it rendered. */
export async function fixLearningsInjection(input: MatchInput & {
  taskId: string; worktreePath: string; skillsPart: string; rows?: readonly Row[]; nowMs?: number; protocolInGitMetadata?: boolean;
}) {
  const nowMs = input.nowMs ?? systemClock.now();
  const budget = Math.max(0, DEFAULT_KNOWLEDGE_BUDGET_CHARS - input.skillsPart.length);
  const selection = observeFixLearnings(input.taskId, input, Math.max(0, budget - (input.skillsPart ? 2 : 0)));
  let text = "";
  let injectedIds: string[] = [];
  let enabled = false;
  let hash: string | undefined;
  let preRegisteredAt: string | null = null;
  let summary: ReturnType<typeof summarizeFixLearningsInjection> | undefined;
  let reason: string;
  try {
    const stateDir = join(input.config.root, "state");
    const protocolPath = input.protocolInGitMetadata ? await fixLearningsProtocolPath(input.worktreePath) : undefined;
    const trial = registerProtocol(stateDir, nowMs, protocolPath);
    hash = trial.registeredProtocolHash!;
    preRegisteredAt = trial.preRegisteredAt;
    const history = input.rows === undefined
      ? await readLedgerUnionRecordsMemoized(stateDir, historyMemo, { step: HISTORY_STEPS, refuseIncomplete: true }) : undefined;
    if (history && (!history.ok || history.torn > 0)) throw new Error("fix learnings history incomplete");
    const rows = input.rows ?? history!.rows;
    summary = summarizeFixLearningsInjection(rows, nowMs);
    reason = summary.reason;
    const stopPath = join(stateDir, "fix-learnings-harm.json");
    let harm: string | undefined;
    try { harm = (JSON.parse(readFileSync(stopPath, "utf8")) as { reason: string }).reason; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    harm ??= harmReason(rows, hash);
    if (harm) {
      try { writeFileSync(stopPath, JSON.stringify({ reason: harm, protocolHash: hash }), { flag: "wx" }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const halt = JSON.parse(readFileSync(stopPath, "utf8")) as { reason: string; protocolHash: string; findingStaged?: boolean };
      // Keep the gardener's finding staged once, including after a person handles it.
      if (!halt.findingStaged) {
        updateProposalRegistry(join(stateDir, "inbox-proposals.json"), current => current.some(p => p.id === "fix-learnings-harm")
          ? null : [...current, { id: "fix-learnings-harm", summary: `${harm}; matched learning injection stopped (${hash})`, evidenceAnchors: [] }]);
        writeAtomic(stopPath, JSON.stringify({ ...halt, findingStaged: true }));
      }
      reason = halt.reason;
    } else if (!summary.reachable) reason = summary.reason;
    else if (Date.parse(preRegisteredAt!) >= nowMs) reason = "protocol registered; waiting for a later round";
    else if (selection.fields.selection !== "observed") reason = `selection unavailable: ${selection.fields.reason}`;
    else if (summary.reachable) {
      enabled = true;
      reason = selection.fields.arm === "withheld" ? "task-keyed withheld control" : "offered matching learnings";
      if (selection.fields.arm === "offered") {
        const churn = await observeLearningSourceChanges(selection.selected, { repoDir: input.worktreePath, nowMs });
        const counts = learningIdRecord<number>([...churn.facts].flatMap(([id, fact]) => fact.kind === "measured" ? [[id, fact.commits] as const] : []));
        const selected: LearningEntry[] = [];
        for (const entry of selection.selected) {
          const candidate = renderMatchedLearnings([...selected, entry], counts);
          if (candidate.length + (input.skillsPart && candidate ? 2 : 0) <= budget) selected.push(entry);
        }
        text = renderMatchedLearnings(selected, counts);
        injectedIds = selected.map(entry => entry.id);
      }
    }
  } catch (error) {
    const reason = `injection unavailable: ${String(error).slice(0, 500)}`;
    return { text: "", fields: { ...selection.fields, injection_enabled: false, injection_reason: reason,
      injected_ids: [] as string[], injected_chars: 0, protocol_hash: hash, pre_registered_at: preRegisteredAt, injection_summary: summary } };
  }
  return { text, fields: { ...selection.fields, injection_enabled: enabled, injection_reason: reason,
    injected_ids: injectedIds, injected_chars: text.length, protocol_hash: hash, pre_registered_at: preRegisteredAt, injection_summary: summary } };
}
