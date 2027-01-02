/**
 * lib/model-holdout.ts — W1-T12156: a trial's candidate model or effort level builds a fixed list of past merged tasks
 * beside the model it would replace, in sealed copies, and the tasks' own proofs grade both.
 *
 * A RECORD, NEVER A DECISION INPUT. No gate, route, trial score or gardener reads a holdout row or file, and the pass
 * writes no `model_trial.*` row. It adds no worker code: paired-trial.ts's seal and model-trial-builds.ts's pair do the work.
 *
 * The list is frozen once (`<state>/model-holdout/list-v1.json`), with each task's base commit, prompt, effort and proofs,
 * so a candidate measured a month later gets the same test. One pair runs per pass; each candidate is measured once.
 *
 * KNOWN LIMITS. A copy's base holds the task's own record with its criteria, as the first build did. A model may have seen
 * a merged answer in training, which is why the result row has the merge dates. An old base commit may no longer install:
 * both arms are then ungraded, with the reason. A pass keeps the retro's lane for about an hour more.
 */
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join, relative } from "node:path";
import { benchmarkNonDispatchSpawn } from "./benchmark-run.js";
import { systemClock, type Clock } from "./clock.js";
import type { Config } from "./config.js";
import { writeAtomic } from "./fs-race-safe.js";
import { deriveGoldenCorpus, heldOutLeaks, mergeCreditsFromLedger, type CorpusTaskSpec, type GoldenCorpusItem } from "./golden-corpus.js";
import { sealedCopyMisses, runTrialBuildPair, trialBuildDispatcher, trialBuildSettings, type TrialBuildInput } from "./model-trial-builds.js";
import { modelTrialActive, readCodexModelTrials, readModelTrialResult, readModelTrials, type ModelTrial, type ModelTrialArm } from "./model-trial.js";
import { mcnemarExact, PAIRED_ATTEMPT_MAX_BUDGET_USD, type PairedAttemptDispatch, type PairedGrader, type SealedLiveWork } from "./paired-trial.js";
import type { AcceptanceCriterion, Task } from "./plan.js";
import { renderImplementPrompt } from "./prompt-render.js";
import { resolveProviderRoutingPolicy } from "./provider-routing-policy.js";
import { heldOutSetHash, seededHeldOutDraw } from "./skill-eval.js";
import { DEFAULT_SWEEP_POLICY } from "./sweep.js";
import { IMPLEMENT_CLAUDE_TOOLS, readClaudeProviderCapacity, spawnWorker } from "./worker.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export const MODEL_HOLDOUT_PASS_STEP = "model_holdout.pass" as const;
export const MODEL_HOLDOUT_RESULT_STEP = "model_holdout.result" as const;
export const MODEL_HOLDOUT_LIST_SIZE = 20;
export const MODEL_HOLDOUT_POOL_SIZE = 100;
export const MODEL_HOLDOUT_PAIRS_PER_PASS = 1;
/** BACKSTOP: pair starts per candidate, cut pairs included, before its result is written with what was graded. */
export const MODEL_HOLDOUT_MAX_STARTS = 30;
export const MODEL_HOLDOUT_MIN_GRADED = 15;
const DRAW_SEED = "model-holdout/v1";

export interface HoldoutTask {
  id: string;
  repo: string;
  baseSha: string;
  mergedAt: string;
  prompt: string;
  effort: string;
  proofs: AcceptanceCriterion[];
}

interface HoldoutList { version: 1; frozenAt: string; tasks: HoldoutTask[] }

type ArmRow = { outcome: "pass" | "fail" | "unmeasurable"; reason?: string; cost_usd: number | null; minutes: number };
interface StoredPair { taskId: string; arms: Record<ModelTrialArm, ArmRow> }

export interface ModelHoldoutInput {
  config: Config;
  /** The checkout whose history holds the base commits and whose plan `loadPlanTasks` read. */
  repoRoot: string;
  loadPlanTasks: () => readonly Task[];
  log: (step: string, fields: Record<string, unknown>) => void;
  /** The retro's own container-recycle signal. */
  restart: AbortSignal;
  clock?: Clock;
  trials?: () => readonly ModelTrial[];
  codexTrials?: () => readonly ModelTrial[];
  /** How long one sealed attempt may run. */
  workerAbandonMs: number;
  /** skill-eval-command.ts's `readCorpusRows`, handed in by the caller so this module stays out of that file's import cycle. */
  readRows: (stateDir: string, onUnread: (path: string) => void, signal?: AbortSignal) => AsyncIterable<Record<string, unknown>>;
  dispatcher?: (task: HoldoutTask) => PairedAttemptDispatch<string>;
  grade?: PairedGrader;
  capacity?: TrialBuildInput["capacity"];
  availableMib?: () => number;
}

const holdoutDir = (stateDir: string): string => join(stateDir, "model-holdout");

const candidateKey = (trial: ModelTrial): string => {
  const { modelId, effort } = trial.arms.candidate;
  return `${trial.provider ?? "claude"}-${modelId}-${effort ?? "mount"}`.replace(/[^A-Za-z0-9.-]/g, "_");
};

/** The first line of a message, bounded: a row names why, and never carries a prompt or a proof. */
const shortReason = (value: unknown): string => String((value as Error)?.message ?? value).split("\n")[0]!.slice(0, 160);

/** Why an arm was not graded, as a count key. The grader's own words can quote a proof, so they are not kept. */
function ungradedKind(reason: string | undefined): string {
  if (reason === undefined) return "unknown";
  if (reason.startsWith("the attempt could not finish")) return shortReason(reason);
  return /^[a-z]+(-[a-z]+)+$/.test(reason) ? reason : "proofs-unmeasurable";
}

/** The file's JSON, or undefined when there is no file. Any other failure reaches the caller. */
function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; // no file: nothing was stored yet
    throw error;
  }
}

/** Create `path` with `value`; throws when it exists, so a stored list or result is never rewritten. */
function createExclusive(path: string, value: unknown): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(value, null, 2) + "\n");
  } finally {
    closeSync(fd);
  }
}

type ListReading = { list: HoldoutList } | { reason: string; detail: Record<string, unknown> };

/** Whether the task's own record is in the base commit's tree. */
async function recordAtBase(repoRoot: string, task: Task, baseSha: string): Promise<boolean | { unread: string }> {
  if (task.sourcePath === undefined) return false;
  try {
    const text = await hostWorktreeGitAsync(repoRoot, ["show", `${baseSha}:${relative(repoRoot, task.sourcePath)}`], { maxBuffer: 1 << 26 });
    return new RegExp(`\\bid:\\s*["']?${task.id}(?![A-Za-z0-9-])`).test(text);
  } catch (error) {
    return { unread: shortReason(error) }; // not in that tree, or git could not read it: counted, and not eligible
  }
}

async function freezeList(input: ModelHoldoutInput, stateDir: string, path: string, clock: Clock): Promise<ListReading> {
  const unread: string[] = [];
  const rows: Record<string, unknown>[] = [];
  for await (const row of input.readRows(stateDir, (source) => unread.push(source), input.restart)) rows.push(row);
  if (unread.length > 0) return { reason: "ledger-unreadable", detail: { unread_sources: unread.length } };
  const tasks = input.loadPlanTasks();
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const specs = new Map<string, CorpusTaskSpec>(tasks.map((task) => [task.id, { type: task.type, verify: task.verify, files: task.files ?? [] }]));
  const corpus = deriveGoldenCorpus({ reviewLines: rows, merged: mergeCreditsFromLedger(rows), nowMs: clock.now(), tasks: specs });
  const eligible: Array<{ item: GoldenCorpusItem; task: Task; prompt: string }> = [];
  let unreadRecords = 0;
  // The corpus is newest merge first.
  for (const item of corpus.items) {
    if (eligible.length === MODEL_HOLDOUT_POOL_SIZE) break;
    const task = byId.get(item.taskId);
    if (task === undefined || item.spec?.type !== "implement") continue;
    const prompt = renderImplementPrompt({ ...task, acceptance: undefined }, "", "model-holdout");
    if (sealedCopyMisses(task, { prompt, resumed: false }) !== undefined || heldOutLeaks(prompt, [item]).length > 0) continue;
    const record = await recordAtBase(input.repoRoot, task, item.baseSha);
    if (typeof record !== "boolean") unreadRecords += 1;
    else if (record) eligible.push({ item, task, prompt });
  }
  if (eligible.length < MODEL_HOLDOUT_LIST_SIZE) {
    return { reason: "too-few-eligible-tasks", detail: { eligible: eligible.length, unread_records: unreadRecords } };
  }
  const drawn = seededHeldOutDraw(eligible.map(({ item }) => item), DRAW_SEED, MODEL_HOLDOUT_LIST_SIZE);
  const list: HoldoutList = { version: 1, frozenAt: clock.iso(), tasks: drawn.map((item) => {
    const { task, prompt } = eligible.find((entry) => entry.item === item)!;
    return { id: item.taskId, repo: task.repo, baseSha: item.baseSha, mergedAt: item.mergedAt, prompt,
      effort: trialBuildSettings(task, input.config, input.repoRoot, DEFAULT_SWEEP_POLICY.memoryFloorMib).effort,
      proofs: item.proofs.map(({ claim, proof }) => ({ claim, proof })) as AcceptanceCriterion[] };
  }) };
  mkdirSync(holdoutDir(stateDir), { recursive: true });
  createExclusive(path, list);
  return { list };
}

/** The frozen list, read back; frozen first when no file exists. A file that cannot be read stays as it is. */
async function frozenList(input: ModelHoldoutInput, stateDir: string, clock: Clock): Promise<ListReading> {
  const path = join(holdoutDir(stateDir), "list-v1.json");
  let stored: HoldoutList | undefined;
  try {
    stored = readJson<HoldoutList>(path);
    if (stored !== undefined && (stored.version !== 1 || !Array.isArray(stored.tasks) || stored.tasks.length === 0)) {
      return { reason: "list-unreadable", detail: { error: "not a version 1 list" } };
    }
  } catch (error) {
    return { reason: "list-unreadable", detail: { error: shortReason(error) } };
  }
  return stored === undefined ? freezeList(input, stateDir, path, clock) : { list: stored };
}

function defaultDispatcher(input: ModelHoldoutInput, clock: Clock): (task: HoldoutTask) => PairedAttemptDispatch<string> {
  return (task) => {
    const live: SealedLiveWork = { base: task.baseSha, prompt: task.prompt, tools: [...IMPLEMENT_CLAUDE_TOOLS] };
    return trialBuildDispatcher({ task: { id: task.id, repo: task.repo, type: "implement" } as Task, config: input.config,
      repoDir: join(input.config.root, "repos", task.repo), live, spawn: benchmarkNonDispatchSpawn("paired-trial", spawnWorker),
      maxBudgetUsd: PAIRED_ATTEMPT_MAX_BUDGET_USD, clockBoundMs: input.workerAbandonMs, clock });
  };
}

const sum = (values: ReadonlyArray<number | null>): number => values.reduce<number>((total, value) => total + (value ?? 0), 0);

/** Write the candidate's one result: its state file first, exclusively, so there is never a second row. */
function writeResult(input: ModelHoldoutInput, dir: string, trial: ModelTrial, list: HoldoutList, pairs: StoredPair[], starts: number): void {
  const graded = pairs.flatMap(({ arms }) => (arms.baseline.outcome === "unmeasurable" || arms.candidate.outcome === "unmeasurable"
    ? [] : [{ paid: arms.candidate.outcome, control: arms.baseline.outcome }]));
  const test = mcnemarExact(graded);
  const armTotals = (arm: ModelTrialArm): Record<string, unknown> => {
    const rows = pairs.map((pair) => pair.arms[arm]);
    const reasons: Record<string, number> = {};
    for (const row of rows.filter((entry) => entry.outcome === "unmeasurable")) {
      const kind = ungradedKind(row.reason);
      reasons[kind] = (reasons[kind] ?? 0) + 1;
    }
    return { model: trial.arms[arm].modelId, effort: trial.arms[arm].effort ?? "mount",
      passed: rows.filter((row) => row.outcome === "pass").length, failed: rows.filter((row) => row.outcome === "fail").length,
      ungraded: rows.filter((row) => row.outcome === "unmeasurable").length, ungraded_reasons: reasons,
      cost_usd: sum(rows.map((row) => row.cost_usd)), minutes: sum(rows.map((row) => row.minutes)) };
  };
  const dates = list.tasks.map((task) => task.mergedAt).sort();
  const result = { trial_id: trial.id, candidate_provider: trial.provider ?? "claude",
    outcome: graded.length >= MODEL_HOLDOUT_MIN_GRADED ? "measured" : "too-few-graded",
    arms: { baseline: armTotals("baseline"), candidate: armTotals("candidate") },
    pairs: pairs.length, graded: graded.length, discordant: test.discordant, candidate_only: test.paidOnly,
    baseline_only: test.controlOnly, p_value: test.pValue, starts, list_hash: heldOutSetHash(list.tasks.map((task) => task.id)),
    oldest_merge: dates[0], newest_merge: dates[dates.length - 1] };
  createExclusive(join(dir, "result.json"), result);
  input.log(MODEL_HOLDOUT_RESULT_STEP, result);
}

interface PassEnd { outcome: "progressed" | "not-run"; reason: string; done: number; starts: number; detail?: Record<string, unknown> }

async function measurePair(input: ModelHoldoutInput, stateDir: string, trial: ModelTrial, clock: Clock): Promise<PassEnd> {
  const reading = await frozenList(input, stateDir, clock);
  if (!("list" in reading)) return { outcome: "not-run", reason: reading.reason, done: 0, starts: 0, detail: reading.detail };
  const { list } = reading;
  const dir = join(holdoutDir(stateDir), candidateKey(trial));
  mkdirSync(join(dir, "pairs"), { recursive: true });
  const startsPath = join(dir, "starts.json");
  const started = readJson<Record<string, number>>(startsPath) ?? {};
  const pairPath = (id: string): string => join(dir, "pairs", `${id}.json`);
  const stored = (): StoredPair[] => list.tasks.flatMap((task) => readJson<StoredPair>(pairPath(task.id)) ?? []);
  const total = (): number => sum(Object.values(started));
  const finished = (): boolean => stored().length === list.tasks.length || total() >= MODEL_HOLDOUT_MAX_STARTS;
  const end = (outcome: PassEnd["outcome"], reason: string, detail?: Record<string, unknown>): PassEnd =>
    ({ outcome, reason, done: stored().length, starts: total(), ...(detail === undefined ? {} : { detail }) });
  const finish = (): void => writeResult(input, dir, trial, list, stored(), total());
  // A pass that ended between its last pair and its result leaves the result to this one.
  if (finished()) {
    finish();
    return end("progressed", "result-written");
  }
  const done = new Set(stored().map((pair) => pair.taskId));
  // Stable sort: among the fewest starts, list order decides.
  const task = list.tasks.filter((entry) => !done.has(entry.id)).sort((a, b) => (started[a.id] ?? 0) - (started[b.id] ?? 0))[0]!;
  const holdout: ModelTrial = { ...trial, id: `holdout.${trial.id}`, pairedBuilds: true, after: undefined };
  const attempts = join(holdoutDir(stateDir), "attempts", candidateKey(trial));
  rmSync(join(attempts, "model-trials", holdout.id, "builds", `${task.id}.json`), { force: true });
  const rows: Record<string, unknown>[] = [];
  const dispatch = (input.dispatcher ?? defaultDispatcher(input, clock))(task);
  let counted = false;
  const state = await runTrialBuildPair({
    task: { id: task.id, type: "implement", acceptance: task.proofs },
    stateDir: attempts,
    trials: () => [holdout],
    // The start is stored before the first copy runs, so a crash cannot reset it; a pair refused before that uses none.
    dispatchAttempt: async (request) => {
      if (!counted) {
        started[task.id] = (started[task.id] ?? 0) + 1;
        writeAtomic(startsPath, JSON.stringify(started));
        counted = true;
      }
      return dispatch(request);
    },
    log: (_step, fields) => void rows.push(fields),
    restart: () => input.restart,
    capacity: input.capacity ?? (() => readClaudeProviderCapacity(input.config)),
    settings: () => ({ effort: task.effort, reservePercent: resolveProviderRoutingPolicy(input.config.root, input.config).reservePercent,
      memoryFloorMib: DEFAULT_SWEEP_POLICY.memoryFloorMib }),
    ...(input.availableMib === undefined ? {} : { availableMib: input.availableMib }),
    ...(input.grade === undefined ? {} : { grade: input.grade }),
    clock,
  });
  const row = rows.at(-1);
  if (state === "paired") createExclusive(pairPath(task.id), { taskId: task.id, arms: row!.arms });
  if (finished()) finish();
  return state === "paired" ? end("progressed", "pair-stored", { task: task.id })
    : end("not-run", String(row?.kind ?? "pair-inert"), { task: task.id, ...(row === undefined ? {} : { error: shortReason(row.reason) }) });
}

/** One pass: at most one pair of the first active Claude trial whose candidate has no result. Returns a line to print. */
export async function runModelHoldout(input: ModelHoldoutInput): Promise<string> {
  const clock = input.clock ?? systemClock;
  const stateDir = join(input.config.root, "state");
  const today = clock.iso().slice(0, 10);
  const waiting = (trial: ModelTrial): boolean => modelTrialActive(trial, readModelTrialResult(stateDir, trial.id), today)
    && readJson(join(holdoutDir(stateDir), candidateKey(trial), "result.json")) === undefined;
  const trial = (input.trials ?? readModelTrials)().find(waiting);
  const codex = trial === undefined ? (input.codexTrials ?? readCodexModelTrials)().find(waiting) : undefined;
  const measured = trial ?? codex;
  if (measured === undefined) return "no active trial lacks a result";
  let passEnd: PassEnd;
  if (trial === undefined) {
    // The seal works through Claude's settings file.
    passEnd = { outcome: "not-run", reason: "codex-attempt-not-sealed", done: 0, starts: 0 };
  } else {
    try {
      passEnd = await measurePair(input, stateDir, trial, clock);
    } catch (error) {
      passEnd = { outcome: "not-run", reason: input.restart.aborted ? "restart" : "fault", done: 0, starts: 0,
        detail: { error: shortReason(error) } };
    }
  }
  const { outcome, reason, done, starts, detail } = passEnd;
  input.log(MODEL_HOLDOUT_PASS_STEP, { trial_id: measured.id, outcome, reason, done, starts, ...detail });
  return `${measured.id}: ${outcome} (${reason}), ${done} pair(s) done, ${starts} start(s)`;
}

/** The retro's call: a throw is printed and never fails the retro. */
export async function reportModelHoldout(input: ModelHoldoutInput, say: (line: string) => void): Promise<void> {
  try {
    say(`model holdout: ${await runModelHoldout(input)}`);
  } catch (error) {
    say(`model holdout: the pass failed: ${shortReason(error)}`);
  }
}
