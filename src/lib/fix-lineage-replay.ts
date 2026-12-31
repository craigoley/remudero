import { appendFileSync, copyFileSync, constants, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { isWorkerProviderId, workerModel, type Config, type WorkerProviderId } from "./config.js";
import { otherWorkerProviders } from "./config-schema.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { metCriteriaForFix } from "./fix-self-check.js";
import { whilePairedCopyLive } from "./inflight-lock.js";
import { ledgerLineDigests, readLedgerUnionRecords } from "./ledger-union.js";
import { resolveClaudeModelAlias, type CapabilityLadder, type Mount } from "./mounts.js";
import { mcnemarExact } from "./paired-trial.js";
import { DEFAULT_RISK, type TaskRisk } from "./plan.js";
import { renderFixPrompt, type FixReviewFinding } from "./prompt-render.js";
import { replayOptIn } from "./replay-harness.js";
import { unmetReviewCriteria, type CriterionVerdict } from "./review.js";
import { evaluatorModel } from "./reviewer-calibration.js";
import { shadowProviderOf, shadowReviewArgs } from "./review-shadow-pairs.js";
import { execFileRouted } from "./spawn-helper.js";
import { withTempDir } from "./tmp.js";
import { cacheTokenLedgerFields, linkWorktreeNodeModules, type spawnWorker, type SpawnWorkerArgs, type TokenUsage, type WorkerResult } from "./worker.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { CLAUDE_TRANSCRIPTS_REL, workerClaudeCredentialDir } from "./worker-home.js";
import { comparisonEligibility, readCodexCapacity, type ProviderCapacity } from "./worker-provider.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

type Row = Record<string, unknown>;
type ModelPin = { provider: WorkerProviderId; model: string };
const arms = ["A", "B", "C", "D"] as const;
type Arm = typeof arms[number];
const armStep = "fix.lineage_replay";
const caseStep = "fix.lineage_replay.case";
/** A case still short of provider headroom: not its case row, so a later run finishes it. */
const heldStep = "fix.lineage_replay.held";
const notClaudeBuilt = "builder-provider-is-not-claude";
const buildNotRead = "build-row-not-read";
const workerIncomplete = "fix-worker-incomplete";
const otherLabModelMissing = "other-lab-fix-model-unavailable";
export const FIX_LINEAGE_INPUT_STEPS = ["fix.done", "review.posted", "implement.done", "review.finding"];
export const FIX_LINEAGE_RESULT_STEPS = [armStep];
/** The inputs plus what was already replayed. */
export const FIX_LINEAGE_REPLAY_STEPS = [...FIX_LINEAGE_INPUT_STEPS, armStep, caseStep];
/** The direction last filed for a pair, so a proposal the operator has since retired is not filed again. */
export const FIX_LINEAGE_PROPOSAL_STEP = "fix.lineage_replay.proposal";
/** The rows the replay writes itself, and the day its first code landed (W1-T16367): none can be older. */
const FIX_LINEAGE_OWN_STEPS = [armStep, caseStep, FIX_LINEAGE_PROPOSAL_STEP];
const FIX_LINEAGE_FIRST_DAY = "2026-12-12T00:00:00.000Z";
const shaPattern = /^[0-9a-f]{40,64}$/;
const prPattern = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/;
const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const textOf = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;

export interface FixLineageCase {
  key: string;
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  taskId: string;
  failedHead: string;
  review: Row;
  fixer?: ModelPin;
  reviewer?: ModelPin;
  builderSession?: string;
  /** False when the read held no build of this task: it bounds how old one may be ({@link fixLineageInputsSince}). */
  buildRead: boolean;
}

function workerModelOf(row: Row | undefined): ModelPin | undefined {
  const model = textOf(row?.routed_model) ?? textOf(row?.served_model) ?? textOf(row?.model);
  return model && isWorkerProviderId(row?.provider) ? { provider: row.provider, model } : undefined;
}

/** Join in ledger order within a timestamp. A later review of the same head cannot supply the evidence for an earlier strike. */
export function fixLineageCases(rows: readonly Row[], since: number, tasks: readonly string[]): FixLineageCase[] {
  const builders = new Map<string, Row>();
  const reviews = new Map<string, Row>();
  const cases = new Map<string, FixLineageCase>();
  const ordered = rows.flatMap(row => {
    const time = Date.parse(String(row.ts));
    return Number.isFinite(time) ? [{ row, time }] : [];
  }).sort((a, b) => a.time - b.time);
  for (const { row, time } of ordered) {
    const taskId = textOf(row.task_id);
    if (!taskId || (tasks.length && !tasks.includes(taskId))) continue;
    if (row.step === "implement.done") {
      builders.set(taskId, row);
      continue;
    }
    const prUrl = textOf(row.repair_pr_url) ?? textOf(row.pr_url);
    const failedHead = textOf(row.head_sha);
    if (!prUrl || !failedHead || !shaPattern.test(failedHead)) continue;
    const pr = prPattern.exec(prUrl);
    if (!pr) continue;
    const key = JSON.stringify([prUrl, failedHead, taskId]);
    if (row.step === "review.posted") {
      reviews.set(key, row);
      continue;
    }
    if (row.step !== "fix.done" || row.strike !== 1 || time < since || cases.has(key)) continue;
    const review = reviews.get(key);
    if (review?.state !== "failure") continue;
    const builder = builders.get(taskId);
    const buildModel = workerModelOf(builder);
    const fixModel = workerModelOf(row);
    // When the strike stayed on the builder's lab, preserve its observed fix pin.
    const fixer = fixModel?.provider === buildModel?.provider ? fixModel : buildModel;
    const reviewer = evaluatorModel(review);
    cases.set(key, { key, owner: pr[1]!, repo: pr[2]!, prNumber: Number(pr[3]), prUrl, taskId, failedHead,
      review, fixer, reviewer: reviewer && isWorkerProviderId(reviewer.provider) ?
        { provider: reviewer.provider, model: reviewer.model } : undefined, builderSession: textOf(builder?.session_id),
      buildRead: builder !== undefined });
  }
  return [...cases.values()];
}

/** W1-T19443: this arm row's repair never began, for a reason that has nothing to do with the case. OBSERVED 2026-12-27: core
 *  was paused for a container swap, all 9 repairs of 3 cases were refused before a model was called, and the cases were used
 *  up. Rows from before then carry no `not_started`: a worker that ran always states its token usage, and arm D's other lab
 *  had no model only because none was looked up. */
function neverStarted(row: Row): boolean {
  if ("not_started" in row) return row.not_started !== null;
  return (row.skipped_reason === workerIncomplete && row.token_usage_state == null) || row.skipped_reason === otherLabModelMissing;
}

/** An arm row that stands: a later run does not run that arm again. */
const settledArm = (row: Row): boolean => row.step === armStep && row.headroom_short !== true && !neverStarted(row);

/** The cases with an arm that never began and has not been settled since: a case row does not finish them. */
function unfinishedCases(rows: readonly Row[]): Set<unknown> {
  const armKey = (row: Row) => JSON.stringify([row.case_key, row.arm]);
  const settled = new Set(rows.filter(settledArm).map(armKey));
  return new Set(rows.flatMap(row => row.step === armStep && neverStarted(row) && !settled.has(armKey(row)) ? [row.case_key] : []));
}

/** The cases not replayed yet, oldest failed review first: a case is replayed once. */
export function pendingFixLineageCases(rows: readonly Row[], since: number, tasks: readonly string[]): FixLineageCase[] {
  const unfinished = unfinishedCases(rows);
  const replayed = new Set(rows.flatMap(row => row.step === caseStep && !unfinished.has(row.case_key) ? [row.case_key] : []));
  return fixLineageCases(rows, since, tasks).filter(trial => !replayed.has(trial.key))
    .sort((a, b) => Date.parse(String(a.review.ts)) - Date.parse(String(b.review.ts)));
}

/** W1-T19364: the size of the measurement run's replay. The operator chose a paired replay of 60 to 120 cases on 2026-12-08;
 *  the ledger held 388 older cases when the replay first ran, on 2026-12-27. The window is also how long the host keeps the
 *  builder transcript that arm C needs (W1-T16297). */
export const FIX_LINEAGE_SAMPLE = Object.freeze({ windowMs: 7 * 86_400_000, casesPerRun: 3, fullSets: 120, startedCases: 180 });

/** How far back the sample reads the input rows: its window, and as long again for the build before the failed review. */
export const fixLineageInputsSince = (nowMs: number): number => nowMs - 2 * FIX_LINEAGE_SAMPLE.windowMs;

/** W1-T19396: `steps` from the ledger, the replay's own rows from their first day and its inputs from `inputsSinceMs`, else
 *  whole. OBSERVED 2026-12-27: each run read every archive three times, about 20 minutes a time; compaction merged eight
 *  archives away under the second read, which refused the replay, and a restart began at the oldest archive again. So the
 *  bounded reads keep each archive's lines, and an archive merged away is found again. One still listed but unread throws. */
export async function readFixLineageLedger(stateDir: string, steps: readonly string[], inputsSinceMs?: number): Promise<Row[]> {
  const unread: string[] = [];
  const onUnread = (path: string) => unread.push(path);
  const read = async (kept: readonly string[], holder: string, since?: string): Promise<Row[]> => {
    const step = steps.filter(name => kept.includes(name));
    return step.length === 0 ? [] : await readLedgerUnionRecords(stateDir, { step, since,
      ...(since === undefined ? {} : { rotationLines: ledgerLineDigests(stateDir, { holder, version: "1", steps: kept }) }),
      onUnreadArchive: onUnread, onUnreadLive: onUnread, onUnreadDirectory: onUnread });
  };
  const rows = [
    ...await read(FIX_LINEAGE_INPUT_STEPS, "fix-lineage-inputs", inputsSinceMs === undefined ? undefined : fixedClock(inputsSinceMs).iso()),
    ...await read(FIX_LINEAGE_OWN_STEPS, "fix-lineage-rows", FIX_LINEAGE_FIRST_DAY),
  ];
  if (unread.length > 0) throw new Error(`unread ledger source(s): ${unread.join(", ")}`);
  return rows;
}

export interface FixLineageSample {
  /** The cases a run may take, in order: those partly paid for first, then the newest failed review. */
  cases: FixLineageCase[];
  /** Pending cases inside the window, also once a total is reached and `cases` takes no new one. */
  recent: number;
  /** Pending cases left out because their failed review is older than the window, as far back as the read goes. */
  tooOld: number;
  /** Cases with a verdict from every arm they can have. */
  fullSets: number;
  /** Cases in which at least one arm's worker ran. */
  startedCases: number;
  /** Cases skipped because the read held no build of their task. */
  buildNotRead: number;
}

/** Arm C forks a Claude session, so a build by another provider has a full set without it. */
function isFullSet(caseArms: readonly Row[]): boolean {
  return arms.every(arm => caseArms.some(row => row.arm === arm && (row.shadow_verdict === "pass" || row.shadow_verdict === "fail" ||
    (arm === "C" && row.skipped_reason === notClaudeBuilt))));
}

/** W1-T19364: what the measurement run may replay now. The comparison is made within a case, so the order favours no arm. A
 *  partly run case goes first: newer ones would otherwise pass it until it left the window, and its paid arms would be lost. */
export function fixLineageSample(rows: readonly Row[], nowMs: number): FixLineageSample {
  const completed = new Map<unknown, Row[]>();
  for (const row of completedFixLineageRows(rows)) completed.set(row.case_key, [...completed.get(row.case_key) ?? [], row]);
  const fullSets = [...completed.values()].filter(isFullSet).length;
  const started = new Set(rows.flatMap(row => row.step === armStep && row.arm_attempted === true && !neverStarted(row) ? [row.case_key] : []));
  const pending = pendingFixLineageCases(rows, 0, []).reverse();
  const recent = pending.filter(trial => Date.parse(String(trial.review.ts)) >= nowMs - FIX_LINEAGE_SAMPLE.windowMs);
  const partlyRun = recent.filter(trial => started.has(trial.key));
  const fresh = started.size < FIX_LINEAGE_SAMPLE.startedCases ? recent.filter(trial => !started.has(trial.key)) : [];
  return { cases: fullSets < FIX_LINEAGE_SAMPLE.fullSets ? [...partlyRun, ...fresh] : [],
    recent: recent.length, tooOld: pending.length - recent.length, fullSets, startedCases: started.size,
    buildNotRead: new Set(rows.flatMap(row => row.step === armStep && row.skipped_reason === buildNotRead ? [row.case_key] : [])).size };
}

function reviewCriteria(review: Row): CriterionVerdict[] | undefined {
  const verdict = review.decision_verdict as { criteria?: unknown } | undefined;
  if (verdict === undefined || verdict === null || !Array.isArray(verdict.criteria) || !verdict.criteria.every(c =>
    c && typeof c.claim === "string" && typeof c.proof === "string" && typeof c.met === "boolean")) return undefined;
  return verdict.criteria;
}

export interface PreparedLineageCase {
  body: string;
  branch: string;
  commitBodies: readonly string[];
  baselineFiles: readonly string[];
  task: Parameters<typeof renderFixPrompt>[0]["task"];
  risk?: TaskRisk;
  budgetUsd?: number;
}

function handoffOf(prepared: PreparedLineageCase): string {
  const notes = prepared.commitBodies.flatMap(body =>
    [...body.matchAll(/^\[remudero-context\][^\r\n]*\r?\n(?:[^\r\n]+\r?\n?)*/gm)].map(match => match[0].trimEnd()));
  return ["Fresh-session handoff from the builder's pull request and checkpoints.", prepared.body, ...notes].join("\n\n");
}

export interface LineageArmRequest {
  arm: Arm;
  pin: ModelPin;
  prompt: string;
  continuation?: NonNullable<SpawnWorkerArgs["continuation"]>;
  fork?: { sessionId: string; transcript: string };
}

export interface LineageArmHead {
  dir: string;
  sha: string;
}

export const lineageRisk = (prepared: PreparedLineageCase): TaskRisk => prepared.risk ?? DEFAULT_RISK;

/** Each arm owns its Git config and refs. It can borrow immutable objects and installed dependencies. */
export async function withLineageWorktree<T>(source: string, trial: FixLineageCase, base: string,
  body: (tree: { root: string; dir: string; commit: () => Promise<LineageArmHead> }) => Promise<T>): Promise<T> {
  return withTempDir("fix-lineage", async root => {
    const dir = join(root, "repos", trial.repo);
    mkdirSync(dirname(dir), { recursive: true });
    const git = (args: string[]) => hostWorktreeGitAsync(dir, args);
    await execFileRouted("git", ["clone", "--shared", "--no-checkout", "--", source, dir], {
      cwd: root, encoding: "utf8", timeout: 60_000,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    await git(["remote", "remove", "origin"]);
    await git(["config", "core.hooksPath", "/dev/null"]);
    await git(["checkout", "--detach", trial.failedHead]);
    await git(["update-ref", "refs/remotes/origin/main", base]);
    if (statSync(join(dir, "package.json"), { throwIfNoEntry: false })?.isFile()) linkWorktreeNodeModules(source, dir);
    const commit = async (): Promise<LineageArmHead> => {
      if ((await git(["rev-parse", "HEAD"])).trim() !== trial.failedHead ||
          (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim() !== "HEAD") {
        throw new Error("arm-moved-its-detached-base");
      }
      // Kept out by the clone's own ignore file. OBSERVED 2026-12-27: git refuses an add that names `node_modules`, even to
      // exclude it, when the repository ignores it, and every finished repair of this repository was thrown away here.
      appendFileSync(join(dir, ".git", "info", "exclude"), "/node_modules\n");
      await git(["add", "-A"]);
      await git(["-c", "user.name=Remudero replay", "-c", "user.email=replay@remudero.invalid",
        "commit", "--allow-empty", "--no-verify", "-m", "fix lineage replay"]);
      return { dir, sha: (await git(["rev-parse", "HEAD"])).trim() };
    };
    return body({ root, dir, commit });
  });
}

type FixReceipt = Pick<WorkerResult, "provider" | "sessionId" | "servedModel" | "routedModel" | "continuation" |
  "tokens" | "tokenUsageState" | "notionalCostUsd" | "sdkReportedUsageRatedUsd" | "isError" | "apiError" | "exit" | "usageRefusal" | "notStarted" | "spawnWithheld">;
/** W1-T19665: a paid worker ended without what it was started for: a repair that never came back, or a review with no
 *  verdict, which a live review would be asked for again too. */
export class LineageInterruptedError extends RmdError {
  constructor(message: string) {
    super("child_process", GENERIC_EXIT_CODE, message);
  }
}
type ShadowGrade = { verdict: "pass" | "fail"; criteria: readonly Pick<CriterionVerdict, "claim" | "proof" | "met">[] };

export interface FixLineagePorts {
  /** {@link readFixLineageLedger} over the ledger the replay belongs to. */
  readRows: (steps: readonly string[], inputsSinceMs?: number) => Promise<readonly Row[]>;
  writeRow: (row: Row & { step: string; task_id: string; run_id: string }) => void;
  findings: (rows: readonly Row[], trial: FixLineageCase) => FixReviewFinding[];
  reservePercent: () => number;
  capacity: (provider: WorkerProviderId) => Promise<ProviderCapacity | undefined>;
  /** True while an unresolved incident names this pinned model, so live routing would serve another one in its place. */
  modelIncident?: (pin: ModelPin) => Promise<boolean>;
  /** The reason no worker may start now (a fleet STOP or PAUSE), or `undefined`. */
  startHold?: () => string | undefined;
  /** Told why the replay stopped before its end, because its exit code can't carry the reason. */
  onStopped?: (reason: string) => void;
  otherModel: (provider: WorkerProviderId, prepared: PreparedLineageCase) => Promise<string | undefined> | string | undefined;
  transcript: (sessionId: string) => string | undefined;
  prepare: (trial: FixLineageCase) => Promise<PreparedLineageCase>;
  attempt: (trial: FixLineageCase, request: LineageArmRequest, prepared: PreparedLineageCase,
    judge: (save: (() => Promise<LineageArmHead>) | null, receipt: FixReceipt) => Promise<void>) => Promise<void>;
  shadow: (trial: FixLineageCase, prepared: PreparedLineageCase, head: LineageArmHead, argv: string[]) => Promise<ShadowGrade>;
  log?: (message: string) => void;
  clock?: Clock;
  runId?: () => string;
}

/** Search the same projects store the builder's per-spawn worker home links. A session id is a UUID, never a path. */
export function findBuilderTranscript(sessionId: string, projects = join(workerClaudeCredentialDir(homedir()), CLAUDE_TRANSCRIPTS_REL)): string | undefined {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) return undefined;
  const store = statSync(projects, { throwIfNoEntry: false });
  if (store === undefined || !store.isDirectory()) return undefined;
  const files = readdirSync(projects, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => join(projects, entry.name, `${sessionId}.jsonl`))
    .filter(path => statSync(path, { throwIfNoEntry: false })?.isFile());
  return files.length === 1 ? files[0] : undefined;
}

/** Claude resumes a session from the worker store's project directory for the spawn's cwd. Stage a copy of the builder
 * transcript there, under the arm's own disposable worktree path, so the forked run reads the copy and the provider process
 * never opens the builder's own transcript. The directory must not exist yet: nothing else is ever overwritten or removed. */
export function stageForkTranscript(fork: NonNullable<LineageArmRequest["fork"]>, cwd: string,
  projects = join(workerClaudeCredentialDir(homedir()), CLAUDE_TRANSCRIPTS_REL)): { dir: string; transcript: string } {
  const project = realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, "-");
  if (project.length > 200) throw new Error("builder-fork-project-path-too-long");
  const dir = join(projects, project);
  if (existsSync(dir)) throw new Error("builder-fork-project-dir-exists");
  const transcript = join(dir, `${fork.sessionId}.jsonl`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyFileSync(fork.transcript, transcript, constants.COPYFILE_EXCL);
  return { dir, transcript };
}

/** Run one arm with its fork staged (arm C), removing the staged directory, and the forked session's own transcript
 * in it, once the arm settles. An arm without a fork runs unchanged. */
export async function withStagedFork<T>(request: LineageArmRequest, cwd: string, body: () => Promise<T>,
  projects?: string): Promise<T> {
  if (!request.fork) return body();
  const staged = stageForkTranscript(request.fork, cwd, projects);
  try {
    return await body();
  } finally {
    rmSync(staged.dir, { recursive: true, force: true });
  }
}

/** Arm D's model: what `provider` runs for this repair's mount, by the exact id its worker reports. An alias ("sonnet") never
 *  equals the id that served, and Codex has no configured default, so its model is chosen as for a live repair. */
export async function otherLabFixModel(provider: WorkerProviderId, mount: Mount, capabilities: CapabilityLadder | undefined, config: Config,
  codexCapacity: typeof readCodexCapacity = readCodexCapacity): Promise<string | undefined> {
  if (provider === "claude") {
    return resolveClaudeModelAlias(mount.provider === provider ? mount.model : workerModel(config), capabilities);
  }
  if (mount.provider === provider) return mount.model;
  if (provider !== "codex") return undefined;
  return (await codexCapacity(config, { requestedModel: mount.model, requestedEffort: mount.effort, capabilities })).model;
}

/** Every arm's tool bound: it reads and edits its sealed worktree and nothing else (no shell, no web). */
export const LINEAGE_ARM_TOOLS = Object.freeze(["Read", "Grep", "Glob", "Edit", "Write"] as const);

export function lineageWorkerArgs(request: LineageArmRequest, cwd: string):
Pick<SpawnWorkerArgs, "cwd" | "prompt" | "model" | "mountProvider" | "tools" | "sandboxIntent" | "env" | "continuation" | "resumeSessionId" | "forkSession"> {
  return {
    cwd, prompt: request.prompt, model: request.pin.model, mountProvider: request.pin.provider,
    tools: [...LINEAGE_ARM_TOOLS],
    // The Codex adapter's disposable workspace profile has no allowed network domains.
    sandboxIntent: "disposable-review",
    env: { GH_TOKEN: "", GITHUB_TOKEN: "", GH_ENTERPRISE_TOKEN: "", GITHUB_ENTERPRISE_TOKEN: "", SSH_AUTH_SOCK: "" },
    continuation: request.continuation,
    // Arm C resumes through the spawn chokepoint as a fork: the builder session is never resumed in place.
    ...(request.fork ? { resumeSessionId: request.fork.sessionId, forkSession: true as const } : {}),
  };
}

const noTrials = (): readonly [] => [];

/** Every worker a replay starts, an arm's fixer and its shadow reviewer alike: no GitHub credential, the pinned model, and
 *  (W1-T19364) a place in the memory queue behind live work. It is still measured and charged as its own class.
 *  OBSERVED 2026-12-28: an open model trial moved the pinned model of a repair and of both reviews, because the case's task
 *  is a live task's, and the daemon's orphan sweep killed a review whose run no lock in the fleet's state named. So no trial
 *  routes a replay's worker, and its run is held there for as long as the worker runs. */
export function lineageSpawn(spawn: typeof spawnWorker, config: () => Config): typeof spawnWorker {
  return (args) => {
    const activeConfig = args.config ?? config();
    const start = () => spawn({
      ...args, workerClass: args.workerClass ?? "fix", memoryRankAs: "garden",
      env: { ...args.env, GH_TOKEN: "", GITHUB_TOKEN: "", GH_ENTERPRISE_TOKEN: "", GITHUB_ENTERPRISE_TOKEN: "", SSH_AUTH_SOCK: "" },
      providerRouting: { ...args.providerRouting, modelTrials: noTrials, codexModelTrials: noTrials },
      config: args.mountProvider === "codex"
        ? { ...activeConfig, workerProviders: { ...activeConfig.workerProviders, codexModel: args.model } }
        : activeConfig,
    });
    return args.runId === undefined ? start()
      : whilePairedCopyLive(join(config().root, "state", "inflight"), args.runId, start);
  };
}

async function headroomReason(pin: ModelPin, ports: FixLineagePorts): Promise<string | undefined> {
  const short = await ports.capacity(pin.provider).then(async capacity => {
    if (!capacity || capacity.provider !== pin.provider) return "capacity-unread";
    // W1-T19364: a replay is a comparison, so it stops before live work does and never spends a credits lane.
    const eligibility = comparisonEligibility(capacity, ports.reservePercent());
    if (!eligibility.eligible) return eligibility.reason;
    if (eligibility.lane !== undefined) return "below-reserve";
    return pin.model !== "" && await ports.modelIncident?.(pin) ? "model-incident" : undefined;
  }, () => "capacity-unread");
  return short === undefined ? undefined : `${pin.provider}:${short}`;
}

const notStartedReason = ({ notStarted, spawnWithheld }: FixReceipt): string =>
  spawnWithheld ? `${notStarted}: ${spawnWithheld.detail}` : String(notStarted);

const offPin = "fixer-off-pin";

function pinReason(receipt: FixReceipt, request: LineageArmRequest): string | undefined {
  if (receipt.notStarted) return `fix-worker-not-started: ${notStartedReason(receipt)}`;
  if (receipt.isError || receipt.apiError || receipt.usageRefusal) return workerIncomplete;
  if (receipt.provider !== request.pin.provider || (receipt.servedModel ?? receipt.routedModel) !== request.pin.model) return offPin;
  if (request.fork && (!receipt.sessionId || receipt.sessionId === request.fork.sessionId || receipt.continuation?.mode !== "resumed")) {
    return "builder-fork-unconfirmed";
  }
  if (request.arm === "B" && receipt.continuation?.mode !== "fresh-handoff") return "fresh-handoff-unconfirmed";
  return undefined;
}

function recordGrade(before: readonly CriterionVerdict[], after: ShadowGrade) {
  const unmet = unmetReviewCriteria(after.criteria.map((criterion, i) => ({ ...criterion, id: i + 1 })));
  const regressions = unmet.flatMap(c => {
    const sameClaim = before.flatMap((prior, i) => prior.claim === c.claim ? [{ prior, id: i + 1 }] : []);
    const matches = sameClaim.length === 1 ? sameClaim : sameClaim.filter(m => m.prior.proof === c.proof);
    return matches.length === 1 && matches[0]!.prior.met ? [matches[0]!.id] : [];
  });
  return { shadow_verdict: after.verdict, unmet_after: unmet.map(c => c.id), regressed_criteria: regressions };
}

/** `interrupted`: the arm that is to be run again, and why.
 * An arm an earlier run settled is kept, under that run's id so its pairs still join. `held`: headroom still holds an arm
 * back, or no worker may start. `ran`: a worker was started for an arm now. `stopped`: why no worker may start; the next
 * arm and the next case would meet the same hold, so the run ends there. `fault`: the repairs were paid for and gave no
 * verdict. That is likely true of the next one too, so the run ends, and the case is finished: kept, it would be the first
 * case of every later run. */
async function replayCase(trial: FixLineageCase, rows: readonly Row[], runId: string, ports: FixLineagePorts):
Promise<{ held: boolean; ran: boolean; stopped?: string; fault?: string; interrupted?: string }> {
  const earlier = rows.filter(row => row.step === armStep && row.case_key === trial.key);
  const caseRun = textOf(earlier.at(-1)?.run_id) ?? runId;
  const settled = new Map(earlier.filter(row => row.run_id === caseRun && settledArm(row)).map(row => [row.arm, row]));
  let held = false;
  let ran = false;
  let stopped: string | undefined;
  let fault: string | undefined;
  let interruption: string | undefined;
  let judged = [...settled.values()].some(row => row.shadow_verdict != null);
  const common = { run_id: caseRun, task_id: trial.taskId, case_key: trial.key, pr_url: trial.prUrl, head_sha: trial.failedHead,
    reviewer_provider: trial.reviewer?.provider ?? null, reviewer_model: trial.reviewer?.model ?? null };
  const clock = ports.clock ?? systemClock;
  const before = reviewCriteria(trial.review);
  const indexed = before?.map((c, i) => ({ ...c, criterionIndex: i + 1 }));
  const unmet = indexed && unmetReviewCriteria(indexed);
  const unmetBefore = unmet?.map(c => c.criterionIndex) ?? null;
  const attempted: Arm[] = [];
  const skipped: Partial<Record<Arm, string>> = {};
  const prepared = trial.fixer && trial.reviewer && indexed
    ? await ports.prepare(trial).then(value => ({ value, reason: undefined }), error => ({
        value: undefined, reason: `case-setup: ${errorMessage(error)}`,
      }))
    : { value: undefined, reason: !trial.buildRead ? buildNotRead : !trial.fixer ? "builder-model-unavailable" :
      !trial.reviewer ? "reviewer-model-unavailable" : "failed-review-criteria-unavailable" };
  const data = prepared.value;
  const prompt = data && indexed && unmet && renderFixPrompt({
    task: data.task, branch: data.branch, round: 1, harnessCommits: true, baselineDiffFiles: data.baselineFiles,
    evidence: { review: { unmetCriteria: unmet, summary: String((trial.review.decision_verdict as Row).summary ?? ""),
      metCriteria: metCriteriaForFix(indexed), findings: ports.findings(rows, trial) } },
  });
  for (const arm of arms) {
    const prior = settled.get(arm);
    if (prior) {
      if (prior.arm_attempted === true) attempted.push(arm);
      if (typeof prior.skipped_reason === "string") skipped[arm] = prior.skipped_reason;
      continue;
    }
    // Read before every arm: a hold can begin while a paid arm is running. That arm still gets its verdict.
    stopped = ports.startHold?.();
    if (stopped !== undefined) break;
    const started = clock.now();
    let short = false;
    let workerRan = false;
    let reason = prepared.reason;
    let pin = arm === "D" ? undefined : trial.fixer;
    let receipt: FixReceipt | undefined;
    let grade: ReturnType<typeof recordGrade> | undefined;
    let lineageHead: string | undefined;
    let saving = false;
    let interrupted = false;
    try {
      if (!reason && arm === "D") {
        const provider = trial.fixer && shadowProviderOf(trial.fixer.provider);
        const model = provider && data && await ports.otherModel(provider, data);
        pin = provider && model ? { provider, model } : undefined;
        if (!pin) {
          // A lab that is out of headroom can name no model now, and that passes.
          const lab = provider && await headroomReason({ provider, model: "" }, ports);
          short = lab !== undefined;
          reason = lab ?? otherLabModelMissing;
        }
      }
      let fork: LineageArmRequest["fork"];
      if (!reason && arm === "C") {
        if (pin?.provider !== "claude") reason = notClaudeBuilt;
        else {
          const transcript = trial.builderSession && ports.transcript(trial.builderSession);
          if (!transcript) reason = "builder-transcript-absent";
          else fork = { sessionId: trial.builderSession!, transcript };
        }
      }
      if (!reason && pin && trial.reviewer && data && prompt && before) {
        reason = await headroomReason(pin, ports);
        if (!reason && (pin.provider !== trial.reviewer.provider || pin.model !== trial.reviewer.model)) reason = await headroomReason(trial.reviewer, ports);
        short = reason !== undefined;
        if (!reason) {
          const reviewer = trial.reviewer;
          const continuation = arm === "B" ? { provider: pin.provider, contextPrompt: handoffOf(data) } :
            fork ? { provider: pin.provider, contextPrompt: "Continue from the sealed copy of the builder session." } : undefined;
          const request = { arm, pin, prompt, continuation, fork };
          workerRan = true;
          await ports.attempt(trial, request, data, async (save, result) => {
            // Kept before the repair is saved: the worker is paid for, whatever happens to its work.
            receipt = result;
            saving = true;
            const head = save && await save();
            saving = false;
            lineageHead = head?.sha;
            if (result.notStarted) {
              workerRan = false;
              stopped = notStartedReason(result);
            }
            // A provider's own usage refusal is a headroom shortfall too.
            if (result.usageRefusal) short = true;
            reason = pinReason(result, request) ?? (head ? undefined : "fix-head-unavailable");
            interrupted = reason !== undefined && !short && (result.apiError || result.exit?.kind === "signal" || reason === offPin);
            if (reason || !head) return;
            reason = await headroomReason(reviewer, ports);
            short = reason !== undefined;
            if (reason) return;
            const argv = [...shadowReviewArgs(`${trial.owner}/${trial.repo}`, reviewer, head.sha),
              "--execution-mode", "semantic", ...otherWorkerProviders(reviewer.provider)
                .flatMap(provider => ["--exclude-provider", provider])];
            grade = recordGrade(before, await ports.shadow(trial, data, head, argv));
          });
          if (!grade && !reason) reason = "fix-head-unavailable";
        }
      }
    } catch (error) {
      // Not erased: the failure becomes this arm's skipped reason, written to its fix.lineage_replay row below.
      reason = `${saving ? "fix-not-saved" : receipt ? "shadow-or-teardown" : "fix-attempt"}: ${errorMessage(error)}`;
      grade = undefined;
      interrupted = error instanceof LineageInterruptedError;
      if (saving) fault = `a repair could not be saved: ${errorMessage(error)}`;
    }
    // Once per arm: the case is kept and the run ends, because the next case would meet the same fault now. An arm that is
    // interrupted again is settled with its reason, or one lasting fault would be paid for in every later run.
    interrupted &&= !earlier.some(row => row.run_id === caseRun && row.arm === arm && row.interrupted === true);
    short ||= interrupted;
    if (workerRan) attempted.push(arm);
    ran ||= workerRan;
    if (reason) skipped[arm] = reason;
    held ||= short;
    judged ||= grade !== undefined;
    const tokens = receipt?.tokenUsageState === "observed" ? receipt.tokens : null;
    ports.writeRow({ ...common, step: armStep, arm, skipped_reason: reason ?? null,
      headroom_short: short, arm_attempted: workerRan, not_started: stopped ?? null, interrupted,
      fixer_provider: pin?.provider ?? null, fixer_model: pin?.model ?? null, arm_head_sha: lineageHead ?? null,
      continuation: receipt?.continuation ?? null, shadow_verdict: null, unmet_before: unmetBefore,
      unmet_after: null, regressed_criteria: null, ...grade, tokens,
      ...(tokens ? cacheTokenLedgerFields(tokens) : {}), token_usage_state: receipt?.tokenUsageState ?? null,
      notional_cost_usd: receipt?.notionalCostUsd ?? receipt?.sdkReportedUsageRatedUsd ?? null,
      wall_ms: clock.now() - started });
    if (interrupted) interruption = `arm ${arm} of ${trial.taskId} was interrupted: ${reason}`;
    if (stopped !== undefined || fault !== undefined || interrupted) break;
  }
  held ||= stopped !== undefined;
  if (fault === undefined && !held && attempted.length > 0 && !judged) fault = `no repair of ${trial.taskId} got a verdict`;
  ports.writeRow({ ...common, step: held ? heldStep : caseStep, arms_run: attempted, skipped_arms: skipped });
  return { held, ran, stopped, fault, interrupted: interruption };
}

function median(values: number[]): number | string {
  values.sort((a, b) => a - b);
  if (!values.length) return "unavailable";
  return (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2;
}

const measured = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The six paired comparisons; `paid` is the left arm of a pair and `control` the right. */
export function fixLineagePairs(rows: readonly Row[]) {
  const byCase = new Map<string, Map<unknown, Row | null>>();
  for (const row of rows) {
    if (row.step !== armStep || row.skipped_reason != null || !arms.some(arm => arm === row.arm)) continue;
    if (typeof row.run_id !== "string" || typeof row.case_key !== "string") continue;
    const key = JSON.stringify([row.run_id, row.case_key]);
    const pair = byCase.get(key) ?? new Map();
    pair.set(row.arm, pair.has(row.arm) ? null : row);
    byCase.set(key, pair);
  }
  const verdict = (row: Row | null | undefined) =>
    row?.shadow_verdict === "pass" || row?.shadow_verdict === "fail" ? row.shadow_verdict : undefined;
  return arms.flatMap((left, index) => arms.slice(index + 1).map(right => ({ left, right,
    ...mcnemarExact([...byCase.values()].flatMap(pair => {
      const paid = verdict(pair.get(left)), control = verdict(pair.get(right));
      return paid && control ? [{ paid, control }] : [];
    })) })));
}

export function fixLineageArmMedians(rows: readonly Row[], arm: Arm) {
  const attempted = rows.filter(row => row.step === armStep && row.arm === arm && row.arm_head_sha != null &&
    row.headroom_short !== true);
  const tokenTotals = attempted.flatMap(row => {
    const tokens = row.tokens as TokenUsage | null;
    if (!tokens) return [];
    // Codex reports cached reads inside input; Claude reports its cache counters separately.
    const values = [tokens.input, tokens.output, tokens.cacheCreation,
      row.fixer_provider === "codex" ? 0 : tokens.cacheRead];
    return values.every(measured) ? [values.reduce((sum, n) => sum + n, 0)] : [];
  });
  return { tokens: median(tokenTotals), notionalCostUsd: median(attempted.map(r => r.notional_cost_usd).filter(measured)),
    wallMs: median(attempted.map(r => r.wall_ms).filter(measured)) };
}

/** The arm rows of every replayed case, one run per case (the latest), so no case counts twice. */
export function completedFixLineageRows(rows: readonly Row[]): Row[] {
  const unfinished = unfinishedCases(rows);
  const runOf = new Map(rows.flatMap(row => row.step === caseStep ? [[row.case_key, row.run_id] as const] : []));
  return rows.filter(row => row.step === armStep && !neverStarted(row) && !unfinished.has(row.case_key) &&
    runOf.has(row.case_key) && runOf.get(row.case_key) === row.run_id);
}

export function renderFixLineageReadout(rows: readonly Row[]): string[] {
  return [
    "Arms | Both pass | Both fail | Left only | Right only | Exact McNemar p",
    ...fixLineagePairs(rows).map(stats =>
      `${stats.left}/${stats.right} | ${stats.bothPass} | ${stats.bothFail} | ${stats.paidOnly} | ${stats.controlOnly} | ` +
      (stats.pairs ? Number(stats.pValue.toPrecision(12)) : "unavailable")),
    "", "Arm | Median tokens | Median notional USD | Median wall ms",
    ...arms.map(arm => {
      const m = fixLineageArmMedians(rows, arm);
      return `${arm} | ${m.tokens} | ${m.notionalCostUsd} | ${m.wallMs}`;
    }),
  ];
}

/** The exit code of a replay that stopped because the fleet starts no new work, or an arm was interrupted: a later run goes on. */
export const FIX_LINEAGE_HELD_EXIT = 3;

export async function fixLineageReplayCommand(argv: readonly string[], ports: FixLineagePorts): Promise<number> {
  const log = ports.log ?? console.log;
  try {
    const { values } = parseArgs({ args: [...argv], options: {
      "confirm-spend": { type: "boolean" }, since: { type: "string" },
      task: { type: "string", multiple: true }, readout: { type: "boolean" }, sample: { type: "boolean" },
    } });
    if (values.readout) {
      if (values.since || values.task || values.sample) throw new Error("--readout takes no case filters");
      for (const line of renderFixLineageReadout(await ports.readRows(FIX_LINEAGE_RESULT_STEPS))) log(line);
      return 0;
    }
    const optIn = replayOptIn(argv);
    if (!optIn.enabled) throw new Error(optIn.reason);
    const date = values.since ?? "";
    const since = Date.parse(date);
    if (values.sample) {
      if (values.since || values.task) throw new Error("--sample takes no other case filters");
    } else if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(date) || !Number.isFinite(since)) {
      throw new Error("--since requires an ISO date or timestamp with timezone");
    }
    const runId = (ports.runId ?? randomUUID)();
    const read = await ports.readRows(FIX_LINEAGE_REPLAY_STEPS,
      values.sample ? fixLineageInputsSince((ports.clock ?? systemClock).now()) : undefined);
    let recorded = 0, held = 0, ran = 0;
    // Read before a case too, so a held fleet costs no reading of its pull request.
    let stopped: string | undefined;
    let fault: string | undefined;
    let interrupted: string | undefined;
    const mayStart = () => fault === undefined && interrupted === undefined && (stopped ??= ports.startHold?.()) === undefined;
    if (values.sample) {
      // A case that needs no worker (its evidence is missing) is recorded at no cost and takes no place. A held one takes a
      // place: the provider that is short for it is short for the next case too. This run's own rows count at once, so the
      // totals over all runs bound it as well.
      const rows = [...read];
      const own: FixLineagePorts = { ...ports, writeRow: row => { ports.writeRow(row); rows.push(row); } };
      const seen = new Set<string>();
      while (ran < FIX_LINEAGE_SAMPLE.casesPerRun && mayStart()) {
        const trial = fixLineageSample(rows, (ports.clock ?? systemClock).now()).cases.find(({ key }) => !seen.has(key));
        if (!trial) break;
        seen.add(trial.key);
        const outcome = await replayCase(trial, rows, runId, own);
        if (outcome.held) held++;
        else recorded++;
        if (outcome.held || outcome.ran) ran++;
        ({ stopped, fault, interrupted } = outcome);
      }
    } else {
      for (const trial of pendingFixLineageCases(read, since, values.task ?? [])) {
        if (!mayStart()) break;
        const outcome = await replayCase(trial, read, runId, ports);
        if (outcome.held) held++;
        else recorded++;
        ({ stopped, fault, interrupted } = outcome);
      }
    }
    const why = fault ?? interrupted ?? (stopped === undefined ? undefined : `no worker may start: ${stopped}`);
    log(`fix-lineage-replay: recorded ${recorded} case(s) in run ${runId}` + (held > 0 ? `; ${held} held for a later run` : "") +
      (why === undefined ? "" : `; stopped because ${why}`));
    if (why === undefined) return 0;
    ports.onStopped?.(why);
    return fault === undefined ? FIX_LINEAGE_HELD_EXIT : 2;
  } catch (error) {
    // stderr by default: a detached cadence child keeps only that stream.
    (ports.log ?? console.error)(`fix-lineage-replay: ${errorMessage(error)}`);
    return 2;
  }
}
