import { copyFileSync, constants, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { WORKER_PROVIDER_IDS, isWorkerProviderId, type WorkerProviderId } from "./config.js";
import { metCriteriaForFix } from "./fix-self-check.js";
import { mcnemarExact } from "./paired-trial.js";
import { DEFAULT_RISK, type TaskRisk } from "./plan.js";
import { renderFixPrompt, type FixReviewFinding } from "./prompt-render.js";
import { replayOptIn } from "./replay-harness.js";
import { unmetReviewCriteria, type CriterionVerdict } from "./review.js";
import { evaluatorModel } from "./reviewer-calibration.js";
import { shadowProviderOf, shadowReviewArgs } from "./review-shadow-pairs.js";
import { execFileRouted } from "./spawn-helper.js";
import { withTempDir } from "./tmp.js";
import { cacheTokenLedgerFields, linkWorktreeNodeModules, type SpawnWorkerArgs, type TokenUsage, type WorkerResult } from "./worker.js";
import { systemClock, type Clock } from "./clock.js";
import { CLAUDE_TRANSCRIPTS_REL, workerClaudeCredentialDir } from "./worker-home.js";
import { providerEligibility, type ProviderCapacity, type ProviderHeadroomTiming } from "./worker-provider.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

type Row = Record<string, unknown>;
type ModelPin = { provider: WorkerProviderId; model: string };
const arms = ["A", "B", "C", "D"] as const;
type Arm = typeof arms[number];
const armStep = "fix.lineage_replay";
const caseStep = "fix.lineage_replay.case";
/** A case still short of provider headroom: not its case row, so a later run finishes it. */
const heldStep = "fix.lineage_replay.held";
export const FIX_LINEAGE_INPUT_STEPS = ["fix.done", "review.posted", "implement.done", "review.finding"];
export const FIX_LINEAGE_RESULT_STEPS = [armStep];
/** The inputs plus what was already replayed. */
export const FIX_LINEAGE_REPLAY_STEPS = [...FIX_LINEAGE_INPUT_STEPS, armStep, caseStep];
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
        { provider: reviewer.provider, model: reviewer.model } : undefined, builderSession: textOf(builder?.session_id) });
  }
  return [...cases.values()];
}

/** The cases with no case row, oldest failed review first: a case is replayed once. */
export function pendingFixLineageCases(rows: readonly Row[], since: number, tasks: readonly string[]): FixLineageCase[] {
  const replayed = new Set(rows.flatMap(row => row.step === caseStep ? [row.case_key] : []));
  return fixLineageCases(rows, since, tasks).filter(trial => !replayed.has(trial.key))
    .sort((a, b) => Date.parse(String(a.review.ts)) - Date.parse(String(b.review.ts)));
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
      await git(["add", "-A", "--", ".", ":(exclude)node_modules"]);
      await git(["-c", "user.name=Remudero replay", "-c", "user.email=replay@remudero.invalid",
        "commit", "--allow-empty", "--no-verify", "-m", "fix lineage replay"]);
      return { dir, sha: (await git(["rev-parse", "HEAD"])).trim() };
    };
    return body({ root, dir, commit });
  });
}

type FixReceipt = Pick<WorkerResult, "provider" | "sessionId" | "servedModel" | "routedModel" | "continuation" |
  "tokens" | "tokenUsageState" | "notionalCostUsd" | "sdkReportedUsageRatedUsd" | "isError" | "apiError" | "usageRefusal" | "notStarted">;
type ShadowGrade = { verdict: "pass" | "fail"; criteria: readonly Pick<CriterionVerdict, "claim" | "proof" | "met">[] };

export interface FixLineagePorts {
  readRows: (steps: readonly string[]) => Promise<readonly Row[]>;
  writeRow: (row: Row & { step: string; task_id: string; run_id: string }) => void;
  findings: (rows: readonly Row[], trial: FixLineageCase) => FixReviewFinding[];
  reservePercent: () => number;
  timing?: () => ProviderHeadroomTiming;
  capacity: (provider: WorkerProviderId) => Promise<ProviderCapacity | undefined>;
  otherModel: (provider: WorkerProviderId, prepared: PreparedLineageCase) => string | undefined;
  transcript: (sessionId: string) => string | undefined;
  prepare: (trial: FixLineageCase) => Promise<PreparedLineageCase>;
  attempt: (trial: FixLineageCase, request: LineageArmRequest, prepared: PreparedLineageCase,
    judge: (head: LineageArmHead | null, receipt: FixReceipt) => Promise<void>) => Promise<void>;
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

async function headroomReason(pin: ModelPin, ports: FixLineagePorts): Promise<string | undefined> {
  const short = await ports.capacity(pin.provider).then(capacity => {
    if (!capacity || capacity.provider !== pin.provider) return "capacity-unread";
    const eligibility = providerEligibility(capacity, ports.reservePercent(), ports.timing?.());
    return eligibility.eligible ? undefined : eligibility.reason;
  }, () => "capacity-unread");
  return short === undefined ? undefined : `${pin.provider}:${short}`;
}

function pinReason(receipt: FixReceipt, request: LineageArmRequest): string | undefined {
  if (receipt.isError || receipt.apiError || receipt.usageRefusal || receipt.notStarted) return "fix-worker-incomplete";
  if (receipt.provider !== request.pin.provider || (receipt.servedModel ?? receipt.routedModel) !== request.pin.model) return "fixer-off-pin";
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

/** An arm an earlier run settled is kept, under that run's id so its pairs still join. Returns false when headroom still
 * holds an arm back. */
async function replayCase(trial: FixLineageCase, rows: readonly Row[], runId: string, ports: FixLineagePorts): Promise<boolean> {
  const earlier = rows.filter(row => row.step === armStep && row.case_key === trial.key);
  const caseRun = textOf(earlier.at(-1)?.run_id) ?? runId;
  const settled = new Map(earlier.filter(row => row.run_id === caseRun && row.headroom_short !== true).map(row => [row.arm, row]));
  let held = false;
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
    : { value: undefined, reason: !trial.fixer ? "builder-model-unavailable" :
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
    const started = clock.now();
    let short = false;
    let reason = prepared.reason;
    let pin = arm === "D" ? undefined : trial.fixer;
    let receipt: FixReceipt | undefined;
    let grade: ReturnType<typeof recordGrade> | undefined;
    let lineageHead: string | undefined;
    try {
      if (!reason && arm === "D") {
        const provider = trial.fixer && shadowProviderOf(trial.fixer.provider);
        const model = provider && data && ports.otherModel(provider, data);
        pin = provider && model ? { provider, model } : undefined;
        if (!pin) reason = "other-lab-fix-model-unavailable";
      }
      let fork: LineageArmRequest["fork"];
      if (!reason && arm === "C") {
        if (pin?.provider !== "claude") reason = "builder-provider-is-not-claude";
        else {
          const transcript = trial.builderSession && ports.transcript(trial.builderSession);
          if (!transcript) reason = "builder-transcript-absent";
          else fork = { sessionId: trial.builderSession!, transcript };
        }
      }
      if (!reason && pin && trial.reviewer && data && prompt && before) {
        reason = await headroomReason(pin, ports);
        if (!reason && pin.provider !== trial.reviewer.provider) reason = await headroomReason(trial.reviewer, ports);
        short = reason !== undefined;
        if (!reason) {
          const reviewer = trial.reviewer;
          const continuation = arm === "B" ? { provider: pin.provider, contextPrompt: handoffOf(data) } :
            fork ? { provider: pin.provider, contextPrompt: "Continue from the sealed copy of the builder session." } : undefined;
          const request = { arm, pin, prompt, continuation, fork };
          attempted.push(arm);
          await ports.attempt(trial, request, data, async (head, result) => {
            receipt = result;
            lineageHead = head?.sha;
            // A provider's own usage refusal is a headroom shortfall too.
            if (result.usageRefusal) short = true;
            reason = pinReason(result, request) ?? (head ? undefined : "fix-head-unavailable");
            if (reason || !head) return;
            reason = await headroomReason(reviewer, ports);
            short = reason !== undefined;
            if (reason) return;
            const argv = [...shadowReviewArgs(`${trial.owner}/${trial.repo}`, reviewer, head.sha),
              "--execution-mode", "semantic", ...WORKER_PROVIDER_IDS.filter(p => p !== reviewer.provider)
                .flatMap(provider => ["--exclude-provider", provider])];
            grade = recordGrade(before, await ports.shadow(trial, data, head, argv));
          });
          if (!grade && !reason) reason = "fix-head-unavailable";
        }
      }
    } catch (error) {
      // Not erased: the failure becomes this arm's skipped reason, written to its fix.lineage_replay row below.
      reason = `${receipt ? "shadow-or-teardown" : "fix-attempt"}: ${errorMessage(error)}`;
      grade = undefined;
    }
    if (reason) skipped[arm] = reason;
    held ||= short;
    const tokens = receipt?.tokenUsageState === "observed" ? receipt.tokens : null;
    ports.writeRow({ ...common, step: armStep, arm, skipped_reason: reason ?? null,
      headroom_short: short, arm_attempted: attempted.includes(arm),
      fixer_provider: pin?.provider ?? null, fixer_model: pin?.model ?? null, arm_head_sha: lineageHead ?? null,
      continuation: receipt?.continuation ?? null, shadow_verdict: null, unmet_before: unmetBefore,
      unmet_after: null, regressed_criteria: null, ...grade, tokens,
      ...(tokens ? cacheTokenLedgerFields(tokens) : {}), token_usage_state: receipt?.tokenUsageState ?? null,
      notional_cost_usd: receipt?.notionalCostUsd ?? receipt?.sdkReportedUsageRatedUsd ?? null,
      wall_ms: clock.now() - started });
  }
  ports.writeRow({ ...common, step: held ? heldStep : caseStep, arms_run: attempted, skipped_arms: skipped });
  return !held;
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

/** The arm rows of every case that has a case row, one run per case (the latest), so no case counts twice. */
export function completedFixLineageRows(rows: readonly Row[]): Row[] {
  const runOf = new Map(rows.flatMap(row => row.step === caseStep ? [[row.case_key, row.run_id] as const] : []));
  return rows.filter(row => row.step === armStep && runOf.has(row.case_key) && runOf.get(row.case_key) === row.run_id);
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

export async function fixLineageReplayCommand(argv: readonly string[], ports: FixLineagePorts): Promise<number> {
  const log = ports.log ?? console.log;
  try {
    const { values } = parseArgs({ args: [...argv], options: {
      "confirm-spend": { type: "boolean" }, since: { type: "string" },
      task: { type: "string", multiple: true }, readout: { type: "boolean" },
    } });
    if (values.readout) {
      if (values.since || values.task) throw new Error("--readout takes no case filters");
      for (const line of renderFixLineageReadout(await ports.readRows(FIX_LINEAGE_RESULT_STEPS))) log(line);
      return 0;
    }
    const optIn = replayOptIn(argv);
    if (!optIn.enabled) throw new Error(optIn.reason);
    const date = values.since ?? "";
    const since = Date.parse(date);
    if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(date) || !Number.isFinite(since)) {
      throw new Error("--since requires an ISO date or timestamp with timezone");
    }
    const rows = await ports.readRows(FIX_LINEAGE_REPLAY_STEPS);
    const cases = pendingFixLineageCases(rows, since, values.task ?? []);
    const runId = (ports.runId ?? randomUUID)();
    let recorded = 0;
    for (const trial of cases) if (await replayCase(trial, rows, runId, ports)) recorded++;
    log(`fix-lineage-replay: recorded ${recorded} case(s) in run ${runId}` +
      (recorded < cases.length ? `; ${cases.length - recorded} held for headroom` : ""));
    return 0;
  } catch (error) {
    // stderr by default: a detached cadence child keeps only that stream.
    (ports.log ?? console.error)(`fix-lineage-replay: ${errorMessage(error)}`);
    return 2;
  }
}
