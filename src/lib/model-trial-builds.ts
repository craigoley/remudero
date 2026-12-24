/**
 * lib/model-trial-builds.ts — both models of a registered trial build a task the fleet is dispatching, in sealed copies.
 *
 * The live trial compares different tasks; this compares the two models on the SAME task, so far fewer tasks show a
 * difference. It starts with the live build's first worker, whichever provider that uses: no merged answer exists yet in
 * git, on GitHub or in any note, so neither model can read one. Each copy gets that worker's own prompt, tools and base, so
 * it knows what the live worker knows; the task's record is not in a checkout. The order is drawn per task, and a copy
 * holds no GitHub token, and is never pushed, reviewed or merged (paired-trial.ts's seal). The task's own proofs grade it.
 *
 * Normal dispatch never waits for it and reads nothing back. There is no count limit: a pair starts when a worker is free
 * beside the running work and the reviews that want one (review-precedence.ts `comparisonBuildHold`), when Claude's
 * subscription headroom is above the whole reserve, also in the last day before a reset when live work may spend it, and
 * the host and this container each have memory for it AND for the next live start, which comes first. A container restart
 * waits for every live worker, and nothing else starts while it does, so a pair gives way to one (W1-T18712).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { readMemoryHeadroomFraction } from "./adaptive-wip.js";
import { namesFetchedData } from "./block-reason.js";
import { systemClock, type Clock } from "./clock.js";
import { workerHomeDir, type Config } from "./config.js";
import { writeAtomic } from "./fs-race-safe.js";
import { readContainerMemoryHeadroom } from "./host-memory-shadow.js";
import { resolveInstallRoot } from "./install-root.js";
import { runtimeInstanceRegistryPrivateFile } from "./instance-registry-selection.js";
import { MODEL_TRIAL_BUILD_STEP, modelTrialActive, readModelTrialResult, readModelTrials, type ModelTrial, type ModelTrialArm } from "./model-trial.js";
import { LEDGER_EVIDENCE_DIR } from "./ledger-evidence.js";
import { loadMounts, mountsPath, resolveMountForClass } from "./mounts.js";
import { cutStandaloneAttemptTree, gradeHeadOffLoop, lostAttemptSpend, pairIdFor, sealedPairedAttemptDispatcher, type PairedAttemptDispatch,
  type PairedAttemptResult, type PairedGrader, type SealedLiveWork, type SealedPairedAttemptOptions } from "./paired-trial.js";
import type { AcceptanceCriterion, Task } from "./plan.js";
import { resolveProviderRoutingPolicy } from "./provider-routing-policy.js";
import { recycleYieldDetail, recycleYieldSignal } from "./recycle-yield.js";
import { experimentTaskIdentity } from "./routing-experiments.js";
import { deriveTaskClass, implementRouteClass } from "./task-class.js";
import { providerEligibility, type ProviderCapacity } from "./worker-provider.js";
import { CONSOLE_HOST, type spawnWorker } from "./worker.js";

const draw = (...parts: string[]): number => createHash("sha256").update(parts.join("\0")).digest().readUInt32BE(0) / 0x1_0000_0000;

/** The order the two models build a task in. */
export const trialBuildOrder = (trialId: string, taskId: string): readonly [ModelTrialArm, ModelTrialArm] =>
  (draw("build-order/v1", trialId, taskId) < 0.5 ? ["baseline", "candidate"] : ["candidate", "baseline"]);

const buildsDir = (stateDir: string, trialId: string): string => join(stateDir, "model-trials", trialId, "builds");

/** How many tasks a trial has already taken for a pair. It counts files and never reads how a pair ended, so the choice of a
 *  trial cannot favour a model. Any failure but a missing folder reaches the caller, which records it as a fault. */
function pairsTaken(stateDir: string, trialId: string): number {
  try {
    return readdirSync(buildsDir(stateDir, trialId)).filter((name) => name.endsWith(".json")).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; // no folder: the trial has taken no task yet
    throw error;
  }
}

/** The trial that takes a task: of those building pairs today, the one that already has this task, else the one with the fewest
 *  pairs (W1-T18702: when few pairs find room, the trial that lacks them goes first). A tie is drawn from the task. */
export function buildingTrial(taskId: string, stateDir: string, today: string, trials: readonly ModelTrial[] = readModelTrials()): ModelTrial | undefined {
  const open = trials.filter((trial) => trial.pairedBuilds === true && modelTrialActive(trial, readModelTrialResult(stateDir, trial.id), today));
  const holder = open.find((trial) => existsSync(join(buildsDir(stateDir, trial.id), `${taskId}.json`)));
  if (holder !== undefined || open.length < 2) return holder ?? open[0];
  const taken = open.map((trial) => pairsTaken(stateDir, trial.id));
  const fewest = open.filter((_, index) => taken[index] === Math.min(...taken));
  return fewest[Math.floor(draw("build-trial/v1", taskId) * fewest.length)];
}

/** The operator's `.gitconfig` is hidden from a copy with the rest of their home, so its commits are named here. */
const SEALED_IDENTITY = { GIT_AUTHOR_NAME: "remudero paired attempt", GIT_AUTHOR_EMAIL: "paired-attempt@remudero.invalid",
  GIT_COMMITTER_NAME: "remudero paired attempt", GIT_COMMITTER_EMAIL: "paired-attempt@remudero.invalid" };

/** The one host a copy may reach: to install what its own change adds. */
const SEALED_HOSTS: readonly string[] = ["registry.npmjs.org"];

/**
 * `spawn` for a sealed copy. The live build of the same task is its answer, and it is in the fleet's clone and worktrees,
 * the live worker's own transcript and temporary files, the console and GitHub, some of them before any push. So a copy's
 * shell reads nothing under `hidden` but its own checkout, home and temporary directory, its egress is the package registry
 * alone, whatever the fleet's own egress mode is, and it holds no web tool and no GitHub credential. The worker hook already confines the file tools to the checkout
 * and TMPDIR, so that is a directory of the copy's own too, made under `scratchRoot`. The settings file belongs to this one
 * attempt. `hidden` paths are literal directories: a `/**` pattern would also hide the paths reopened inside it.
 */
export function sealedFromLiveBuild(spawn: typeof spawnWorker, hidden: readonly string[], scratchRoot: string): typeof spawnWorker {
  return async (args) => {
    const settings = JSON.parse(readFileSync(args.settingsFile, "utf8"));
    const { network, filesystem } = settings.sandbox;
    await mkdir(scratchRoot, { recursive: true });
    const scratch = await mkdtemp(join(scratchRoot, "s-")); // short: the CLI binds its sandbox's sockets in here
    network.allowedDomains = SEALED_HOSTS;
    network.deniedDomains = [CONSOLE_HOST];
    filesystem.denyRead.push(...hidden);
    // Under a private instance registry spawnWorker reopens this same checkout and home itself, and refuses a caller's list.
    if (runtimeInstanceRegistryPrivateFile() === undefined) filesystem.allowRead = [args.cwd, "~", scratch, dirname(dirname(process.execPath))];
    settings.permissions.deny.push("WebFetch", "WebSearch");
    writeFileSync(args.settingsFile, JSON.stringify(settings));
    try {
      return await spawn({ ...args, egress: { ...args.egress, mode: "enforce" }, env: { ...args.env, ...SEALED_IDENTITY, TMPDIR: scratch, CLAUDE_CODE_TMPDIR: scratch,
        GH_TOKEN: "", GITHUB_TOKEN: "", SSH_AUTH_SOCK: "" } });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };
}

/** The sealed copies' dispatcher: each copy is a repository of its own, with everything else the fleet holds hidden. */
export function trialBuildDispatcher(options: SealedPairedAttemptOptions & { spawn: typeof spawnWorker; live: SealedLiveWork }): PairedAttemptDispatch<string> {
  // The host's home holds every Claude and Codex worker's transcript, and its temporary directories what a live build leaves there.
  const hidden = [options.config.root, dirname(workerHomeDir(options.config)), join(resolveInstallRoot(options.config), ".git"),
    process.env.HOME ?? homedir(), tmpdir(), "/tmp"];
  return sealedPairedAttemptDispatcher({ ...options, cutTree: cutStandaloneAttemptTree, removeTree: (_repoDir, dir) => rm(dir, { recursive: true, force: true }),
    spawn: sealedFromLiveBuild(options.spawn, [...new Set(hidden)], join(options.config.root, "tmp")) });
}

/** Why a sealed copy could not do what the live worker is asked to, or undefined when it can. The seal hides GitHub, the
 *  private catalog and the live checkout, so a task that needs one of them would test the seal and not the model. */
export function sealedCopyMisses(task: Pick<Task, "title" | "design" | "amendment" | "acceptance">, live: { prompt: string; resumed: boolean }): string | undefined {
  const asked = [task.title, task.design, task.amendment, ...(task.acceptance ?? []).map(({ claim }) => claim)].join(" ").replace(/\s+/g, " ");
  if (live.resumed) return "the live build continues earlier work";
  if (live.prompt.includes(`${LEDGER_EVIDENCE_DIR}/`)) return "the task reads ledger rows staged in the live checkout";
  if (/\bops[- ]catalog\b|\bremudero-ops\b/i.test(asked)) return "the task names the private catalog";
  return namesFetchedData(asked) ? "the task fetches outside data" : undefined;
}

/** The memory a worker started now can draw on, in MiB: the smaller of the host's and this container's, as normal dispatch
 *  reads it. A container that cannot be read leaves no room: a pair is optional. */
export function availableMemoryMib(hostMib = readMemoryHeadroomFraction() * totalmem() / 1024 ** 2, container = readContainerMemoryHeadroom()): number {
  if ("unread" in container) return 0;
  return "unbounded" in container ? hostMib : Math.min(hostMib, container.headroomMib);
}

export interface TrialBuildSettings {
  /** The effort the task's own mount names: the same for both models. */
  effort: string;
  reservePercent: number;
  /** The memory dispatch keeps free before it starts a build: one worker's peak and the host's reserve. */
  memoryFloorMib: number;
}

/** What a task's normal dispatch would run it with. */
export function trialBuildSettings(task: Task, config: Config, repoRoot: string, memoryFloorMib: number): TrialBuildSettings {
  const mounts = loadMounts(mountsPath(repoRoot));
  return { effort: resolveMountForClass(mounts, task.type, task.risk, implementRouteClass(task, deriveTaskClass(task))).mount.effort,
    reservePercent: resolveProviderRoutingPolicy(config.root, config).reservePercent, memoryFloorMib };
}

export interface TrialBuildInput {
  task: { id: string; type?: string; acceptance?: readonly AcceptanceCriterion[] };
  stateDir: string;
  /** Absent: this process may exit before the pair ends, so none is started. */
  dispatchAttempt?: PairedAttemptDispatch<string>;
  /** Why this task's copies could not do the live worker's job ({@link sealedCopyMisses}): recorded, and no copy starts. */
  misses?: string;
  /** W1-T18702: why the daemon has no worker free for the copies: recorded, and no copy starts. */
  noPlace?: string;
  capacity: () => Promise<ProviderCapacity | undefined>;
  /** Read only once a trial takes the task, so a table that cannot be read never reaches dispatch. */
  settings: () => TrialBuildSettings;
  availableMib?: () => number;
  log: (step: string, fields: Record<string, unknown>) => void;
  grade?: PairedGrader;
  /** Aborts once a container restart waits, and the pair then ends; `ended` stops its poll. Absent: the PAUSE beside `stateDir`. */
  restart?: (ended: AbortSignal) => AbortSignal;
  clock?: Clock;
  trials?: () => readonly ModelTrial[];
}

export type TrialBuildState = "inert" | "refused" | "paired";

/** What kept a task's pair from being built: it had one, the seal hides what it needs, reviews need the worker, or no quota, no
 *  memory, a waiting restart or a fault. */
type TrialBuildSkip = "repeat" | "seal" | "review" | "quota" | "memory" | "restart" | "fault";

type Attempt = Awaited<ReturnType<PairedAttemptDispatch<string>>>;

/** Why an attempt's head cannot be graded, or undefined when it can. */
function ungradable(attempt: PairedAttemptResult, model: string): string | undefined {
  if (attempt.pushedRef || attempt.prUrl || attempt.breach) return "isolation-breach";
  if (attempt.billingMode === "api") return "billed-to-the-api";
  if (attempt.servedModel !== model) return attempt.servedModel === null ? "served-model-unknown" : "served-by-another-model";
  return attempt.headDir === null ? "no-head-to-grade" : undefined;
}

async function buildArm(input: TrialBuildInput, trial: ModelTrial, arm: ModelTrialArm, position: 0 | 1, effort: string,
  signal: AbortSignal): Promise<Record<string, unknown>> {
  const clock = input.clock ?? systemClock;
  const started = clock.now();
  const model = trial.arms[arm].modelId;
  let attempt: Attempt | undefined;
  let outcome: "pass" | "fail" | "unmeasurable" = "unmeasurable";
  let reason: string | undefined;
  let lost: ReturnType<typeof lostAttemptSpend>;
  try {
    attempt = await input.dispatchAttempt!({ pilotId: trial.id, pairId: pairIdFor(trial.id, input.task.id), taskId: input.task.id, arm, position,
      pin: { provider: "claude", model, effort: trial.arms[arm].effort ?? effort, billing: "subscription", stackHash: "" },
      // Both copies run this process's own prompt, tools and grader, so the trial pins none of them.
      revisions: { harnessRevision: "", promptRevision: "", toolRevision: "", scorerRevision: "", environmentRevision: "" }, stackEvidence: {},
      isolation: { worktree: "fresh-detached", push: false, openPr: false, merge: false }, signal });
    reason = ungradable(attempt, model);
    if (reason === undefined) {
      const graded = await (input.grade ?? ((head) => gradeHeadOffLoop(head.criteria, head.headDir)))(
        { taskId: input.task.id, headDir: attempt.headDir!, criteria: input.task.acceptance ?? [] });
      outcome = graded.verdict;
      if (outcome !== "pass") reason = [...new Set(graded.reasons)].join(", ");
    }
  } catch (error) {
    // Carried, not erased: the pair's ledger row names it and what its worker used, and the arm stays unmeasurable.
    lost = lostAttemptSpend(error);
    reason = `the attempt could not finish: ${String((error as Error)?.message ?? error)}`;
  } finally {
    await attempt?.cleanup?.();
  }
  return { model, outcome, served_model: (attempt ?? lost)?.servedModel ?? null, cost_usd: (attempt ?? lost)?.costUsd ?? null,
    minutes: (clock.now() - started) / 60_000, ...(reason === undefined ? {} : { reason }) };
}

/** One task's pair of sealed builds. Never throws: a caller starts it and goes on dispatching. Every task a trial takes leaves
 *  one row, so a pair that is rarely admitted can be told from one that never starts. */
export async function runTrialBuildPair(input: TrialBuildInput): Promise<TrialBuildState> {
  const taskId = experimentTaskIdentity(input.task.id);
  const clock = input.clock ?? systemClock;
  let trial: ModelTrial | undefined;
  const ended = new AbortController();
  const skip = (kind: TrialBuildSkip, reason: string, measured: Record<string, unknown> = {}): "refused" => {
    input.log(MODEL_TRIAL_BUILD_STEP, { trial_id: trial?.id ?? null, outcome: "skipped", kind, reason, ...measured });
    return "refused";
  };
  try {
    if (!taskId || input.dispatchAttempt === undefined || input.task.type !== "implement" || (input.task.acceptance ?? []).length === 0) return "inert";
    trial = buildingTrial(taskId, input.stateDir, clock.iso().slice(0, 10), (input.trials ?? readModelTrials)());
    if (trial === undefined) return "inert";
    const taken = join(buildsDir(input.stateDir, trial.id), `${taskId}.json`);
    // A task dispatched again may by now have an answer to read.
    if (existsSync(taken)) return skip("repeat", "the task already has its pair");
    if (input.misses !== undefined) return skip("seal", input.misses);
    if (input.noPlace !== undefined) return skip("review", input.noPlace);
    const settings = input.settings();
    const capacity = await input.capacity();
    // One rung whatever the reset: the reserve that live work may spend in a window's last day is never a pair's.
    const wholeReserve = { nowMs: clock.now(), policy: [{ maxHoursToReset: Infinity, limitPct: 100 - settings.reservePercent }] };
    const room = capacity === undefined ? undefined : providerEligibility(capacity, settings.reservePercent, wholeReserve);
    if (room === undefined || !room.eligible || room.lane !== undefined) {
      return skip("quota", room?.eligible === false && room.reason === "below-reserve"
        ? "Claude's subscription is inside its reserve" : "Claude's subscription headroom could not be read", { headroom_percent: room?.headroomPercent ?? null });
    }
    const [availableMib, neededMib] = [(input.availableMib ?? availableMemoryMib)(), 2 * settings.memoryFloorMib];
    if (availableMib < neededMib) {
      return skip("memory", "too little free memory for a copy and the next live start", { available_mib: availableMib, needed_mib: neededMib });
    }
    const restart = (input.restart ?? ((release) => recycleYieldSignal(dirname(input.stateDir), { release })))(ended.signal);
    if (recycleYieldDetail(restart) !== undefined) return skip("restart", "a container restart was waiting, so no copy started");
    writeAtomic(taken, JSON.stringify({ at: clock.iso() }));
    const order = trialBuildOrder(trial.id, taskId);
    const arms: Partial<Record<ModelTrialArm, Record<string, unknown>>> = {};
    for (const [position, arm] of order.entries()) {
      arms[arm] = await buildArm(input, trial, arm, position as 0 | 1, settings.effort, restart);
      // A last copy that was graded before the restart asked is a finished pair; any other is cut short, and its row has no prompt marker.
      if ((position === 0 || arms[arm]!.outcome === "unmeasurable") && recycleYieldDetail(restart) !== undefined) {
        return skip("restart", "a container restart was waiting for this pair, so it ended", { order, arms });
      }
    }
    input.log(MODEL_TRIAL_BUILD_STEP, { trial_id: trial.id, outcome: "paired", prompt: "live", order, arms });
    return "paired";
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    console.error(JSON.stringify({ event: "model_trial.build_pair_failed", task_id: input.task.id, reason }));
    try {
      return skip("fault", reason);
    } catch {
      return "refused"; // the ledger itself failed, and the line above has the reason
    }
  } finally {
    ended.abort();
  }
}
