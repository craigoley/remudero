import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { availableParallelism, hostname, loadavg, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";

import { readAffectedSuitesInput, selectAffectedSuites, type AffectedSuitesInput } from "./affected-suites.js";
import { flagValue } from "./cli-args.js";
import { defaultPreflightSpawn, spawnFailureDetail, typecheckStep, type PreflightSpawn } from "./commit-message.js";
import { LEDGER_STEP_FACTS_ENV, ownLedgerStepFacts } from "./ledger-step-facts.js";
import { CENSUS_POPULATION, isRuleSuitePath, type CensusPopulationMember } from "./rule-suites.js";
import { resolveTestPath } from "./test-path-resolver.js";
import { maskLiterals, stripComments } from "./test-impact-map.js";
import { ciControlPlaneParity } from "./ci-control-plane.js";
import { clockFromMillisFn, systemClock } from "./clock.js";
import { resolveHostPole, type HostPole } from "./host-parity.js";
import { observeSynchronousPreflightPhase, type PreflightPhaseReporter } from "./preflight-phase-progress.js";
import { createStaticCheckTiming, type StaticCheckTiming } from "./preflight-step-timing.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { isHolderStale, reclaimStaleLock } from "./fs-race-safe.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { shortPathWhenTooLong } from "./short-path-root.js";
import { acquireTestSlot, lowPriorityCommand, testSlotExecutionAllowed, TEST_FILE_PEAK_BYTES, testRunArgv, type TestSlotLease, type TestSlotOptions } from "./test-slot.js";
// W1-T3099: the judge's own two primitives, imported rather than re-derived.
import { criterionFieldTampered, planOnlyDiff } from "./review.js";
import { hostWorktreeGit } from "./worktree-git.js";

const require = createRequire(import.meta.url);

/** BACKSTOP (W1-T1266): 30 minutes catches stalled local suites; two full runs took 17.1 minutes
 * on 2026-09-09. CI retains its independent 35-minute timeout. Keep only this kind tag here:
 * the census scans the whole block, so naming another kind would make the declaration ambiguous. */
export const LOCAL_FULL_SUITE_TIMEOUT_MS = 30 * 60 * 1_000;

const BOUNDED_SUITE_OUTPUT_TAIL_CHARS = 4_096;
const BOUNDED_SUITE_SPAWN_MAX_BUFFER = 64 * 1024 * 1024;
const SELF_SYNC_GUARD_ENV_NAME = "RMD_SELF_SYNC_DONE";
const TSX_LOADER_PATH = require.resolve("tsx");
const WORKER_CONTAINMENT_URL = new URL("./worker-containment.ts", import.meta.url).href;
export const CI_COVERAGE_SHARD_COUNT = 24;
const COVERAGE_FREE_RESERVE_BYTES = 20 * 1024 ** 3;
const MAX_COVERAGE_SCRATCH_PATH = 60;
/** The host's scratch mount, the default scratch root when it is a mount (deploy/scratch-mounts.sh). */
const HOST_SCRATCH_ROOT = "/mnt/scratch";
const SCRATCH_ROOT_ENV_NAME = "RMD_SCRATCH_ROOT";

/** A local route is deliberately narrower than CI parity: it is permission to re-drive one stale
 * verdict, not permission to run an arbitrary check name copied from GitHub. */
export interface LocalMergeCheckRoute {
  checkName: string;
  command: string;
  args: readonly string[];
  timeoutMs: number;
}

/** W1-T3422's complete allow-list. Every name must remain a real `ci.yml` job; the contract test
 * below its exported validator catches a renamed/removed job before this can silently broaden. */
export const LOCAL_MERGE_CHECK_ROUTES: readonly LocalMergeCheckRoute[] = [
  {
    checkName: "comment-load-ratchet",
    command: "npm",
    args: ["run", "--silent", "comment-load-signal"],
    timeoutMs: 60_000,
  },
];

/** Returns a route only when the observed required-check name is declared exactly. */
export function localMergeRouteForCheck(checkName: string): LocalMergeCheckRoute | undefined {
  return LOCAL_MERGE_CHECK_ROUTES.find((route) => route.checkName === checkName);
}

/** The CI definition is the authority for route names. This is intentionally a verifier rather
 * than a fallback: an unrecognised check has no executable local route. */
export function localMergeRouteContractErrors(ciYamlText: string): string[] {
  const ciJobs = new Set(parseCiJobNames(ciYamlText));
  return LOCAL_MERGE_CHECK_ROUTES.filter((route) => !ciJobs.has(route.checkName)).map(
    (route) => `local merge route ${route.checkName} is not a ci.yml job`,
  );
}

export type IsolatedMergeRouteOutcome =
  | "passed"
  | "invalid-input"
  | "source-unreadable"
  | "head-moved"
  | "main-moved"
  | "merge-failed"
  | "route-failed";

export interface IsolatedMergeRouteResult {
  outcome: IsolatedMergeRouteOutcome;
  detail: string;
}

const LOCAL_MERGE_GIT_TIMEOUT_MS = 60_000;
const SHA40 = /^[0-9a-f]{40}$/i;
const LOCAL_MERGE_COMMITTER_ARGS = [
  "-c",
  "user.name=Remudero isolated check",
  "-c",
  "user.email=isolated-check@remudero.invalid",
] as const;

function localMergeSpawn(
  command: string,
  args: readonly string[],
  cwd?: string,
  timeout: number = LOCAL_MERGE_GIT_TIMEOUT_MS,
) {
  return spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: BOUNDED_SUITE_SPAWN_MAX_BUFFER,
  });
}

function localMergeFailureDetail(result: ReturnType<typeof localMergeSpawn>): string {
  const text = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.trim();
  return (text || result.error?.message || `exit ${String(result.status)}`).slice(-1_024);
}

/** In an isolated clone, verify observed head/main SHAs, merge without committing, and run one
 * declared bounded command. Keep refs and cleanup away from the daemon; any non-pass declines redrive. */
export function runIsolatedLocalMergeRoute(
  repoRoot: string,
  input: { prNumber: number; headSha: string; mainSha: string; route: LocalMergeCheckRoute },
): IsolatedMergeRouteResult {
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0 || !SHA40.test(input.headSha) || !SHA40.test(input.mainSha)) {
    return { outcome: "invalid-input", detail: "PR number or observed SHA was malformed" };
  }
  const sandbox = mkdtempSync(join(tmpdir(), "rmd-stale-red-merge-"));
  const headRef = "rmd-stale-red-head";
  const mainRef = "rmd-stale-red-main";
  try {
    const origin = localMergeSpawn("git", ["-C", repoRoot, "remote", "get-url", "origin"]);
    const originUrl = String(origin.stdout ?? "").trim();
    if (origin.status !== 0 || originUrl === "") {
      return { outcome: "source-unreadable", detail: `could not read source origin: ${localMergeFailureDetail(origin)}` };
    }
    const clone = localMergeSpawn("git", ["clone", "--no-checkout", "--shared", repoRoot, sandbox]);
    if (clone.status !== 0) return { outcome: "source-unreadable", detail: `could not create isolated clone: ${localMergeFailureDetail(clone)}` };
    const setOrigin = localMergeSpawn("git", ["-C", sandbox, "remote", "set-url", "origin", originUrl]);
    if (setOrigin.status !== 0) return { outcome: "source-unreadable", detail: `could not set isolated origin: ${localMergeFailureDetail(setOrigin)}` };
    const fetchHead = localMergeSpawn("git", ["-C", sandbox, "fetch", "--no-tags", "origin", `refs/pull/${input.prNumber}/head:refs/heads/${headRef}`]);
    if (fetchHead.status !== 0) return { outcome: "source-unreadable", detail: `could not fetch PR head: ${localMergeFailureDetail(fetchHead)}` };
    const fetchMain = localMergeSpawn("git", ["-C", sandbox, "fetch", "--no-tags", "origin", `refs/heads/main:refs/heads/${mainRef}`]);
    if (fetchMain.status !== 0) return { outcome: "source-unreadable", detail: `could not fetch main: ${localMergeFailureDetail(fetchMain)}` };
    const observedHead = localMergeSpawn("git", ["-C", sandbox, "rev-parse", headRef]);
    if (observedHead.status !== 0 || String(observedHead.stdout ?? "").trim() !== input.headSha) {
      return { outcome: "head-moved", detail: "PR head changed after the sweep snapshot" };
    }
    const observedMain = localMergeSpawn("git", ["-C", sandbox, "rev-parse", mainRef]);
    if (observedMain.status !== 0 || String(observedMain.stdout ?? "").trim() !== input.mainSha) {
      return { outcome: "main-moved", detail: "main changed after the sweep snapshot" };
    }
    const checkout = localMergeSpawn("git", ["-C", sandbox, "checkout", "--detach", headRef]);
    if (checkout.status !== 0) return { outcome: "source-unreadable", detail: `could not checkout PR head: ${localMergeFailureDetail(checkout)}` };
    const merge = localMergeSpawn("git", ["-C", sandbox, ...LOCAL_MERGE_COMMITTER_ARGS, "merge", "--no-commit", "--no-ff", mainRef]);
    if (merge.status !== 0) return { outcome: "merge-failed", detail: localMergeFailureDetail(merge) };
    const sourceModules = join(repoRoot, "node_modules");
    const sandboxModules = join(sandbox, "node_modules");
    if (existsSync(sourceModules) && !existsSync(sandboxModules)) symlinkSync(sourceModules, sandboxModules, "dir");
    const route = localMergeSpawn(input.route.command, input.route.args, sandbox, input.route.timeoutMs);
    return route.status === 0
      ? { outcome: "passed", detail: `${input.route.command} ${input.route.args.join(" ")} passed on the isolated merge` }
      : { outcome: "route-failed", detail: localMergeFailureDetail(route) };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

export function coverageShardConcurrency(cpuCount: number = availableParallelism()): number {
  const finite = Number.isFinite(cpuCount) ? Math.floor(cpuCount) : 1;
  return Math.max(1, Math.min(CI_COVERAGE_SHARD_COUNT, finite));
}

/** The child owns the timer while the synchronous parent waits; reuse worker-containment's
 * detached spawn and negative-pgid SIGKILL so timeout kills the entire group. */
function boundedSuiteSupervisorProgram(workerContainmentUrl: string): string {
  return [
    'import { writeFileSync } from "node:fs";',
    `import { killProcessGroup, spawnDetachedGroup } from ${JSON.stringify(workerContainmentUrl)};`,
    "const [timeoutFile, timeoutMsText, label, file, ...args] = process.argv.slice(1);",
    "const timeoutMs = Number(timeoutMsText);",
    "let outputTail = \"\";",
    "let timedOut = false;",
    "const appendOutput = (chunk) => {",
    "  const text = String(chunk);",
    `  outputTail = (outputTail + text).slice(-${BOUNDED_SUITE_OUTPUT_TAIL_CHARS});`,
    "  return text;",
    "};",
    "try {",
    "  const contained = spawnDetachedGroup(",
    "    { command: file, args, cwd: process.cwd(), env: process.env },",
    "    (chunk) => process.stderr.write(appendOutput(chunk)),",
    "  );",
    "  contained.process.stdout.on(\"data\", (chunk) => process.stdout.write(appendOutput(chunk)));",
    "  const timer = setTimeout(() => {",
    "    timedOut = true;",
    "    writeFileSync(timeoutFile, JSON.stringify({ label, lastOutput: outputTail }), \"utf8\");",
    "    process.stderr.write(`SUITE TIMEOUT — ${label} exceeded ${timeoutMs}ms; killing its process group with SIGKILL.\\n`);",
    "    killProcessGroup(contained.pid);",
    "  }, timeoutMs);",
    "  contained.process.once(\"error\", (error) => {",
    "    clearTimeout(timer);",
    "    process.stderr.write(`SUITE SPAWN FAILURE — ${label}: ${error.message}\\n`);",
    "    process.exitCode = 70;",
    "  });",
    "  contained.process.once(\"close\", (code, signal) => {",
    "    clearTimeout(timer);",
    "    if (timedOut) { process.exitCode = 124; return; }",
    "    process.exitCode = typeof code === \"number\" ? code : 1;",
    "    if (signal) process.stderr.write(`SUITE SIGNAL — ${label}: ${signal}\\n`);",
    "  });",
    "} catch (error) {",
    "  process.stderr.write(`SUITE SPAWN FAILURE — ${label}: ${error instanceof Error ? error.message : String(error)}\\n`);",
    "  process.exitCode = 70;",
    "}",
  ].join("\n");
}

export interface BoundedSuiteRunOptions {
  /** Human-readable suite identity carried into the timeout verdict. */
  label: string;
  /** Explicit caller-owned wall-clock ceiling. */
  timeoutMs: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Matches {@link PreflightSpawn}'s streaming contract. */
  stream?: boolean;
}

export interface BoundedSuiteRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  signal?: string;
  /** Present only when the supervisor's clock, rather than the suite's exit code, ended the run. */
  timeout?: { label: string; lastOutput: string };
}

/** Bound a synchronous suite via the supervisor's process-group kill. A file records timeout:
 * exit 124 alone is not evidence, since a healthy command may return it. */
export function runBoundedSuite(file: string, args: string[], opts: BoundedSuiteRunOptions): BoundedSuiteRunResult {
  const timeoutDir = mkdtempSync(join(tmpdir(), "rmd-bounded-suite-"));
  const timeoutFile = join(timeoutDir, "timeout.json");
  const env = { ...process.env, ...opts.env };
  delete env[SELF_SYNC_GUARD_ENV_NAME];
  try {
    const res = spawnSync(
      process.execPath,
      [
        "--import",
        TSX_LOADER_PATH,
        "--input-type=module",
        "--eval",
        boundedSuiteSupervisorProgram(WORKER_CONTAINMENT_URL),
        timeoutFile,
        String(opts.timeoutMs),
        opts.label,
        file,
        ...args,
      ],
      {
        cwd: opts.cwd,
        env,
        encoding: "utf8",
        maxBuffer: BOUNDED_SUITE_SPAWN_MAX_BUFFER,
        ...(opts.stream ? { stdio: ["ignore", "inherit", "inherit"] as const } : {}),
      },
    );
    let timeout: BoundedSuiteRunResult["timeout"];
    if (existsSync(timeoutFile)) {
      try {
        const parsed = JSON.parse(readFileSync(timeoutFile, "utf8")) as { label?: unknown; lastOutput?: unknown };
        if (typeof parsed.label === "string" && typeof parsed.lastOutput === "string") {
          timeout = { label: parsed.label, lastOutput: parsed.lastOutput };
        }
      } catch {
        // A missing or malformed flag is not evidence of a timeout. The supervisor's nonzero
        // result still fails normally, without claiming a reason it could not record.
      }
    }
    return {
      status: res.status,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      error: res.error?.message,
      signal: res.signal ?? undefined,
      ...(timeout ? { timeout } : {}),
    };
  } finally {
    rmSync(timeoutDir, { recursive: true, force: true });
  }
}

/** `rmd preflight --ci-parity` adds CI's gate set without changing the default route
 * (W1-T294, MASTER-PLAN §5/§5C; docs/forensics/ci-parity.md).
 * Each PR-triggered job belongs to CI_PARITY_TABLE or PR_WORKFLOW_PARITY_TABLE; exclusions
 * carry `mirrored: false` and a reason. Mirrored steps shell CI's own argv and report independently.
 * Fetch origin/main once and pin its SHA immediately: shared-clone fetches can move the ref
 * mid-run, changing added lines even with a memoized fetch (#585, W1-T3017).
 * Unregistered jobs fail ci-parity:drift. Falsifiers: test/preflight-ci-parity.test.ts,
 * test/a-required-check-outside-ci-yml-has-a-local-route.test.ts. */

/** One `--ci-parity` step's outcome, keyed by an open `name`: one job can produce several steps. */
export interface CiParityStepResult {
  name: string;
  ok: boolean;
  detail: string;
  /** Diagnostic direct-command wall time, never native closure or runtime-profile assurance. */
  staticTiming?: StaticCheckTiming;
  censusCrossing?: CensusCrossing;
  /** W1-T2862: bounded stdout, kept only where a fast step opts in; a truncated payload is never complete. */
  successOutput?: { text: string; truncated: boolean };
  qualification?: {
    command: { file: string; args: string[] };
    output: string; complete: boolean; exitCode: number | null;
    provenance: "default-subprocess";
    profile?: string;
    sourceBefore?: { head: string; clean: boolean; error?: string };
    sourceAfter?: { head: string; clean: boolean; error?: string };
  };
}

/** BACKSTOP: the durable summary must not grow with an unbounded child stdout stream. */
export const MAX_RETAINED_SUCCESS_OUTPUT_CHARS = 65_536;
/** Persist verdicts in gitignored coverage/, never the ledger (no decision) or config.root
 * (requires claude). Lost-run evidence: docs/forensics/ci-parity.md. */
export function preflightSummaryPath(repoRoot: string): string {
  return join(repoRoot, "coverage", "preflight-summary.json");
}

/** One preflight run's machine-readable verdict — every field the terminal already showed. */
export interface PreflightSummary {
  ok: boolean;
  /** ISO timestamp, stamped by the caller so this stays pure. */
  finishedAt: string;
  durationMs: number;
  /** The head sha the run measured, or `"unknown"` when it could not be read. */
  headSha: string;
  /** The argv the operator actually passed, so a summary names the run that produced it. */
  args: string[];
  passed: number;
  failed: number;
  /** Every step, in order — the failing ones are the reason to keep this file at all. */
  steps: CiParityStepResult[];
  /** W1-T2810 — which tree this run measured and under what load, so summary and verdict line cannot drift. */
  runContext?: RunContext;
}

/** Pure summary builder; retain failures too (docs/forensics/ci-parity.md). */
export function buildPreflightSummary(input: {
  steps: CiParityStepResult[];
  finishedAt: string;
  durationMs: number;
  headSha: string;
  args: string[];
  runContext?: RunContext;
}): PreflightSummary {
  const failed = input.steps.filter((s) => !s.ok);
  return {
    ok: failed.length === 0,
    finishedAt: input.finishedAt,
    durationMs: input.durationMs,
    headSha: input.headSha,
    args: input.args,
    passed: input.steps.length - failed.length,
    failed: failed.length,
    steps: input.steps,
    ...(input.runContext ? { runContext: input.runContext } : {}),
  };
}

/** Read this worker's failing verdict; absent/unreadable/PASS summaries stay silent to avoid noise.
 * Fresh worktrees and runTask's implement-only removal prevent stale coverage/ summaries.
 * Every exit path writes the summary. Record: docs/forensics/ci-parity.md. */
export function preflightFailureNotice(
  repoRoot: string,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(preflightSummaryPath(repoRoot)));
  } catch {
    // Absence is the ordinary case — a worker need not run preflight — so it must never become an exception.
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const summary = parsed as Partial<PreflightSummary>;
  const steps = Array.isArray(summary.steps) ? summary.steps : [];
  const failedSteps = steps.filter((s): s is CiParityStepResult => !!s && typeof s === "object" && s.ok === false);
  // `ok === false` is honoured with no failing step recorded: never dropped for want of a name to print.
  if (summary.ok !== false && failedSteps.length === 0) return undefined;

  const names = failedSteps.map((s) => (typeof s.name === "string" && s.name ? s.name : "(unnamed step)"));
  const total = steps.length;
  const sha = typeof summary.headSha === "string" && summary.headSha ? summary.headSha : "unknown";
  const argv = Array.isArray(summary.args) && summary.args.length ? ` (rmd preflight ${summary.args.join(" ")})` : "";
  const named = names.length ? `: ${names.join(", ")}` : "";
  const counted = total ? `${names.length || summary.failed || "?"} of ${total} step(s) failed` : "the run reported FAIL";
  return `worker preflight FAILED at ${sha} — ${counted}${named}${argv}`;
}

/** A step leaf's outcome before it is named. `matched` is set only by {@link triggerLeaf}. */
interface CiParityLeafResult {
  ok: boolean;
  detail: string;
  matched?: boolean;
  successOutput?: CiParityStepResult["successOutput"];
  qualification?: CiParityStepResult["qualification"];
}

/** One ci.yml job's parity entry. A `mirrored: false` entry MUST carry a `reason` — that is what records it. */
export interface CiParityEntry {
  job: string;
  /** Omitted only for ci.yml entries. Standalone workflow job names are not globally unique. */
  workflow?: string;
  mirrored: boolean;
  reason?: string;
  run?: (repoRoot: string, spawn: PreflightSpawn, coverageFreeBytes?: (path: string) => number, coverageLockDiscriminator?: string, testSlot?: TestSlotOptions, coverageResources?: CoverageResourcePort) => CiParityStepResult[];
}

/** Parse ci.yml's top-level job keys. Pure text-in/array-out, so a falsifier hands it a synthetic document. */
export function parseCiJobNames(ciYamlText: string): string[] {
  const doc = parseYaml(ciYamlText) as { jobs?: Record<string, unknown> } | null;
  return Object.keys(doc?.jobs ?? {});
}

export interface PullRequestWorkflowJob {
  workflow: string;
  job: string;
}

/** Recognize pull_request in GitHub's scalar, sequence and mapping trigger forms. */
function runsOnPullRequest(trigger: unknown): boolean {
  if (trigger === "pull_request") return true;
  if (Array.isArray(trigger)) return trigger.includes("pull_request");
  return typeof trigger === "object" && trigger !== null && Object.hasOwn(trigger, "pull_request");
}

/** Parse standalone pull_request jobs; ci.yml retains its separate {@link parseCiJobNames} registry. */
export function parsePullRequestWorkflowJobs(workflowTexts: Readonly<Record<string, string>>): PullRequestWorkflowJob[] {
  return Object.entries(workflowTexts)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([workflow, text]) => {
      const doc = parseYaml(text) as { on?: unknown; jobs?: Record<string, unknown> } | null;
      const parsed = doc ?? {};
      if (runsOnPullRequest(parsed.on) === false) return [];
      return Object.keys(parsed.jobs ?? {})
        .sort()
        .map((job) => ({ workflow, job }));
    });
}

/** Read PR-triggered workflows outside ci.yml locally, without GitHub requests. */
function readPullRequestWorkflowJobs(repoRoot: string): PullRequestWorkflowJob[] {
  const workflowsRoot = join(repoRoot, ".github", "workflows");
  const texts: Record<string, string> = {};
  for (const workflow of readdirSync(workflowsRoot).filter((name) => /\.ya?ml$/.test(name) && name !== "ci.yml").sort()) {
    texts[workflow] = readFileSync(join(workflowsRoot, workflow), "utf8");
  }
  return parsePullRequestWorkflowJobs(texts);
}

function workflowJobKey(workflow: string, job: string): string {
  return `${workflow}:${job}`;
}

/** The ONE "toolchain unavailable" line, shared by every catch site so the phrasing cannot drift. */
function toolchainFailure(name: string, e: unknown): CiParityStepResult {
  return { name, ok: false, detail: `${name}: FAIL — toolchain unavailable: ${String((e as Error)?.message ?? e)}` };
}

/** Name the leaf's detail, preserve `matched`, and report throws as this step's toolchain failure
 * without aborting the other jobs or claiming a pass. */
function runStep(name: string, fn: () => CiParityLeafResult): CiParityStepResult & { matched?: boolean } {
  try {
    const r = fn();
    return {
      name,
      ok: r.ok,
      detail: `${name}: ${r.detail}`,
      matched: r.matched,
      ...(r.successOutput ? { successOutput: r.successOutput } : {}),
    };
  } catch (e) {
    return { ...toolchainFailure(name, e), matched: false };
  }
}

function excludedStep(job: string, reason: string): CiParityStepResult {
  const name = `${job}:excluded`;
  return { name, ok: true, detail: `${name}: EXCLUDED — ${reason}` };
}

/** REQUIRED after --import tsx on direct node --test spawns: without this reaper, fixtures leaked
 * 53,310 temp dirs to ENOSPC (W1-T131, docs/forensics/ci-parity.md). */
const TMP_HYGIENE_IMPORT = "./test/setup/tmp-hygiene.ts";

/** An ordinary leaf: run a command, PASS iff it exits 0, echo its output only on FAIL. */
export function shellOut(
  spawn: PreflightSpawn,
  label: string,
  file: string,
  args: string[],
  opts?: { cwd?: string; input?: string; stream?: boolean; env?: NodeJS.ProcessEnv; retainSuccessOutput?: boolean },
): CiParityLeafResult {
  const res = spawn(file, args, opts);
  // TRAP: status:null may mean a signal without an error; use spawnFailureDetail's three-state read.
  // ENOBUFS once looked like a real red test (docs/forensics/ci-parity.md).
  const spawnFailed = spawnFailureDetail(label, res);
  if (spawnFailed) return { ok: false, detail: spawnFailed };
  const ok = res.status === 0;
  if (ok) {
    const output = res.stdout.trim();
    return {
      ok,
      detail: `PASS — ${label}`,
      ...(opts?.retainSuccessOutput
        ? {
            successOutput: {
              text: output.slice(0, MAX_RETAINED_SUCCESS_OUTPUT_CHARS),
              truncated: output.length > MAX_RETAINED_SUCCESS_OUTPUT_CHARS,
            },
          }
        : {}),
    };
  }
  // Streamed output is already on the terminal; name that instead of an empty failure body.
  const captured = (res.stdout + res.stderr).trim();
  const body = opts?.stream ? "(output streamed above as it ran — not re-captured here)" : captured;
  return { ok, detail: `FAIL — ${label}\n${body}` };
}

/** W1-T8379: judge one node --test run (args starts --test) with scripts/pure-test-pool.mjs.
 * Even exit 0 with a nonzero # tests count can hide process.exit(0) mid-file: require every named
 * file's summary. Preserve shellOut's nonzero verdict; on exit 0 name any unreported file. */
export function judgedTestShellOut(
  spawn: PreflightSpawn,
  label: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): CiParityLeafResult {
  const judged = prepareJudgedTestRun(args, opts.cwd, "node --test");
  try {
    const r = shellOut(spawn, label, process.execPath, judged.args, { ...opts, env: { ...opts.env, ...judged.env } });
    if (!r.ok) return r;
    const verdict = judged.judge(0);
    return verdict.complete ? r : { ok: false, detail: `FAIL — ${label}\n${verdict.line}` };
  } finally {
    judged.cleanup();
  }
}

/** One judged `node --test` run, set up: spawn `args` with `env` merged in, then `judge(status)` once it exits. */
export interface JudgedTestRun {
  args: string[];
  env: Record<string, string>;
  judge(status: number): { complete: boolean; line: string };
  cleanup(): void;
}

/** W1-T8379: insert the pure-test-pool judge into args; require summaries for argv's files.
 * judge reads/removes the tally and names each UNREPORTED FILE when complete is false. */
export function prepareJudgedTestRun(args: readonly string[], cwd: string, role: string): JudgedTestRun {
  const judge = loadTestJudge();
  const files = judge.testFilesInArgv(args, cwd);
  const judged = judge.prepareJudgedRun();
  return {
    args: judge.judgedNodeTestArgs(boundNativeTestArgs(args, cwd), judged.args),
    env: judged.env,
    judge: (status) => {
      const { verdict, line } = judge.closeJudgedRun(judged, files, { status, root: cwd, role, prefix: "test-judge", log: () => {} });
      return { complete: verdict.complete, line };
    },
    cleanup: judged.cleanup,
  };
}

/** The full-suite leaf. Production takes the contained, hard-bounded route; injected spawns are
 * deterministic test seams and retain their existing synchronous command/argv contract. */
export function boundedSuiteLeaf(
  spawn: PreflightSpawn,
  label: string,
  file: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; stream?: boolean },
  timeoutMs = LOCAL_FULL_SUITE_TIMEOUT_MS,
): CiParityLeafResult {
  if (spawn !== defaultPreflightSpawn) return shellOut(spawn, label, file, args, opts);
  const res = runBoundedSuite(file, args, { label, timeoutMs, ...opts });
  const output = `${res.stdout}\n${res.stderr}`;
  const qualification: NonNullable<CiParityStepResult["qualification"]> = {
    command: { file, args: [...args] }, output: output.slice(0, MAX_RETAINED_SUCCESS_OUTPUT_CHARS),
    complete: !opts.stream && !res.timeout && !res.error && !res.signal && res.status !== null && output.length <= MAX_RETAINED_SUCCESS_OUTPUT_CHARS,
    exitCode: res.status, provenance: "default-subprocess",
  };
  if (res.timeout) {
    const lastOutput = res.timeout.lastOutput.trim();
    return {
      ok: false,
      qualification,
      detail:
        `FAIL — ${res.timeout.label} exceeded its ${timeoutMs}ms wall-clock ceiling; its process group was killed with SIGKILL. ` +
        `The suite's failure set is UNVERIFIED.${lastOutput ? ` Last output before termination:\n${lastOutput}` : " No suite output arrived before termination."}`,
    };
  }
  const spawnFailed = spawnFailureDetail(label, res);
  if (spawnFailed) return { ok: false, detail: spawnFailed, qualification };
  if (res.status === 0) return { ok: true, detail: `PASS — ${label}`, qualification };
  const captured = (res.stdout + res.stderr).trim();
  return { ok: false, detail: `FAIL — ${label}\n${opts.stream ? "(output streamed above as it ran — not re-captured here)" : captured}`, qualification };
}

/** A trigger leaf: both trigger scripts exit 0 in EITHER verdict and say matched/skip only in
 *  stdout text, so unlike {@link shellOut} this always folds stdout into the detail and sets
 *  `matched` from it. */
function triggerLeaf(spawn: PreflightSpawn, file: string, args: string[], opts?: { cwd?: string }): CiParityLeafResult {
  const res = spawn(file, args, opts);
  const ok = res.status === 0;
  const text = (res.stdout + res.stderr).trim();
  return { ok, detail: `${ok ? "PASS" : "FAIL"} — ${text}`, matched: /REQUIRED/.test(res.stdout) };
}

/** Run the trigger step, then `buildFollowUps()` only on REQUIRED. A thunk, so a skip builds zero steps. */
function runTriggerScopedJob(
  triggerName: string,
  spawn: PreflightSpawn,
  triggerFile: string,
  triggerArgs: string[],
  opts: { cwd?: string } | undefined,
  buildFollowUps: () => CiParityStepResult[],
): CiParityStepResult[] {
  const trigger = runStep(triggerName, () => triggerLeaf(spawn, triggerFile, triggerArgs, opts));
  if (!trigger.matched) return [trigger];
  return [trigger, ...buildFollowUps()];
}

/** Refresh origin/main once per (spawn, repoRoot), then pin its SHA for every diff consumer;
 * fetching alone cannot stabilize the added-line set. */
const originMainRefreshCache = new WeakMap<PreflightSpawn, Map<string, CiParityLeafResult>>();
function refreshOriginMain(repoRoot: string, spawn: PreflightSpawn): CiParityLeafResult {
  let byRoot = originMainRefreshCache.get(spawn);
  if (!byRoot) {
    byRoot = new Map();
    originMainRefreshCache.set(spawn, byRoot);
  }
  const cached = byRoot.get(repoRoot);
  if (cached) return cached;
  const result = shellOut(spawn, "git fetch origin main (merge-base refresh)", "git", ["fetch", "origin", "main"], { cwd: repoRoot });
  byRoot.set(repoRoot, result);
  // Pin immediately after fetch: sibling worktrees can move the shared ref before a diff site.
  if (result.ok) pinnedBase(repoRoot, spawn);
  return result;
}

/** W1-T3017: cache SHA per (spawn, repoRoot), never the moving shared ref; memoizing fetch is
 * insufficient (test/moving-base-changed-files.test.ts). Refuse resolution/refresh failures:
 * falling back to origin/main restores the coverage added-line race. */
export type BasePin = { sha: string } | { failure: string };

const basePinCache = new WeakMap<PreflightSpawn, Map<string, BasePin>>();

/** Resolve (and cache) this run's base. A cached FAILURE is returned as-is: within one run the
 *  base must not change its mind, and a retry that succeeded would split the run across two bases. */
export function pinnedBase(repoRoot: string, spawn: PreflightSpawn): BasePin {
  let byRoot = basePinCache.get(spawn);
  if (!byRoot) {
    byRoot = new Map();
    basePinCache.set(spawn, byRoot);
  }
  const cached = byRoot.get(repoRoot);
  if (cached) return cached;
  let pin: BasePin;
  try {
    const res = spawn("git", ["rev-parse", "origin/main"], { cwd: repoRoot });
    const sha = (res.stdout ?? "").trim();
    pin =
      res.status === 0 && /^[0-9a-f]{40}$/.test(sha)
        ? { sha }
        : {
            failure: `could not resolve origin/main to a commit (git rev-parse exited ${res.status}, output ${JSON.stringify(sha)})`,
          };
  } catch (e) {
    // RECORDS, NEVER ERASES — a throw and an unresolvable ref are different facts.
    pin = { failure: `could not resolve origin/main to a commit: ${String((e as Error)?.message ?? e)}` };
  }
  byRoot.set(repoRoot, pin);
  return pin;
}

/** The pin IF ONE WAS TAKEN, resolving nothing. A run with no diff-consuming step has no base, and
 *  reporting one it never used would be the guess the stamp exists to remove. */
export function peekPinnedBase(repoRoot: string, spawn: PreflightSpawn): BasePin | undefined {
  return basePinCache.get(spawn)?.get(repoRoot);
}

/** Test seam only: the cache is process-lifetime by design, so a suite driving several bases
 *  through one spawn needs a way to start clean. Never called from production paths. */
export function clearPinnedBaseForTest(spawn: PreflightSpawn, repoRoot?: string): void {
  const byRoot = basePinCache.get(spawn);
  if (!byRoot) return;
  if (repoRoot === undefined) byRoot.clear();
  else byRoot.delete(repoRoot);
}

/** The pinned sha, or a THROW that {@link runStep} turns into a named failing step. */
function requirePinnedBase(repoRoot: string, spawn: PreflightSpawn): string {
  const pin = pinnedBase(repoRoot, spawn);
  if ("failure" in pin) throw new Error(`REFUSED — ${pin.failure}; refusing to diff against the moving ref instead`);
  return pin.sha;
}

/** The three-dot diff CI's own diff-scoped jobs compute, against this run's PINNED base sha. */
function mergeBaseDiffText(repoRoot: string, spawn: PreflightSpawn): string {
  const res = spawn("git", ["diff", `${requirePinnedBase(repoRoot, spawn)}...HEAD`], { cwd: repoRoot });
  return res.stdout;
}

/** W1-T3013: both coverage modes share this empty-diff refusal so their wording cannot drift. */
export const EMPTY_DIFF_COVERAGE_REFUSAL = "origin/main...HEAD (freshly refreshed) is an empty diff; there is no diff to assert coverage over";

/** W1-T3013: refuse failed or empty git diffs; unchecked mergeBaseDiffText could vacuously pass.
 * Never retry, synthesize a diff or fall back to a ref. test/preflight-ci-parity.test.ts pins
 * PASS|FAIL|EXCLUDED here; coverage's separate pipeline uses REFUSED with the shared sentence. */
function mergeBaseDiffForCoverage(
  repoRoot: string,
  spawn: PreflightSpawn,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly detail: string } {
  const res = spawn("git", ["diff", `${requirePinnedBase(repoRoot, spawn)}...HEAD`], { cwd: repoRoot });
  if (res.status !== 0) {
    const stderr = (res.stderr ?? "").trim();
    return {
      ok: false,
      detail:
        `FAIL — could not compute the origin/main...HEAD diff: \`git diff\` exited ${res.status ?? "null"}` +
        `${stderr ? `: ${stderr.slice(0, 200)}` : ""} — the DIFF could not be measured, so this step is not a coverage result`,
    };
  }
  if ((res.stdout ?? "").trim() === "") return { ok: false, detail: `FAIL — ${EMPTY_DIFF_COVERAGE_REFUSAL}` };
  return { ok: true, text: res.stdout };
}

/** The changed-files list both trigger scripts consume, written once and memoized per (spawn, repoRoot). */
const changedFilesPathCache = new WeakMap<PreflightSpawn, Map<string, string>>();
function changedFilesListPath(repoRoot: string, spawn: PreflightSpawn): string {
  let byRoot = changedFilesPathCache.get(spawn);
  if (!byRoot) {
    byRoot = new Map();
    changedFilesPathCache.set(spawn, byRoot);
  }
  const cached = byRoot.get(repoRoot);
  if (cached) return cached;
  const res = spawn("git", ["diff", "--name-only", `${requirePinnedBase(repoRoot, spawn)}...HEAD`], { cwd: repoRoot });
  const dir = mkdtempSync(join(tmpdir(), "rmd-ci-parity-"));
  const path = join(dir, "changed-files.txt");
  writeFileSync(path, res.stdout, "utf8");
  byRoot.set(repoRoot, path);
  return path;
}

/** Coverage scratch for both coverage-ratchet and runPreflightCoverage's eight source-mapped
 * shards (test/** excluded), merged into one lcov; share argv to prevent drift.
 * Evidence: docs/forensics/ci-parity.md. */
export function coverageScratchDir(repoRoot: string, sameVolume: (a: string, b: string) => boolean = sameDevice): string {
  const name = `rmd-c-${createHash("sha256").update(realpathSync(repoRoot)).digest("hex").slice(0, 12)}`;
  // A nested gate inherits TMPDIR from its caller. Find the same volume root even then.
  let base = resolve(tmpdir());
  try { base = realpathSync(base); } catch { /* The caller's unresolved TMPDIR is refused below. */ }
  for (let path = base; path !== dirname(path); path = dirname(path)) {
    if (basename(path) === name) return join(dirname(path), name);
  }
  // Shard fixtures bind unix sockets under TMPDIR: shorten long paths only via a SAME-volume alias
  // so the reserve stays valid. Unresolvable/other-volume aliases leave the length guard to refuse.
  return shortPathWhenTooLong(join(base, name), (root) => join(root, name),
    (path) => path.length <= MAX_COVERAGE_SCRATCH_PATH, (root) => sameVolume(root, base));
}

/** Where a coverage run may put its scratch besides the TMPDIR volume (W1-T5709). */
export interface CoverageScratchPolicy {
  /** The scratch root to prefer; `null` disables the preference, absent resolves it from the host. */
  root?: string | null;
  /** Whether two directories sit on one device; defaults to comparing `st_dev`. */
  sameVolume?: (a: string, b: string) => boolean;
}

/** Explicit resource lifetime for an injected caller; omitted ports retain the real leaf's admission. */
export interface CoverageResourceLease {
  readonly scratchDir: string;
  readonly lcovPath: string;
  readonly slot: TestSlotLease;
  readonly note: string;
  release(): void;
}

export type CoverageResourceAcquisition = { ok: true; lease: CoverageResourceLease } | { ok: false; detail: string };
export type CoverageResourcePort = (repoRoot: string) => CoverageResourceAcquisition;

function sameDevice(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    // A path that cannot be stat'ed cannot be shown to share a volume; the caller then weighs both.
    return false;
  }
}

/** The scratch root a host run prefers: `RMD_SCRATCH_ROOT`, else /mnt/scratch when it is a mount.
 *  A test process resolves nothing, so no expectation depends on the host it runs on. */
function resolveCoverageScratchRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.NODE_TEST_CONTEXT) return undefined;
  const configured = env[SCRATCH_ROOT_ENV_NAME];
  if (configured) return configured;
  return existsSync(HOST_SCRATCH_ROOT) && !sameDevice(HOST_SCRATCH_ROOT, dirname(HOST_SCRATCH_ROOT)) ? HOST_SCRATCH_ROOT : undefined;
}

type CoverageScratchChoice = { ok: true; dir: string; note: string } | { ok: false; detail: string };

/** Prefers the scratch root over a TMPDIR on another device when the scratch root has the reserve;
 *  refuses only when neither volume has it, naming both free figures. */
function chooseCoverageScratch(
  repoRoot: string,
  freeBytes: (path: string) => number,
  policy: CoverageScratchPolicy,
): CoverageScratchChoice {
  const tmpDir = coverageScratchDir(repoRoot, policy.sameVolume ?? sameDevice);
  const tmpBase = dirname(tmpDir);
  let root = policy.root === undefined ? resolveCoverageScratchRoot() : policy.root ?? undefined;
  if (root !== undefined) {
    try {
      root = realpathSync(root);
    } catch {
      // Deliberate: a scratch root that does not resolve is not a candidate; TMPDIR's own check decides.
      root = undefined;
    }
  }
  const tmpNote = `scratch=${tmpBase} (TMPDIR volume)`;
  if (root === undefined || (policy.sameVolume ?? sameDevice)(root, tmpBase)) return { ok: true, dir: tmpDir, note: tmpNote };
  const scratchFree = freeBytes(root);
  if (scratchFree >= COVERAGE_FREE_RESERVE_BYTES) {
    return { ok: true, dir: join(root, basename(tmpDir)), note: `scratch=${root} (scratch root, preferred over TMPDIR volume ${tmpBase})` };
  }
  const tmpFree = freeBytes(tmpBase);
  if (tmpFree >= COVERAGE_FREE_RESERVE_BYTES) return { ok: true, dir: tmpDir, note: tmpNote };
  return {
    ok: false,
    detail: `FAIL — coverage-ratchet: neither volume has the ${COVERAGE_FREE_RESERVE_BYTES} byte reserve before starting coverage shards: ` +
      `scratch root ${root} has ${scratchFree} free bytes, TMPDIR volume ${tmpBase} has ${tmpFree} free bytes. Free space on one of them.`,
  };
}

export function coverageGateLockDir(repoRoot: string, discriminator?: string): string {
  const hash = createHash("sha256").update(realpathSync(repoRoot));
  if (discriminator) hash.update(`\0${discriminator}`);
  const name = hash.digest("hex").slice(0, 12);
  // The slot must remain the same even when two invocations choose different TMPDIR volumes.
  return join("/tmp", `rmd-c-${name}.lock`);
}

function pathIsWithin(parent: string, candidate: string): boolean {
  const isWithin = (root: string, path: string) => path === root || path.startsWith(`${root}${sep}`);
  if (isWithin(resolve(parent), resolve(candidate))) return true;
  try {
    const canonicalCandidate = existsSync(candidate)
      ? realpathSync(candidate)
      : join(realpathSync(dirname(candidate)), basename(candidate));
    return isWithin(realpathSync(parent), canonicalCandidate);
  } catch {
    // An unreadable/unresolvable TMPDIR must not authorize clearing the stable scratch.
    return true;
  }
}

function coverageShardRawDir(shardRoot: string, shard: number): string {
  return join(shardRoot, `shard-${shard}`, "raw");
}

function coverageShardLcovPath(shardRoot: string, shard: number): string {
  return join(shardRoot, `shard-${shard}`, "lcov.info");
}

function coverageShardSelectionArgs(repoRoot: string, shard: number, base: string): string[] {
  return [
    join(repoRoot, "scripts", "test-tier-manifest.mjs"),
    "--select-all",
    "--shard",
    `${shard}/${CI_COVERAGE_SHARD_COUNT}`,
    "--base",
    base,
  ];
}

function coverageShardArgs(repoRoot: string, shardRoot: string, shard: number, testFiles: readonly string[], concurrency: number, judge: TestJudge, judgedArgs: readonly string[]): string[] {
  return testRunArgv(judge.judgedNodeTestArgs(boundNativeTestArgs([
    "--enable-source-maps",
    "--experimental-test-coverage",
    "--test-coverage-exclude=test/**",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=tap",
    "--test-reporter-destination=stderr",
    "--test-reporter=lcov",
    `--test-reporter-destination=${coverageShardLcovPath(shardRoot, shard)}`,
    "--test",
    "--import",
    "tsx",
    "--import",
    TMP_HYGIENE_IMPORT,
    ...testFiles,
  ], repoRoot), judgedArgs), concurrency);
}

/** The `containment-probe:test` leaf: test/containment.test.ts, judged (W1-T8379) — exit 0 alone never passes it. */
export function containmentProbeTestLeaf(repoRoot: string, spawn: PreflightSpawn = defaultPreflightSpawn): CiParityLeafResult {
  return judgedTestShellOut(
    spawn,
    "node --test --import tsx --import ./test/setup/tmp-hygiene.ts test/containment.test.ts",
    ["--test", "--test-reporter=tap", "--import", "tsx", "--import", TMP_HYGIENE_IMPORT, join(repoRoot, "test", "containment.test.ts")],
    { cwd: repoRoot },
  );
}

// The slice of scripts/pure-test-pool.mjs (the test judge) a coverage shard and a judged leaf use.
interface JudgedRun { args: string[]; env: Record<string, string>; cleanup: () => void }
interface TestJudge {
  prepareJudgedRun(opts?: { makeDir?: () => string }): JudgedRun;
  judgedNodeTestArgs(args: readonly string[], judgedArgs: readonly string[]): string[];
  testFilesInArgv(args: readonly string[], cwd: string): string[];
  closeJudgedRun(judged: JudgedRun, files: readonly string[], opts: { status: number; root: string; role: string; prefix: string; log: (line: string) => void }):
    { verdict: { complete: boolean }; line: string };
}

// Loaded when a coverage leaf runs, never at import: a sandbox that copies only src/ (the mutation
// detectors in test/ledger-rotation.test.ts) still imports this module. A plain .mjs, so no types.
function boundNativeTestArgs(args: readonly string[], root: string): string[] {
  const tiers = require("../../scripts/test-tier-manifest.mjs") as { boundedNodeTestArgs(args: readonly string[], root: string): string[] };
  return tiers.boundedNodeTestArgs(args, root);
}

function loadTestJudge(): TestJudge {
  return require("../../scripts/pure-test-pool.mjs") as TestJudge;
}

function coverageRawDirHasArtifact(rawDir: string): boolean {
  try {
    return readdirSync(rawDir).some((name) => name.startsWith("coverage-") && name.endsWith(".json"));
  } catch {
    // Deliberate: unreadable and empty both mean this shard lacks a usable artifact; the caller names the shard.
    return false;
  }
}

function coverageOutputHasTestSummary(output: string): boolean {
  return /^# tests\s+\d+/m.test(output);
}

function coverageMergeArgs(repoRoot: string, lcovPath: string, shardRoot: string): string[] {
  return [
    "--expose-internals",
    join(repoRoot, "scripts", "coverage-merge-ratchet.mjs"),
    "--output",
    lcovPath,
    ...Array.from({ length: CI_COVERAGE_SHARD_COUNT }, (_, i) => join(shardRoot, `shard-${i + 1}`, "compact")),
  ];
}

function testWithCoverageShards(
  repoRoot: string,
  spawn: PreflightSpawn,
  lcovPath: string,
  scratchDir: string,
  shardRoot: string,
  slot: TestSlotLease,
  testSlot: TestSlotOptions,
  scratchNote: string,
): CiParityLeafResult {
  let retainedCompactBytes = 0;
  let peakBytes = 0;
  let rawBytes = 0;
  try {
    rmSync(shardRoot, { recursive: true, force: true });
    mkdirSync(shardRoot, { recursive: true });
  } catch {
    // Deliberate: setup failure is re-read below as the concrete missing-shard artifact refusal.
  }
  let base: string;
  try {
    base = requirePinnedBase(repoRoot, spawn);
  } catch (error) {
    return { ok: false, detail: `FAIL — coverage-ratchet: could not pin the duration-selector base: ${String(error)}` };
  }
  for (let shard = 1; shard <= CI_COVERAGE_SHARD_COUNT; shard += 1) {
    const rawDir = coverageShardRawDir(shardRoot, shard);
    mkdirSync(rawDir, { recursive: true });
    const label = `coverage-ratchet:test-with-coverage shard ${shard}/${CI_COVERAGE_SHARD_COUNT}`;
    const selection = shellOut(
      spawn,
      `${label} duration-balanced test selection`,
      process.execPath,
      coverageShardSelectionArgs(repoRoot, shard, base),
      { cwd: repoRoot, retainSuccessOutput: true },
    );
    if (!selection.ok) return selection;
    const testFiles = selection.successOutput?.text.split("\n").filter(Boolean) ?? [];
    if (testFiles.length === 0) {
      return { ok: false, detail: `FAIL — ${label} duration-balanced test selection returned no files` };
    }
    // Low priority, bounded concurrency, and a heartbeat on the host-wide slot at every shard (W1 test-slot).
    slot.refresh();
    // Judged (scripts/pure-test-pool.mjs): node reports a file whose own child exits 0 part-way as
    // `ok`, so a shard passes only when every file it was given reached its own summary.
    // Its files live in this run's own scratch, not os.tmpdir(): the shard's TMPDIR is scratchDir too.
    const judge = loadTestJudge();
    const judged = judge.prepareJudgedRun({ makeDir: () => mkdtempSync(join(scratchDir, "rmd-pool-run-")) });
    const child = lowPriorityCommand(process.execPath, coverageShardArgs(repoRoot, shardRoot, shard, testFiles, slot.concurrency, judge, judged.args), testSlot.binaryExists);
    const res = spawn(child.file, child.args, {
      cwd: repoRoot,
      env: { TMPDIR: scratchDir, NODE_V8_COVERAGE: rawDir, ...judged.env },
    });
    const verdict = judge.closeJudgedRun(judged, testFiles, {
      status: res.status ?? 1, root: repoRoot, role: `coverage shard ${shard}/${CI_COVERAGE_SHARD_COUNT}`, prefix: "coverage-ratchet", log: () => {},
    });
    const spawnFailed = spawnFailureDetail(label, res);
    if (spawnFailed) return { ok: false, detail: spawnFailed };
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    if (res.status !== 0) return { ok: false, detail: `FAIL — ${label}\n${output.trim()}\n${verdict.line}` };
    if (!verdict.verdict.complete) return { ok: false, detail: `FAIL — ${label}\n${verdict.line}` };
    if (!coverageOutputHasTestSummary(output)) {
      return { ok: false, detail: `FAIL — coverage-ratchet: shard ${shard}/${CI_COVERAGE_SHARD_COUNT} produced no # tests summary; refusing to fold an unverified shard into the coverage total.` };
    }
    if (!coverageRawDirHasArtifact(rawDir)) {
      return { ok: false, detail: `FAIL — coverage-ratchet: expected raw V8 coverage for shard ${shard}; refusing a partial merge.` };
    }
    const compactDir = join(shardRoot, `shard-${shard}`, "compact");
    const compact = shellOut(spawn, `${label} compact raw V8 coverage`, process.execPath,
      ["--expose-internals", join(repoRoot, "scripts", "coverage-merge-ratchet.mjs"), "--compact-output", compactDir, rawDir],
      { cwd: repoRoot, env: { TMPDIR: scratchDir }, retainSuccessOutput: true });
    if (!compact.ok) return compact;
    const metrics = compact.successOutput?.text.match(/rawBytes=(\d+) compactBytes=(\d+) peakBytes=(\d+)/);
    if (!metrics) return { ok: false, detail: `FAIL — coverage-ratchet: shard ${shard} compaction reported no byte measurements` };
    rawBytes += Number(metrics[1]);
    peakBytes = Math.max(peakBytes, retainedCompactBytes + Number(metrics[3]));
    retainedCompactBytes += Number(metrics[2]);
    if (!coverageRawDirHasArtifact(compactDir)) {
      return { ok: false, detail: `FAIL — coverage-ratchet: expected compact V8 coverage for shard ${shard}; refusing a partial merge.` };
    }
    rmSync(rawDir, { recursive: true, force: true });
  }
  for (let shard = 1; shard <= CI_COVERAGE_SHARD_COUNT; shard += 1) {
    if (!coverageRawDirHasArtifact(join(shardRoot, `shard-${shard}`, "compact"))) {
      return { ok: false, detail: `FAIL — coverage-ratchet: expected compact V8 coverage for shard ${shard}; refusing a partial merge.` };
    }
  }
  const merge = shellOut(
    spawn,
    "coverage-merge-ratchet.mjs --output coverage/lcov.info (4 coverage shards)",
    process.execPath,
    coverageMergeArgs(repoRoot, lcovPath, shardRoot),
    { cwd: repoRoot, env: { TMPDIR: scratchDir }, retainSuccessOutput: true },
  );
  if (!merge.ok) return merge;
  const mergeMetrics = merge.successOutput?.text.match(/inputBytes=(\d+) stagingBytes=(\d+) peakBytes=(\d+)/);
  if (!mergeMetrics) return { ok: false, detail: "FAIL — coverage-ratchet: merger reported no byte measurements" };
  peakBytes = Math.max(peakBytes, Number(mergeMetrics[3]));
  return {
    ok: true,
    detail: `PASS — coverage-ratchet:test-with-coverage (${CI_COVERAGE_SHARD_COUNT} shard(s)); ${scratchNote}; ${slot.note}; ` +
      `merged coverage/lcov.info; rawBytes=${rawBytes} compactBytes=${retainedCompactBytes} ` +
      `mergeInputBytes=${mergeMetrics[1]} stagingBytes=${mergeMetrics[2]} peakBytes=${peakBytes}`,
  };
}

interface CoverageLockHolder {
  pid: number;
  host: string;
  startedAt: string;
  scratch: string;
}

function parseCoverageLockHolder(raw: string): CoverageLockHolder {
  const holder = JSON.parse(raw);
  if (!Number.isSafeInteger(holder?.pid) || holder.pid <= 0 ||
      typeof holder.host !== "string" || holder.host.length === 0 ||
      typeof holder.startedAt !== "string" || !Number.isFinite(Date.parse(holder.startedAt)) ||
      typeof holder.scratch !== "string") {
    throw new Error("unattributed coverage lock: invalid holder record");
  }
  return holder;
}

function acquireCoverageLock(lockDir: string): { reason: string } | undefined {
  try {
    mkdirSync(lockDir);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return { reason: `cannot acquire ${lockDir}: ${String(error)}` };
  }
  try {
    let scratch: string | undefined;
    const result = reclaimStaleLock(join(lockDir, "holder.json"), {
      parseHolder: parseCoverageLockHolder,
      isStale: (holder) => {
        scratch = holder.scratch;
        return isHolderStale(holder, { isPidAlive: defaultIsPidAlive });
      },
    });
    if (result.outcome === "live") return { reason: `another local gate owns ${lockDir} (pid ${result.holder.pid} on ${result.holder.host})` };
    if (result.outcome !== "reclaimed") return { reason: `another local gate owns ${lockDir}; unattributed or changed lock (${result.outcome})` };
    if (scratch !== undefined && isAbsolute(scratch) && /^rmd-c-[0-9a-f]{12}$/.test(basename(scratch))) {
      rmSync(scratch, { recursive: true, force: true });
    }
    // An empty-only removal cannot erase a replacement holder's record (W1-T5655).
    rmdirSync(lockDir);
    mkdirSync(lockDir);
    return undefined;
  } catch (error) {
    return { reason: `another local gate owns ${lockDir}; unattributed or unreclaimable lock (${String(error)})` };
  }
}

export function testWithCoverageLeaf(
  repoRoot: string, spawn: PreflightSpawn, lcovPath: string,
  freeBytes: (path: string) => number = (path) => {
    const stats = statfsSync(path, { bigint: true });
    return Number(stats.bavail * stats.bsize);
  },
  lockDiscriminator?: string,
  testSlot: TestSlotOptions = {},
  scratchPolicy: CoverageScratchPolicy = {},
): CiParityLeafResult {
  const chosen = chooseCoverageScratch(repoRoot, freeBytes, scratchPolicy);
  if (!chosen.ok) return { ok: false, detail: chosen.detail };
  const stableScratch = chosen.dir;
  const activeTmp = process.env.TMPDIR;
  if (pathIsWithin(repoRoot, stableScratch) || stableScratch.length > MAX_COVERAGE_SCRATCH_PATH) {
    return { ok: false, detail: `FAIL — coverage-ratchet: scratch path ${stableScratch} must be outside the checkout and at most ${MAX_COVERAGE_SCRATCH_PATH} characters; set TMPDIR to a short isolated scratch volume.` };
  }
  const available = freeBytes(dirname(stableScratch));
  if (available < COVERAGE_FREE_RESERVE_BYTES) {
    return { ok: false, detail: `FAIL — coverage-ratchet: scratch volume has ${available} free bytes; need ${COVERAGE_FREE_RESERVE_BYTES} before starting coverage shards. Set TMPDIR to an isolated scratch volume with sufficient space.` };
  }
  const lockDir = coverageGateLockDir(repoRoot, lockDiscriminator);
  const lockFailure = acquireCoverageLock(lockDir);
  if (lockFailure !== undefined) return { ok: false, detail: `FAIL — coverage-ratchet: ${lockFailure.reason}` };
  const nested = activeTmp !== undefined && existsSync(stableScratch) && pathIsWithin(stableScratch, activeTmp);

  let scratchDir: string;
  let ownedNestedScratch: string | undefined;
  let slot: TestSlotLease | undefined;
  try {
    const holder: CoverageLockHolder = {
      pid: process.pid, host: hostname(), startedAt: systemClock.iso(),
      scratch: nested ? join(stableScratch, "n-pending") : stableScratch,
    };
    writeFileSync(join(lockDir, "holder.json"), JSON.stringify(holder), { flag: "wx" });
    mkdirSync(join(repoRoot, "coverage"), { recursive: true });
    if (nested) {
      // Resolve aliases before making the child; never clear an outer gate's scratch.
      mkdirSync(activeTmp, { recursive: true });
      scratchDir = mkdtempSync(join(realpathSync(stableScratch), "n-"));
      ownedNestedScratch = scratchDir;
    } else {
      rmSync(stableScratch, { recursive: true, force: true });
      mkdirSync(stableScratch, { recursive: true });
      scratchDir = realpathSync(stableScratch);
    }
    writeFileSync(join(lockDir, "holder.json"), JSON.stringify({ ...holder, scratch: scratchDir }));
    // The per-checkout lock above guards THIS scratch; the host-wide slot bounds every checkout's runs.
    slot = acquireTestSlot("coverage-ratchet:test-with-coverage", { perFileBytes: TEST_FILE_PEAK_BYTES, ...testSlot });
    if (!testSlotExecutionAllowed(slot)) return { ok: false, detail: `coverage: NOT_RUN (${slot.note})` };
    const shards = testWithCoverageShards(repoRoot, spawn, lcovPath, scratchDir, join(scratchDir, "raw-shards"), slot, testSlot, chosen.note);
    // A pass already names the root; a refusal names it too, so the operator sees which volume was weighed.
    return shards.ok ? shards : { ...shards, detail: `${shards.detail}\n(${chosen.note})` };
  } finally {
    slot?.release();
    if (ownedNestedScratch !== undefined) {
      rmSync(ownedNestedScratch, { recursive: true, force: true });
    } else if (!nested) {
      rmSync(stableScratch, { recursive: true, force: true });
    }
    rmSync(lockDir, { recursive: true, force: true });
  }
}

const CI_TEST_SHARD_COUNT = 4;
const CI_DIFF_CLASSES = new Set(["PLAN_ONLY", "DOCS_ONLY", "SOURCE"]);

type CiTestPlan =
  | { kind: "tier-shards"; base: string; diffClass: string }
  | { kind: "source-skip"; reason: string }
  | { kind: "full-suite-fallback"; reason: string };

function ciChangedFilesListPath(
  repoRoot: string,
  spawn: PreflightSpawn,
): { ok: true; path: string; base: string } | { ok: false; reason: string } {
  let base: string;
  try {
    base = requirePinnedBase(repoRoot, spawn);
  } catch (e) {
    return { ok: false, reason: String((e as Error)?.message ?? e) };
  }
  const res = spawn("git", ["diff", "--name-only", `${base}...HEAD`], { cwd: repoRoot });
  if (res.status !== 0) {
    const stderr = (res.stderr ?? "").trim();
    return {
      ok: false,
      reason:
        `could not compute changed files for diff classification: git diff exited ${res.status ?? "null"}` +
        `${stderr ? `: ${stderr.slice(0, 200)}` : ""}`,
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "rmd-ci-parity-ci-"));
  const path = join(dir, "changed-files.txt");
  writeFileSync(path, res.stdout, "utf8");
  return { ok: true, path, base };
}

function ciTestPlan(repoRoot: string, spawn: PreflightSpawn): CiTestPlan {
  const changed = ciChangedFilesListPath(repoRoot, spawn);
  if (!changed.ok) return { kind: "full-suite-fallback", reason: changed.reason };
  let res: ReturnType<PreflightSpawn>;
  try {
    res = spawn(process.execPath, ["--import", "tsx", join(repoRoot, "scripts", "diff-class.mjs"), "--changed-files", changed.path], {
      cwd: repoRoot,
    });
  } catch (e) {
    return { kind: "full-suite-fallback", reason: `diff class unavailable: ${String((e as Error)?.message ?? e)}` };
  }
  const spawnFailed = spawnFailureDetail("ci:test diff-class", res);
  if (spawnFailed) return { kind: "full-suite-fallback", reason: `diff class unavailable: ${spawnFailed}` };
  const diffClass = (res.stdout ?? "").trim();
  if (res.status !== 0) {
    const stderr = (res.stderr ?? "").trim();
    return {
      kind: "full-suite-fallback",
      reason: `diff class unavailable: diff-class.mjs exited ${res.status}${stderr ? `: ${stderr.slice(0, 200)}` : ""}`,
    };
  }
  if (!CI_DIFF_CLASSES.has(diffClass)) {
    return { kind: "full-suite-fallback", reason: `diff class unavailable: unrecognised class ${JSON.stringify(diffClass)}` };
  }
  if (diffClass === "SOURCE") {
    return {
      kind: "source-skip",
      reason:
        "W1-T3207: coverage-ratchet owns the single instrumented full-suite run; ci skips the quieter second harness on SOURCE diffs",
    };
  }
  return { kind: "tier-shards", base: changed.base, diffClass };
}

function ciTestSteps(repoRoot: string, spawn: PreflightSpawn): CiParityStepResult[] {
  const plan = ciTestPlan(repoRoot, spawn);
  if (plan.kind === "source-skip") {
    return [runStep("ci:test", () => ({ ok: true, detail: `PASS — SKIPPED — ${plan.reason}` }))];
  }
  if (plan.kind === "full-suite-fallback") {
    return [
      runStep("ci:test", () =>
        boundedSuiteLeaf(
          spawn,
          `ci:test FULL suite fallback (diff class could not be determined — ${plan.reason}; shard 1 owns the FULL suite fallback)`,
          "npm",
          ["run", "test:ci"],
          { cwd: repoRoot, stream: true },
        ),
      ),
    ];
  }
  const shardSteps = Array.from({ length: CI_TEST_SHARD_COUNT }, (_, idx) => {
    const shard = `${idx + 1}/${CI_TEST_SHARD_COUNT}`;
    return runStep(`ci:test:shard-${idx + 1}`, () =>
      boundedSuiteLeaf(
        spawn,
        `ci:test ${plan.diffClass} fast-tier shard ${shard}`,
        process.execPath,
        [
          join(repoRoot, "scripts", "test-with-retry.mjs"),
          process.execPath,
          join(repoRoot, "scripts", "test-tier-manifest.mjs"),
          "--run",
          "fast",
          "--shard",
          shard,
          "--base",
          plan.base,
        ],
        { cwd: repoRoot, stream: true },
      ),
    );
  });
  return [
    runStep("ci:test", () => {
      const ok = shardSteps.every((s) => s.ok);
      return {
        ok,
        detail: `${ok ? "PASS" : "FAIL"} — ${plan.diffClass} fast tier split across ${CI_TEST_SHARD_COUNT} shard(s)`,
      };
    }),
    ...shardSteps,
  ];
}

/** The shared shape for a job whose CI step is exactly an npm script — no re-derived argv to drift. */
function npmScriptEntry(job: string, script: string): CiParityEntry {
  return {
    job,
    mirrored: true,
    run: (repoRoot, spawn) => [runStep(job, () => shellOut(spawn, `npm run --silent ${script}`, "npm", ["run", "--silent", script], { cwd: repoRoot }))],
  };
}

// ── host-caused suite reds (W1-T2234) ──────────────────────────────────────────────────────
//
// INVARIANT — SEPARATION, NEVER SUPPRESSION. `ci:test`'s command, argv and `stream: true` are
// untouched. `ci:host-caused-suite-reds` runs beside it, always reports `ok: true`, and names
// which registered clusters THIS host is expected to produce so a reader can subtract them.
// Anything `ci:test` failed on that is not named here is new or diff-caused, and just as loud.
//
// INVARIANT — HOST FACTS, NEVER `ci:test`'s TEXT, which `stream: true` makes structurally
// unavailable here; that is also why this is not a second `lib/host-parity.ts`.
//
// TRAP: 26 of the suite's reds on a darwin host trace to six machine causes, and no `runs-on:` in
// ci.yml is macos, so no required check has ever seen one.
// Why: the census, its corrected count and the exclusions — docs/forensics/ci-parity.md (W1-T2234).

/** Cheap, host-scoped facts {@link HOST_CAUSED_SUITE_REDS} keys off — never a live `ci:test`
 *  result, which `stream: true` makes unavailable. Every field is injectable, so a test proves
 *  this logic with no darwin machine. */
export interface HostFacts {
  platform: NodeJS.Platform;
  /** The shared host-parity pole; undefined only when the container marker could not be read. */
  pole?: HostPole;
  /** `undefined` when `bash` was absent or its version text did not parse: never read as "applies". */
  bashMajorVersion: number | undefined;
  hasProcMeminfo: boolean;
  /** W1-T2770: this process's Node version and the one `.nvmrc` pins, both carried, so a predicate
   *  asks exactly "running differs from pinned" rather than a proxy that rots when `.nvmrc` moves.
   *  `undefined` when `.nvmrc` is absent — "cannot tell, does not apply".
 *  Why: docs/forensics/ci-parity.md (W1-T2770). */
  nodeVersion: string;
  pinnedNodeVersion: string | undefined;
}

/** The leading `\d+` of either `$BASH_VERSION` shape — `undefined` on anything else, never a guessed 0. */
export function parseBashMajorVersion(bashVersionText: string): number | undefined {
  const m = /(\d+)\./.exec(bashVersionText);
  return m ? Number(m[1]) : undefined;
}

/** PURE, on {@link buildPreflightSummary}'s precedent: raw strings in, derived facts out, no spawn. */
export function computeHostFacts(input: {
  platform: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  inContainer?: boolean;
  bashVersionText: string;
  hasProcMeminfo: boolean;
  nodeVersion: string;
  nvmrcText: string | undefined;
}): HostFacts {
  return {
    platform: input.platform,
    pole: input.inContainer === undefined
      ? undefined
      : resolveHostPole({ platform: input.platform, env: input.env ?? {}, inContainer: input.inContainer }),
    bashMajorVersion: parseBashMajorVersion(input.bashVersionText),
    hasProcMeminfo: input.hasProcMeminfo,
    // W1-T2770: STRIP A LEADING `v`. `process.versions.node` reads `"22.22.3"` while `.nvmrc`
    // may carry either shape; the compare must not read them as different for that reason
    // alone. Trailing whitespace stripped too — a trailing newline in `.nvmrc` is normal.
    nodeVersion: input.nodeVersion.replace(/^v/, "").trim(),
    pinnedNodeVersion:
      input.nvmrcText === undefined ? undefined : input.nvmrcText.replace(/^v/, "").trim() || undefined,
  };
}

/** The impure edge: reads `process.platform`, spawns `bash` through the SAME injectable
 *  `PreflightSpawn` seam every step uses, and checks `/proc/meminfo` via an injectable `hasFile`.
 *  An unspawnable `bash` reads as `undefined`, never a thrown error. */
export function detectHostFacts(repoRoot: string, spawn: PreflightSpawn, hasFile: (path: string) => boolean = existsSync): HostFacts {
  let bashVersionText = "";
  try {
    const res = spawn("bash", ["-c", "echo $BASH_VERSION"], { cwd: repoRoot });
    bashVersionText = res.stdout ?? "";
  } catch {
    bashVersionText = "";
  }
  // W1-T2770: `.nvmrc` is a plain file read, so it stays off the `spawn` seam; absent is `undefined`.
  let nvmrcText: string | undefined;
  try {
    nvmrcText = readFileSync(join(repoRoot, ".nvmrc"), "utf8");
  } catch {
    // `undefined` reads as "cannot tell, does not apply". Never guess from a read that did not happen.
    nvmrcText = undefined;
  }
  let inContainer: boolean | undefined;
  try {
    inContainer = hasFile("/.dockerenv");
  } catch {
    // An unreadable marker cannot safely be interpreted as "not a container".
    inContainer = undefined;
  }
  return computeHostFacts({
    platform: process.platform,
    env: process.env,
    inContainer,
    bashVersionText,
    hasProcMeminfo: hasFile("/proc/meminfo"),
    nodeVersion: process.versions.node,
    nvmrcText,
  });
}

// ── RUN CONTEXT (W1-T2810) ───────────────────────────────────────────────────────────────────
//
// {@link HostFacts} answers WHICH MACHINE; this pair answers WHICH TREE and UNDER WHAT LOAD — the
// facts that make a verdict interpretable and that the verdict line did not carry. Same shape as
// its sibling: a pure builder, an impure edge on the one seam, a rendered line (hazard (h)).
// Why: what the verdict line did not carry — docs/forensics/ci-parity.md (W1-T2810).

/** PRIMARY CONTROL: core-normalised 1-minute loadavg at or above which a run is LABELLED loaded.
 *  1.0 means runnable work equals the core count. It GATES NOTHING — it changes a word on a
 *  report, never a verdict — so a round conventional value is right and a measured one would be
 *  false precision. DATA, and exported, so moving it is a data edit.
 *  Why: why PRIMARY and not a wider gate — docs/forensics/ci-parity.md (W1-T2810). */
export const LOADED_RUN_THRESHOLD = 1;

/** One gate run's context. RUN-SCOPED: never an individual assertion's contract (W1-T2811 owns that). */
export interface RunContext {
  /** The head this run measured, or `"unknown"`. */
  headSha: string;
  /** Commits behind `origin/main`; `undefined` when unreadable — NEVER 0, which means "up to date". */
  behindCount: number | undefined;
  /** Why {@link behindCount} is `undefined`, so the reader is told rather than left to guess. */
  behindUnknownReason: string | undefined;
  /** When this checkout last FETCHED `origin/main`, from the reflog — NOT the tip date, which tracks main. */
  originFetchedAt: string | undefined;
  /** W1-T3017 — the base sha every diff-consuming step in this run measured against. ABSENT, never
   *  guessed, when no step pinned a base: a run that took no diff has no base to name, and a
   *  plausible-looking sha it never used is worse than silence. */
  baseSha?: string;
  /** True when the ref moved AFTER this run pinned it — a sibling worktree sharing the clone
   *  fetched mid-run. INFORMATION, NOT A VERDICT: the run's own diffs are unaffected precisely
   *  because they named the sha, and a gate that failed because someone else fetched would be a
   *  bound firing on a healthy condition. `undefined` when there was no pin to compare. */
  baseMovedDuringRun?: boolean;
  /** What the ref points at NOW, present only when it differs from {@link baseSha}. */
  baseShaAtEnd?: string;
  /** Core-normalised 1-minute loadavg at the START of the run; `undefined` when unavailable. */
  loadStart: number | undefined;
  /** The same reading at the END. Both, because one sample answers neither question: a start
   *  sample decays (measured [0.69, 2.37, 2.29] on 4 cpus after a heavy run), and an end-only
   *  sample cannot separate "already busy" from "this gate WAS the load". */
  loadEnd: number | undefined;
  cpuCount: number;
}

/** `undefined` unless every element is finite and one is non-zero: an all-zero triple is not an idle machine. */
export function normalisedLoad(loadavg: readonly number[] | undefined, cpuCount: number): number | undefined {
  if (!loadavg || loadavg.length < 3 || cpuCount <= 0) return undefined;
  if (!loadavg.every((n) => Number.isFinite(n))) return undefined;
  if (loadavg.every((n) => n === 0)) return undefined;
  return loadavg[0] / cpuCount;
}

/** The `origin/main@{<iso>}` selector a `git reflog show --format=%gd` line carries — never a guessed stamp. */
export function parseReflogFetchStamp(reflogText: string | undefined): string | undefined {
  if (reflogText === undefined) return undefined;
  const m = /@\{([^}]+)\}/.exec(reflogText.trim());
  return m ? m[1] : undefined;
}

/** PURE, same precedent as {@link computeHostFacts}: the caller owns every impure read. */
export function computeRunContext(input: {
  headSha: string;
  /** stdout of `git rev-list --count HEAD..origin/main`, or `undefined` when that read FAILED. */
  behindText: string | undefined;
  /** What went wrong, CARRIED rather than assumed: a shallow clone is common but not the only cause. */
  behindFailure?: string | undefined;
  /** stdout of `git reflog show --date=iso-strict --format=%gd -n 1 origin/main`, or undefined. */
  reflogText: string | undefined;
  loadavgStart: readonly number[] | undefined;
  loadavgEnd: readonly number[] | undefined;
  cpuCount: number;
  /** The sha this run's diff steps pinned, or `undefined` when none did. */
  baseSha?: string;
  /** What `origin/main` resolves to at the END of the run, for the drift comparison. */
  baseShaAtEnd?: string;
}): RunContext {
  const trimmed = (input.behindText ?? "").trim();
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : undefined;
  return {
    headSha: input.headSha,
    behindCount: parsed,
    behindUnknownReason:
      parsed !== undefined
        ? undefined
        : input.behindFailure && input.behindFailure.trim() !== ""
          ? input.behindFailure.trim()
          : "no origin/main ref — shallow or unfetched clone",
    originFetchedAt: parseReflogFetchStamp(input.reflogText),
    // ABSENT, NOT FALSE. `baseMovedDuringRun` is a comparison, so with nothing to compare it has
    // no answer — and `false` would assert the base held still, which is a stronger claim than the
    // evidence supports.
    ...(input.baseSha !== undefined ? { baseSha: input.baseSha } : {}),
    ...(input.baseSha !== undefined && input.baseShaAtEnd !== undefined
      ? {
          baseMovedDuringRun: input.baseShaAtEnd !== input.baseSha,
          ...(input.baseShaAtEnd !== input.baseSha ? { baseShaAtEnd: input.baseShaAtEnd } : {}),
        }
      : {}),
    loadStart: normalisedLoad(input.loadavgStart, input.cpuCount),
    loadEnd: normalisedLoad(input.loadavgEnd, input.cpuCount),
    cpuCount: input.cpuCount,
  };
}

/** The stamp, on BOTH verdict branches. The PASSING one is the point: a stale GREEN is never questioned. */
export function runContextLine(ctx: RunContext): string {
  const behind =
    ctx.behindCount === undefined
      ? `behind=unknown (${ctx.behindUnknownReason ?? "unreadable"})`
      : `behind=${ctx.behindCount}`;
  const fetched =
    ctx.originFetchedAt === undefined
      ? "origin/main fetch age unknown"
      : `origin/main fetched ${ctx.originFetchedAt}`;
  const load =
    ctx.loadStart === undefined && ctx.loadEnd === undefined
      ? "load=unavailable"
      : `load=${fmtLoad(ctx.loadStart)}->${fmtLoad(ctx.loadEnd)} of ${ctx.cpuCount} cpu${
          isLoadedRun(ctx) ? " (LOADED)" : ""
        }`;
  // W1-T3017 — WHICH base, not just how far from it. `behind=` is a distance that decays the
  // moment main advances; the sha is what makes a verdict reproducible, and the drift clause is
  // the only place a mid-run move is ever reported.
  const base =
    ctx.baseSha === undefined
      ? ""
      : ctx.baseMovedDuringRun === true
        ? `, base=${ctx.baseSha} (origin/main moved to ${ctx.baseShaAtEnd ?? "unknown"} during this run; the diffs above are unaffected — they named the sha)`
        : `, base=${ctx.baseSha}`;
  return `context: sha=${ctx.headSha}${base}, ${behind}, ${fetched}, ${load}`;
}

const MERGE_BASE_RELATIVE_STEP_NAMES = new Set([
  "coverage-ratchet:diff-coverage",
  "comment-load-ratchet",
  "source-size",
  "coverage-mode:diff-coverage",
]);

/** The steps whose verdicts are relative to the merge base, filtered to THIS run's own entries. */
export function mergeBaseRelativeStepNames(steps: readonly CiParityStepResult[]): string[] {
  return [...new Set(steps.map((s) => s.name).filter((name) => MERGE_BASE_RELATIVE_STEP_NAMES.has(name)))].sort();
}

/** Advisory only: a stale or unreadable checkout is reported beside the affected entries, never refused. */
export function runTreeAdvisoryLine(ctx: RunContext, steps: readonly CiParityStepResult[]): string | undefined {
  const names = mergeBaseRelativeStepNames(steps);
  if (names.length === 0) return undefined;
  if (ctx.behindCount === 0) return undefined;
  const distance =
    ctx.behindCount === undefined
      ? `behind=UNKNOWN (${ctx.behindUnknownReason ?? "unreadable"})`
      : `behind=${ctx.behindCount}`;
  return `tree advisory: ${distance}; merge-base-relative entries in this run: ${names.join(", ")}`;
}

function fmtLoad(v: number | undefined): string {
  return v === undefined ? "?" : v.toFixed(2);
}

/** TRUE when EITHER sample reached {@link LOADED_RUN_THRESHOLD} — either, because either can red a bound. */
export function isLoadedRun(ctx: RunContext): boolean {
  return (ctx.loadStart ?? 0) >= LOADED_RUN_THRESHOLD || (ctx.loadEnd ?? 0) >= LOADED_RUN_THRESHOLD;
}

/**
 * The impure edge. Reads git through the SAME injectable `PreflightSpawn` seam, and the load
 * through injectable `loadavg`/`cpuCount` so a test drives the threshold without a busy machine.
 * INVARIANT — NEVER FETCHES: a local gate must not acquire a network dependency, and this is the
 * one command every session runs before its first push; the fetch AGE is reported instead.
 * TRAP: read the unknown signal from the spawn result's `status`, never from a pipeline — a
 * `| head -2` reports the PIPE's status, so a git that failed 128 read as success.
 * Why: docs/forensics/ci-parity.md (W1-T2810).
 */
export function detectRunContext(input: {
  repoRoot: string;
  headSha: string;
  spawn: PreflightSpawn;
  loadavgStart: readonly number[] | undefined;
  loadavgEnd: readonly number[] | undefined;
  cpuCount: number;
  /** The sha this run's diff steps pinned ({@link peekPinnedBase}), or `undefined` when none did. */
  baseSha?: string;
}): RunContext {
  // RECORDS, NEVER ERASES. A catch returning the same `undefined` an empty read produces would
  // fold "the read failed" into "there was nothing to read" — the erasure shape
  // test/catch-erasure-ratchet.test.ts exists to stop.
  const read = (args: string[]): { text: string } | { reason: string } => {
    try {
      const res = input.spawn("git", ["-C", input.repoRoot, ...args], { cwd: input.repoRoot });
      if (res.status === 0) return { text: res.stdout ?? "" };
      const stderr = (res.stderr ?? "").split("\n")[0]!.trim();
      return { reason: stderr !== "" ? stderr : `git exited ${res.status}` };
    } catch (e) {
      return { reason: String((e as Error)?.message ?? e) };
    }
  };
  const behind = read(["rev-list", "--count", "HEAD..origin/main"]);
  const reflog = read(["reflog", "show", "--date=iso-strict", "--format=%gd", "-n", "1", "origin/main"]);
  // W1-T3017 — the END-of-run value of the ref, read ONLY to compare against what this run pinned.
  // A local `rev-parse` is not a fetch, so the NEVER FETCHES invariant above is untouched; and it
  // is read only when there is a pin to compare it with, so an unpinned run spawns nothing extra.
  const pinned = input.baseSha;
  const atEnd = pinned === undefined ? undefined : read(["rev-parse", "origin/main"]);
  return computeRunContext({
    headSha: input.headSha,
    ...(pinned !== undefined ? { baseSha: pinned } : {}),
    ...(atEnd !== undefined && "text" in atEnd && atEnd.text.trim() !== ""
      ? { baseShaAtEnd: atEnd.text.trim() }
      : {}),
    behindText: "text" in behind ? behind.text : undefined,
    behindFailure: "reason" in behind ? behind.reason : undefined,
    reflogText: "text" in reflog ? reflog.text : undefined,
    loadavgStart: input.loadavgStart,
    loadavgEnd: input.loadavgEnd,
    cpuCount: input.cpuCount,
  });
}

/** One of the census's causes — `count` and `file` are MEASURED, `appliesTo` is the cheap
 *  host-fact predicate deciding whether THIS host reproduces it. INVARIANT: never a test NAME,
 *  which would need `ci:test` output this module cannot capture. */
export interface HostCausedSuiteRedEntry {
  file: string;
  cause: string;
  count: number;
  note: string;
  appliesTo: (facts: HostFacts) => boolean;
}

/** One complete-registry measurement, with the provenance needed to audit its scope. */
export interface HostCausedSuiteRedsPoleMeasurement {
  pole: HostPole;
  measuredAt: string;
  sha: string;
}

/**
 * No pole is recorded as measured against the complete registry at a named tree. Historical
 * mini censuses predate later registry additions and retirements; the Azure evidence is for the
 * separate observational registry. Populate this data only after a full current-registry run.
 */
export const HOST_CAUSED_SUITE_REDS_MEASURED_POLES: readonly HostCausedSuiteRedsPoleMeasurement[] = [];

export const HOST_CAUSED_SUITE_REDS: HostCausedSuiteRedEntry[] = [
  // ── W1-T2776: SEVEN MORE FILES IN THE SAME CLUSTER, all measured 2026-09-03 on the mini ──────
  // The entry above is not the whole cluster and never was. `deploy/recycle-container.sh` is the
  // repo's ONLY bash-4-only script (`declare -A`), and TEN tracked tests reference it in code;
  // the eight that spawn it through the PATH `bash` — which is 3.2 on darwin — all red, and the
  // registry named exactly one of them. The remaining two spawn it through a version-resolved
  // binary (`test/container-config-mount.test.ts`'s `BASH_BIN`) or never spawn it at all, and
  // both measure `# fail 0`; they are deliberately NOT registered, because an entry for a file
  // that does not fail would let a real break there read as expected.
  //
  // Each `count` below is a MEASURED `# fail` from running that one file on this host at this
  // sha, not a guess or a share of a total. The scope widening past the single file the shard's
  // note named is forced by, and validated against, the discovery test in
  // `test/host-parity-azure-pole.test.ts`: its predicate agrees with the measured pass/fail set
  // on all ten files, so registering fewer would ship a test that reds on main.
  //
  // ONE FIGURE DELIBERATELY LEFT ALONE. `test/recycle-container.test.ts` measures `# fail 18`
  // today against the 17 the entry above carries — the file gained a test since the W1-T2234
  // census. That figure is NOT corrected here: the count table in
  // `test/host-caused-suite-reds.test.ts` exists to stop exactly this number being silently
  // rebased, and the drift errs in the SAFE direction (a registry that under-counts leaves one
  // red unexplained and loud; one that over-counts absorbs a real failure). Filed as an
  // observation rather than fixed in passing.
  {
    file: "test/fleet-heartbeat.test.ts",
    cause: "bsd-date-control-arm",
    count: 2,
    note: "the test's GNU control arm inherits this host's real `date`, which is BSD on darwin, so the control is not a control",
    appliesTo: (f) => f.platform === "darwin",
  },
  {
    file: "test/fleet-heartbeat-supervisor-tick.test.ts",
    cause: "bsd-date-control-arm",
    count: 1,
    // THE PATH, NOT THE FLAG — the step that actually dies. The FIXED_NOW_DATE stub execs
    // `/usr/bin/date`, and on macOS that path DOES NOT EXIST (date ships at /bin/date), so the
    // exec fails 127 before `-d` is ever parsed. `-d` being a GNU extension is a real second
    // darwin fact and the one the sibling entry above is worded around, but it is not what bites
    // here; naming it would send the next reader to flag compatibility instead of to the path.
    note: "the FIXED_NOW_DATE stub execs /usr/bin/date, which does not exist on darwin (date is /bin/date), so the exec dies before `-d` is parsed",
    appliesTo: (f) => f.platform === "darwin",
  },
  {
    file: "test/recovery-drill.test.ts",
    cause: "undiagnosed-ps-orphan-sweep",
    count: 2,
    note: "UNDIAGNOSED — carried from the census, not re-derived here (W1-T2234 design i); named honestly rather than guessed at",
    appliesTo: (f) => f.platform === "darwin",
  },
  {
    file: "test/proof-spawner-env-isolation.test.ts",
    cause: "macos-corefoundation-env-leak",
    count: 1,
    note: "macOS injects __CF_USER_TEXT_ENCODING into every child env below Node's own env; no allowlist can keep it out",
    appliesTo: (f) => f.platform === "darwin",
  },
  {
    file: "test/worker.test.ts",
    cause: "w1-t2205-e2e-darwin-keychain-asymmetry",
    count: 1,
    note: "the e2e's CLAUDE_CODE_OAUTH_TOKEN determinism bypass (worker-home.ts) was non-darwin only; W1-T15917 gives darwin the same token bypass, so retire this entry once a darwin census counts 0",
    appliesTo: (f) => f.platform === "darwin",
  },
  {
    // W1-T2770: `test/merge-lcov.test.ts`'s six coverage-merge-CLI tests call
    // `scripts/coverage-merge-ratchet.mjs` with `--expose-internals`, and its
    // `assertPinnedNodeVersion` throws `raw coverage merge requires the repository-pinned Node
    // <.nvmrc>; running <process.versions.node>` on ANY string-mismatch — the tests catch that
    // throw and read it as their own failure. The cause is not the diff, and it is not the pin
    // being wrong; it is that Node's built-in test-runner coverage internals moved between
    // patch versions and this ratchet reaches into them, so a rebuild whose base tag
    // (`node:22-bookworm-slim`) resolved to a newer 22.x than `.nvmrc` produces this exact
    // six-test bloom until either the pin advances or the image is aligned to it. THE FIX IS
    // IMAGE-SIDE: pin `deploy/Dockerfile`'s FROM to the exact `.nvmrc` version, and dispatch
    // `.github/workflows/acr-build.yml`. Until it lands this cluster keeps a diff-caused break
    // in these files from reading as this cluster instead — the cluster's `appliesTo` self-
    // expires the moment the running Node matches the pin, so there is no window in which real
    // failures here are suppressed. The image is 30 commits behind at time of writing but zero
    // of those touch `deploy/Dockerfile`; 22.23.2 arrived through the floating base tag with
    // no edit to any file, which is why "an unrelated rebuild can move Node silently" belongs
    // in the filing itself.
    file: "test/merge-lcov.test.ts",
    cause: "node-version-drift-from-pin",
    count: 6,
    note: "scripts/coverage-merge-ratchet.mjs's assertPinnedNodeVersion throws when process.versions.node !== .nvmrc string — same shape whether Node is ahead or behind the pin",
    appliesTo: (f) =>
      // W1-T2770: A guarded self-expiring predicate. Every clause must be true for the cluster
      // to apply, and any one absent/matching turns it off silently — the mirror of
      // bashMajorVersion's undefined-does-not-apply discipline above.
      //
      // (a) The RUNNING Node was read (`process.versions.node` never returns an empty string in
      //     practice, but the field's type admits a bare read failure — never trust it blindly).
      // (b) The pinned Node was READABLE. A missing `.nvmrc` is `pinnedNodeVersion === undefined`
      //     — treat that as "cannot tell", not as "matches". `!!` narrows the type from
      //     `string | undefined` to `string` for the compare below without duplicating the
      //     check; TypeScript reads the truthy pass-through as narrowing.
      // (c) They DIFFER. The failure is an exact string mismatch, so the appliesTo check is
      //     the same exact string mismatch — no numeric-range guess, no "close enough".
      //
      // THIS IS THE SELF-EXPIRY MECHANISM. The moment the image lands at .nvmrc's version, (c)
      // becomes false and the cluster stops applying with no follow-up edit here — a cluster
      // that outlives its cause is a permanent suppression of six working tests, which reads
      // exactly like six tests that broke. The design comment at the top of this file inviting
      // readers to "subtract them" is what makes that suppression harmful; the guard here is
      // what stops it from being possible.
      Boolean(f.nodeVersion) && Boolean(f.pinnedNodeVersion) && f.nodeVersion !== f.pinnedNodeVersion,
  },
];

/** The subset of {@link HOST_CAUSED_SUITE_REDS} this host's `facts` predict. */
export function hostCausedSuiteRedsForFacts(facts: HostFacts): HostCausedSuiteRedEntry[] {
  return HOST_CAUSED_SUITE_REDS.filter((e) => e.appliesTo(facts));
}

/** The `ci:host-caused-suite-reds` leaf — ALWAYS `ok: true`, naming by file/cause/count what this host produces. */
export function hostCausedSuiteRedsStep(
  facts: HostFacts,
  measuredPoles: readonly HostCausedSuiteRedsPoleMeasurement[] = HOST_CAUSED_SUITE_REDS_MEASURED_POLES,
): CiParityLeafResult {
  const applicable = hostCausedSuiteRedsForFacts(facts);
  const measured = facts.pole !== undefined && measuredPoles.some((entry) => entry.pole === facts.pole);
  const factsLine =
    `platform=${facts.platform}, pole=${facts.pole ?? "unknown"}, bash-major=${facts.bashMajorVersion ?? "unknown"}, ` +
    `/proc/meminfo=${facts.hasProcMeminfo}, node=${facts.nodeVersion || "unknown"}, pinned-node=${facts.pinnedNodeVersion ?? "unknown"}`;
  if (applicable.length === 0) {
    return {
      ok: true,
      detail:
        `PASS — 0 of ${HOST_CAUSED_SUITE_REDS.length} known host-caused suite-red cluster(s) apply on this host (${factsLine}); ` +
        (measured
          ? "any ci:test failure here is this diff's own"
          : "ci:test failures on this unmeasured pole are unclassified against this registry, not attributed to this diff"),
    };
  }
  const total = applicable.reduce((sum, e) => sum + e.count, 0);
  const lines = applicable.map((e) => `  - ${e.file} — ${e.cause} (~${e.count} test(s)): ${e.note}`);
  return {
    ok: true,
    detail:
      `PASS — ${applicable.length} of ${HOST_CAUSED_SUITE_REDS.length} known host-caused suite-red cluster(s) apply on this host (${factsLine}), ` +
      `~${total} red(s) attributable to the machine, not this diff:\n${lines.join("\n")}\n` +
      (measured
        ? "any ci:test failure NOT matching one of these clusters is this diff's own and must be treated as blocking (W1-T2234)"
        : "any other ci:test failure on this unmeasured pole is unclassified against this registry, not attributed to this diff"),
  };
}

/** One entry per .github/workflows/ci.yml job. The drift step fails the moment
 *  {@link parseCiJobNames} finds a job this table does not name; `mirrored: false` is a reasoned
 *  exclusion, never a gap. Standalone pull-request workflows live in the sibling table below so
 *  this ci.yml-only registry remains independently inspectable. */
export const CI_PARITY_TABLE: CiParityEntry[] = [
  { job: "ci-required", mirrored: false, reason: "GitHub-only stable-name aggregator; the ci entry below runs the equivalent complete test surface locally" },
  { job: "ci-gate", mirrored: false, reason: "GitHub-only required aggregate over the live check-runs API (W1-T4400: ci-gate.yml's own step, run as ci.yml's last job); it has no local subject to evaluate" },
  {
    job: "squash-trailer-gate",
    mirrored: false,
    reason:
      "W1-T3414 — reads GitHub's pull_request event payload and the branch's base/head range to find trailers in every branch commit; " +
      "rmd preflight has neither PR event payload nor a trustworthy PR head/base identity before push, so a local invocation would refuse for missing evidence rather than mirror CI",
  },
  {
    job: "ci",
    mirrored: true,
    run: (repoRoot, spawn) => [
      runStep("ci:typecheck", () => {
        const step = typecheckStep(repoRoot, spawn);
        return { ok: step.ok, detail: step.detail.replace(/^typecheck: /, "") };
      }),
      // W1-T373: cli-reference:check is the "ci" job's own gate on docs/cli-reference.md
      // staleness (test/cli-reference.test.ts, run as part of `npm run test:ci` below) — but
      // buried inside that full-suite step it surfaces only as a numbered TAP line (#1352's
      // `not ok 449 - generate-cli-reference --check`), never as a named parity step. This is
      // the parity fix (design v): give it its OWN step here, one list, one truth, rather than
      // leaving it discoverable only by reading ci:test's raw output.
      runStep("ci:cli-reference-check", () => shellOut(spawn, "npm run --silent cli-reference:check", "npm", ["run", "--silent", "cli-reference:check"], { cwd: repoRoot })),
      ...ciTestSteps(repoRoot, spawn),
      // W1-T2234: named separately from ci:test, never gating it — see the file comment above
      // "ci:host-caused-suite-reds". This only ADDS a report of which known clusters this host is
      // expected to produce, so a red ci:test on a non-CI host can be told apart from this diff's own.
      runStep("ci:host-caused-suite-reds", () => hostCausedSuiteRedsStep(detectHostFacts(repoRoot, spawn))),
    ],
  },
  {
    job: "test-slow-plan",
    mirrored: false,
    reason:
      "W1-T11206 — GitHub-only planner that picks how many test-slow-shard slots run; the local " +
      "ci entry runs the complete test/**/*.test.ts surface, so there is nothing to split",
  },
  {
    job: "test-slow-shard",
    mirrored: false,
    reason:
      "W1-T4756 — two GitHub matrix runners split the slow-tier subset of the complete " +
      "test/**/*.test.ts surface; the local ci entry already runs that full surface, so local " +
      "parity does not repeat the slow subset",
  },
  {
    job: "test-slow",
    mirrored: false,
    reason:
      "W1-T4756 — stable GitHub-only verdict over both slow-tier matrix shards; the ci entry " +
      "above runs the complete test/**/*.test.ts surface locally",
  },
  {
    job: "flake-screen",
    mirrored: false,
    reason:
      "W1-T14633 — GitHub-only: it reruns the test files a pull request adds for the predicted coverage makespan " +
      "under load; the local suite already runs each added file once, and the screen's window is CI's own wait",
  },
  {
    job: "workflow-guard-mutation",
    mirrored: false,
    reason:
      "W1-T16491 — GitHub-only: it mutates each ci.yml skip guard and reruns the ci.yml-reading suites when a pull " +
      "request changes ci.yml; it left ci-shard (1/8) for its own bound, and the local suite already runs those suites once",
  },
  {
    job: "flake-retry-aggregate",
    mirrored: false,
    reason:
      "W1-T2904 — GitHub-only best-effort aggregation of per-shard FLAKE-RETRY artifacts; " +
      "it changes no test verdict and has no useful local equivalent beyond the unit-tested parser",
  },
  {
    job: "commitlint",
    mirrored: false,
    reason:
      "this job bundles the one-runner gates (W1-T4399) and posts each gate's verdict as its own check run; every bundled gate is " +
      "mirrored by its own row in this table, and the PR-title lint has no local equivalent: the title is read from GitHub " +
      "(github.event.pull_request.title), which does not exist until the PR is opened. rmd preflight's default (no-flag) route " +
      "lints the commit-range header/body shape locally via the commitlint and emitter-checks steps",
  },
  {
    job: "leak-grep",
    mirrored: true,
    run: (repoRoot, spawn) => [
      runStep("leak-grep", () => shellOut(spawn, "bash .github/scripts/leak-grep.sh", "bash", [join(repoRoot, ".github", "scripts", "leak-grep.sh")], { cwd: repoRoot })),
    ],
  },
  { job: "mutation-ratchet-shard", mirrored: false, reason: "GitHub-only first half of mutation-ratchet's Stryker run (W1-T15950); the mutation-ratchet entry below runs the whole file locally" },
  { job: "coverage-ratchet-required", mirrored: false, reason: "GitHub-only LCOV artifact aggregator; the coverage-ratchet entry below evaluates the equivalent complete surface locally" },
  {
    job: "coverage-ledger",
    mirrored: false,
    reason:
      "W1-T9448 — GitHub-only immutable run artifact coordination; the local coverage-ratchet " +
      "entry uses one local committed ledger, with no independent network choice per shard",
  },
  {
    job: "bash32-cache-seed",
    mirrored: false,
    reason:
      "W1-T14703 (W1-T11263 follow-up) — GitHub-only push-to-main writer of the pinned bash 3.2 build cache; " +
      "it runs no test and has no local equivalent",
  },
  {
    job: "coverage-ratchet",
    mirrored: true,
    run: (repoRoot, spawn, coverageFreeBytes = undefined, coverageLockDiscriminator = undefined, testSlot = undefined, coverageResources = undefined) => {
      if (coverageResources !== undefined && spawn === defaultPreflightSpawn) {
        return [runStep("coverage-ratchet:test-with-coverage", () => ({
          ok: false, detail: "FAIL — fixture resources require an explicitly injected child transport; real coverage uses default admission",
        }))];
      }
      let lease: CoverageResourceLease | undefined;
      let lcovPath = join(repoRoot, "coverage", "lcov.info");
      try {
        const refresh = runStep("coverage-ratchet:base-refresh", () => refreshOriginMain(repoRoot, spawn));
        const test = runStep("coverage-ratchet:test-with-coverage", () => {
          if (coverageResources === undefined) return testWithCoverageLeaf(repoRoot, spawn, lcovPath, coverageFreeBytes, coverageLockDiscriminator, testSlot);
          const acquired = coverageResources(repoRoot);
          if (!acquired.ok) return { ok: false, detail: acquired.detail };
          lease = acquired.lease;
          lcovPath = lease.lcovPath;
          if (!testSlotExecutionAllowed(lease.slot)) return { ok: false, detail: `coverage: NOT_RUN (${lease.slot.note})` };
          const shards = testWithCoverageShards(repoRoot, spawn, lcovPath, lease.scratchDir, join(lease.scratchDir, "raw-shards"), lease.slot, testSlot ?? {}, lease.note);
          return shards.ok ? shards : { ...shards, detail: `${shards.detail}\n(${lease.note})` };
        });
        if (!test.ok) return [refresh, test];
        const ratchet = runStep("coverage-ratchet:ratchet", () =>
          shellOut(spawn, "coverage-ratchet.mjs", process.execPath, [join(repoRoot, "scripts", "coverage-ratchet.mjs"), "--lcov", lcovPath, "--baseline", join(repoRoot, "scripts", "coverage-baseline.json")], {
            cwd: repoRoot,
          }),
        );
        const diffCoverage = runStep("coverage-ratchet:diff-coverage", () => {
          // W1-T3013: the diff is CHECKED before it becomes stdin. An unchecked one turns a git
          // failure into a green step, because diff-coverage.mjs is right to pass over an empty
          // added-line set — the gate was asking it a question it cannot refuse.
          const diff = mergeBaseDiffForCoverage(repoRoot, spawn);
          if (!diff.ok) return { ok: false, detail: diff.detail };
          return shellOut(spawn, "diff-coverage.mjs (origin/main...HEAD, refreshed base)", process.execPath, [join(repoRoot, "scripts", "diff-coverage.mjs"), "--lcov", lcovPath], {
            cwd: repoRoot,
            input: diff.text,
          });
        });
        return [refresh, test, ratchet, diffCoverage];
      } finally { lease?.release(); }
    },
  },
  {
    job: "mutation-ratchet",
    mirrored: true,
    run: (repoRoot, spawn) =>
      runTriggerScopedJob(
        "mutation-ratchet:trigger",
        spawn,
        process.execPath,
        [join(repoRoot, "scripts", "mutation-ratchet.mjs"), "--changed-files", changedFilesListPath(repoRoot, spawn)],
        { cwd: repoRoot },
        () => [
          runStep("mutation-ratchet:stryker", () => shellOut(spawn, "npx stryker run", join(repoRoot, "node_modules", ".bin", "stryker"), ["run"], { cwd: repoRoot })),
          runStep("mutation-ratchet:ratchet", () =>
            shellOut(
              spawn,
              "mutation-ratchet.mjs --report",
              process.execPath,
              [join(repoRoot, "scripts", "mutation-ratchet.mjs"), "--report", join(repoRoot, "reports", "mutation", "mutation.json"), "--baseline", join(repoRoot, "scripts", "mutation-baseline.json")],
              { cwd: repoRoot },
            ),
          ),
        ],
      ),
  },
  npmScriptEntry("learnings-budget-ratchet", "learnings-budget-ratchet"),
  npmScriptEntry("jscpd-gate", "jscpd"),
  npmScriptEntry("comment-load-ratchet", "comment-load-signal"),
  npmScriptEntry("claims", "claims"),
  {
    job: "lint-plan",
    mirrored: true,
    run: (repoRoot, spawn) => {
      const refresh = runStep("lint-plan:base-refresh", () => refreshOriginMain(repoRoot, spawn));
      // OUTSIDE any runStep, DELIBERATELY: a pin failure here must reach runCiParity's TOP-LEVEL
      // catch and report `lint-plan:error`. That is the only production caller exercising that
      // catch, and test/preflight-ci-parity.test.ts asserts it by name — moving this inside a
      // runStep would leave the top-level arm covered by nothing.
      const base = requirePinnedBase(repoRoot, spawn);
      const lint = runStep("lint-plan:ci-parity", () =>
        shellOut(
          spawn,
          "npm run --silent lint-plan -- --base <pinned origin/main>",
          "npm",
          ["run", "--silent", "lint-plan", "--", "--base", base],
          { cwd: repoRoot, env: { CI: "1" } },
        ),
      );
      return [refresh, lint];
    },
  },
  // W1-T1051: the assertion-discrimination gate is a deterministic npm-script gate that reads only
  // the checked-out tree — the test sources plus the files their assertions name — so it needs no
  // PR-specific input and mirrors exactly, the same class as the entries around it.
  npmScriptEntry("assertion-discrimination", "assertion-discrimination"),
  npmScriptEntry("depcruise", "depcruise"),
  {
    job: "containment-probe",
    mirrored: true,
    run: (repoRoot, spawn) =>
      runTriggerScopedJob(
        "containment-probe:trigger",
        spawn,
        process.execPath,
        ["--import", "tsx", join(repoRoot, ".github", "scripts", "containment-diff-trigger.ts"), changedFilesListPath(repoRoot, spawn)],
        { cwd: repoRoot },
        () => [
          runStep("containment-probe:test", () => containmentProbeTestLeaf(repoRoot, spawn)),
        ],
      ),
  },
  npmScriptEntry("api-client-drift", "api-client:check"),
  npmScriptEntry("no-hand-rolled-fetch", "no-hand-rolled-fetch:check"),
  // W1-T3077: the prompt-surface gate, mirrored. Deterministic and offline — it reads a merge-base
  // diff and refuses a prompt/learnings edit that carries no golden evidence; it never shells the
  // network or node --test. Written in the EXPLICIT object form rather than through npmScriptEntry
  // for the same reason the source-size and baseline-monotonic entries below record: Standing rule
  // 25's introducing-commit carve-out (isIntroducingCiYmlJob, review.ts) keys on an ADDED line
  // carrying `job: "<name>"` beside the added ci.yml job key, and THIS PR adds both.
  {
    job: "prompt-surface-gate",
    mirrored: true,
    run: (repoRoot, spawn) => [
      runStep("prompt-surface-gate", () =>
        shellOut(spawn, "npm run --silent prompt-surface-gate", "npm", ["run", "--silent", "prompt-surface-gate"], { cwd: repoRoot }),
      ),
    ],
  },
  // W1-T1048: the task-id existence gate is exactly the shared npm-script shape — deterministic,
  // unconditional on every PR, and measured at ~1.1s, so it is mirrored rather than excluded.
  npmScriptEntry("task-id-existence", "task-id-existence:check"),
  // W1-T2883/W1-T3140: the stable source-size context, mirrored. Written in the EXPLICIT object form rather than
  // through npmScriptEntry because Standing rule 25's introducing-commit carve-out
  // (isIntroducingCiYmlJob, review.ts) keys on an ADDED line carrying `job: "<name>"` beside the
  // added ci.yml job key — the helper's shorthand emits no such line, so the same PR would read
  // instrument-entangled and be refused.
  {
    job: "source-size",
    mirrored: true,
    run: (repoRoot, spawn) => [
      runStep("source-size", () =>
        shellOut(spawn, "npm run --silent source-size-signal", "npm", ["run", "--silent", "source-size-signal"], { cwd: repoRoot }),
      ),
    ],
  },
  // W1-T2906: the baseline-monotonic gate, mirrored. Written in the EXPLICIT object form rather
  // than through npmScriptEntry for the same reason as the source-size entry directly above —
  // Standing rule 25's introducing-commit carve-out (isIntroducingCiYmlJob, review.ts) keys on an
  // ADDED line carrying `job: "<name>"` beside the added ci.yml job key.
  {
    job: "baseline-monotonic",
    mirrored: true,
    run: (repoRoot, spawn) => [
      runStep("baseline-monotonic", () =>
        shellOut(spawn, "node scripts/baseline-monotonic-check.mjs", process.execPath, [join(repoRoot, "scripts", "baseline-monotonic-check.mjs")], { cwd: repoRoot }),
      ),
    ],
  },
];

/** W1-T9380: the PR-body-free half of acceptance-author-gate (`--commit-trailer-only`), run locally.
 * The range is origin/main's merge-base..HEAD, which the hosted gate also reads; the PR body
 * checks stay hosted because no body exists before a PR does. An unresolvable base is a FAIL
 * naming the cause, never a silent pass. */
export function acceptanceAuthorGateCommitTrailerLeaf(repoRoot: string, spawn: PreflightSpawn): { ok: boolean; detail: string } {
  // The run's PINNED base (a refusal throws into a named failing step), so this leaf and the diff-scoped
  // leaves read one base; HEAD is the literal ref the gate resolves inside the checkout.
  const baseSha = requirePinnedBase(repoRoot, spawn);
  const headSha = "HEAD";
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}aag-event-`));
  try {
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify({ pull_request: { body: "", base: { sha: baseSha }, head: { sha: headSha } } }));
    return shellOut(
      spawn,
      "node scripts/acceptance-author-gate.mjs --commit-trailer-only",
      process.execPath,
      [join(repoRoot, "scripts", "acceptance-author-gate.mjs"), "--commit-trailer-only", "--event-path", eventPath],
      { cwd: repoRoot },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function standaloneNpmScriptEntry(workflow: string, job: string, script: string): CiParityEntry {
  return { ...npmScriptEntry(job, script), workflow };
}

/** One entry per job in a pull-request workflow other than ci.yml. The three mirrors are pure,
 * deterministic repository checks; all other entries name why GitHub-only event, scanner or live
 * fleet input makes a local pre-push run dishonest or disproportionately expensive. */
export const PR_WORKFLOW_PARITY_TABLE: CiParityEntry[] = [
  {
    workflow: "acceptance-author-gate.yml",
    job: "acceptance-author-gate",
    mirrored: true,
    run: (repoRoot, spawn) => [runStep("acceptance-author-gate:commit-trailers", () => acceptanceAuthorGateCommitTrailerLeaf(repoRoot, spawn))],
  },
  {
    workflow: "ci-gate.yml",
    job: "ci-gate",
    mirrored: false,
    reason: "GitHub-only aggregate over completed check runs; the ci.yml entries above are its local evidence producers",
  },
  {
    workflow: "clock-sweep.yml",
    job: "clock-sweep",
    mirrored: false,
    reason: "a scheduled future-clock drill with issue delivery; its multi-minute simulated-time run is not a pre-push parity leaf",
  },
  {
    workflow: "clock-sweep.yml",
    job: "clock-sweep-report",
    mirrored: false,
    reason: "W1-T5102: merges the clock-sweep shard jobs' uploaded results and delivers issues; before those hosted shards run it has no input to merge",
  },
  {
    workflow: "codeql.yml",
    job: "analyze",
    mirrored: false,
    reason: "hosted CodeQL scanner with its own database and GitHub upload contract; running it locally is not CI's command",
  },
  standaloneNpmScriptEntry("coverage-session-blanking.yml", "coverage-session-blanking", "coverage-session-blanking:check"),
  {
    workflow: "pr-title-lint.yml",
    job: "commitlint",
    mirrored: false,
    reason: "reads the live pull-request title through GitHub's event-bound gh token; the local pre-push gate has no PR event or title identity to substitute honestly",
  },
  {
    workflow: "dependency-review.yml",
    job: "dependency-review",
    mirrored: false,
    reason: "depends on the pull request's dependency diff and GitHub review permissions",
  },
  {
    workflow: "dependency-review.yml",
    job: "license-review",
    mirrored: false,
    reason: "depends on the pull request's dependency diff and GitHub review permissions",
  },
  {
    workflow: "docs-index-check.yml",
    job: "docs-index-check",
    mirrored: true,
    run: (repoRoot, spawn) => [
      runStep("docs-index-check:freshness", () =>
        shellOut(spawn, "npm run --silent docs-index:check", "npm", ["run", "--silent", "docs-index:check"], { cwd: repoRoot }),
      ),
      runStep("docs-index-check:paths", () =>
        shellOut(spawn, "npm run --silent docs-index:check-paths", "npm", ["run", "--silent", "docs-index:check-paths"], { cwd: repoRoot }),
      ),
    ],
  },
  {
    workflow: "fleet-heartbeat-watch.yml",
    job: "heartbeat-watch",
    mirrored: false,
    reason: "observes deployed heartbeat branches and daemon state, neither of which a local pre-push checkout may stand in for",
  },
  // W1-T3519: the gate-monotonic gate, MIRRORED — it is a pure, deterministic repository check
  // (read ci-gate.yml at the base, read it at head, compare the REQUIRED sets), so a local run is
  // honest and cheap. Written in the EXPLICIT object form rather than through standaloneNpmScriptEntry
  // for the same reason as baseline-monotonic directly above: Standing rule 25's introducing-commit
  // carve-out keys on an ADDED line carrying `job: "<name>"` beside the added workflow, and THIS PR
  // adds both.
  {
    workflow: "gate-monotonic.yml",
    job: "gate-monotonic",
    mirrored: true,
    run: (repoRoot, spawn) => [
      runStep("gate-monotonic", () =>
        shellOut(spawn, "node scripts/gate-monotonic-check.mjs", process.execPath, [join(repoRoot, "scripts", "gate-monotonic-check.mjs")], { cwd: repoRoot }),
      ),
    ],
  },
  {
    workflow: "head-identity-gate.yml",
    job: "head-identity-gate",
    mirrored: false,
    reason: "requires GitHub's pull_request head ref and the head commit selected by that event; a local pre-push checkout cannot establish that PR identity honestly",
  },
  {
    workflow: "osv-scanner-pr.yml",
    job: "scan-pr",
    mirrored: false,
    reason: "hosted OSV scanner whose result depends on GitHub's pull-request integration rather than a repository-only command",
  },
  {
    workflow: "probe-path-filter.yml",
    job: "probe-path-filter",
    mirrored: false,
    reason: "path-filter sentinel with no repository assertion beyond GitHub selecting the workflow for its fixture path",
  },
  {
    workflow: "proof-discrimination-gate.yml",
    job: "proof-discrimination",
    mirrored: false,
    reason: "requires GitHub's pull_request event payload for the PR body and pinned base/head SHAs; a local pre-push checkout cannot supply that review identity honestly",
  },
  {
    workflow: "recovery-drill.yml",
    job: "recovery-drill",
    mirrored: false,
    reason: "scheduled recovery drill with issue delivery and a multi-minute fixture exercise, deliberately outside the bounded pre-push surface",
  },
  {
    workflow: "semgrep-runtime-compatibility.yml",
    job: "runtime-compatibility",
    mirrored: false,
    reason: "hash-locked CPython 3.12 Linux installation on the exact GitHub PR head; a local substitute cannot certify that hosted runtime or run identity",
  },
  {
    workflow: "semgrep.yml",
    job: "semgrep",
    mirrored: false,
    reason: "hosted Semgrep scanner with GitHub upload/reporting behavior; a local substitute would not mirror CI",
  },
  {
    workflow: "unwired-gate.yml",
    job: "unwired-gate",
    mirrored: true,
    run: runUnwiredGateChecks,
  },
];

export interface CiParityDeps {
  spawn?: PreflightSpawn;
  /** Allows a fixture to provide its measured scratch capacity without changing the production floor. */
  coverageFreeBytes?: (path: string) => number;
  /** Isolates a fake nested parity fixture from its parent's real coverage lock. Production omits this. */
  coverageLockDiscriminator?: string;
  /** Seams for the host-wide test slot the coverage run takes. Production omits this. */
  testSlot?: TestSlotOptions;
  /** Explicit resources for already-mocked children, never an environment/CLI admission exception. */
  coverageResources?: CoverageResourcePort;
  /** Test seam for ci.yml's half of the drift check — production reads it off disk. */
  ciYamlText?: string;
  /** Test seam for the standalone pull-request workflow half of the drift check. */
  workflowTexts?: Readonly<Record<string, string>>;
  /** Test seam for a malformed external registry entry; production uses the checked-in table. */
  prWorkflowParityTable?: readonly CiParityEntry[];
}

export interface CiParityResult {
  steps: CiParityStepResult[];
  ok: boolean;
}

function runUnwiredGateChecks(repoRoot: string, spawn: PreflightSpawn): CiParityStepResult[] {
  return [
    runStep("unwired-gate:mkdtemp", () =>
      shellOut(spawn, "npm run --silent mkdtemp-callsite-check", "npm", ["run", "--silent", "mkdtemp-callsite-check"], { cwd: repoRoot }),
    ),
    runStep("unwired-gate:check", () =>
      shellOut(spawn, "npm run --silent unwired-gate:check", "npm", ["run", "--silent", "unwired-gate:check"], { cwd: repoRoot }),
    ),
  ];
}

export interface CiParityAdmissionResult extends CiParityResult {
  execution: "completed" | "not-run";
}

/** The interactive full-validation route checks the same cleanup/wiring controls first.
 * A failed or unreadable admission records its own cause and leaves full parity explicitly
 * unrun. Once admitted, the existing engine still runs every registered job independently.
 * Worker ratchets and the default preflight route do not acquire a full-suite invocation. */
export function runCiParityAdmitted(repoRoot: string, deps: CiParityDeps = {}): CiParityAdmissionResult {
  const admission = runUnwiredGateChecks(repoRoot, deps.spawn ?? defaultPreflightSpawn).map((step) => ({
    ...step,
    name: `ci-parity:admission:${step.name}`,
    detail: `ci-parity:admission:${step.detail}`,
  }));
  if (admission.some((step) => !step.ok)) {
    return {
      ok: false,
      execution: "not-run",
      steps: [...admission, {
        name: "ci-parity:not-run",
        ok: false,
        detail: "ci-parity:not-run: FAIL — admission did not pass; full CI parity was NOT RUN; resolve the named admission result and re-run",
      }],
    };
  }
  const full = runCiParity(repoRoot, deps);
  return { ...full, execution: "completed", steps: [...admission, ...full.steps] };
}

/** `rmd preflight --ci-parity`'s engine. Prepends `ci-parity:drift` (red the moment a
 * pull-request workflow names a job its registry does not) to each entry's steps, running EVERY
 * entry regardless of an earlier outcome. `ok` is the AND of them all. */
export function runCiParity(repoRoot: string, deps: CiParityDeps = {}): CiParityResult {
  const spawn = deps.spawn ?? defaultPreflightSpawn;
  const ciYamlText = deps.ciYamlText ?? readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
  const ciJobs = parseCiJobNames(ciYamlText);
  const standaloneJobs = deps.workflowTexts ? parsePullRequestWorkflowJobs(deps.workflowTexts) : readPullRequestWorkflowJobs(repoRoot);
  const standaloneTable = deps.prWorkflowParityTable ?? PR_WORKFLOW_PARITY_TABLE;
  // W1-T3423: the CI-workflow half uses the same exact-cardinality predicate as the pre-push
  // checker. The standalone-workflow half remains separate because its table keys include the
  // workflow filename, preventing equal job names in different workflows from aliasing.
  const parity = ciControlPlaneParity(ciJobs, CI_PARITY_TABLE);
  const standaloneTableJobs = new Set(
    standaloneTable.filter((e) => e.workflow !== undefined).map((e) => workflowJobKey(e.workflow!, e.job)),
  );
  const standaloneProblems = [
    ...standaloneJobs
      .filter(({ workflow, job }) => !standaloneTableJobs.has(workflowJobKey(workflow, job)))
      .map(({ workflow, job }) => `.github/workflows/${workflow}:${job}`),
    ...standaloneTable
      .filter((entry) => {
        if (entry.mirrored !== false) return false;
        const reason = entry.reason;
        return reason === undefined || reason.trim().length === 0;
      })
      .map((entry) => `.github/workflows/${entry.workflow ?? "(missing workflow)"}:${entry.job} (excluded without reason)`),
  ];
  const problems = [...parity.problems, ...standaloneProblems];
  const driftStep: CiParityStepResult = {
    name: "ci-parity:drift",
    ok: problems.length === 0,
    detail:
      problems.length === 0
        ? `ci-parity:drift: PASS — every pull-request workflow job (${ciJobs.length + standaloneJobs.length}) has a parity entry (mirrored or excluded-with-reason)`
        : `ci-parity:drift: FAIL — ${problems.join("; ")}`,
  };

  const jobSteps = [...CI_PARITY_TABLE, ...standaloneTable].flatMap((entry): CiParityStepResult[] => {
    if (!entry.mirrored) return [excludedStep(entry.job, entry.reason ?? "no reason recorded")];
    try {
      return entry.run!(repoRoot, spawn, deps.coverageFreeBytes, deps.coverageLockDiscriminator, deps.testSlot, deps.coverageResources);
    } catch (e) {
      return [toolchainFailure(`${entry.job}:error`, e)];
    }
  });

  const steps = [driftStep, ...jobSteps];
  return { steps, ok: steps.every((s) => s.ok) };
}

// ── `rmd preflight --fast` (W1-T373) — deterministic npm-script gates, nothing else ──────────
//
// A THIRD, ADDITIVE mode on the same verb: it runs ONLY the curated list below, so a two-second
// check like `claims` is reachable without shelling the full suite `--ci-parity`'s `ci` entry pays.
//
// INVARIANT — THIS MUST NEVER BECOME `npm test` (design iii). {@link runPreflightFast} only ever
// invokes `npm run --silent <script>` for a script named in {@link FAST_GATE_STEPS}, and every
// such script runs AT MOST one named file, never a glob.
//
// INVARIANT — ADMISSION IS A MEASURED COST, NEVER A MECHANISM (W1-T2478). A step qualifies if it
// is deterministic, runs in seconds, and has blocked a PR or is the identical shape as one that
// has. `boundMs` is the PRIMARY CONTROL timing each census step, replacing the old "never spawns
// `node --test`" proxy that was blind to the suite catching #3304's shape.
//
// INVARIANT — THE CENSUS ENTRIES ARE A PROJECTION (W1-T2643) of {@link CENSUS_POPULATION}, so an
// admitted member with no step cannot occur.
// Why: the measured costs and the (a)-(d) predicate in full — docs/forensics/ci-parity.md.

/** THE PRIMARY CONTROL (W1-T2478): the wall-clock ceiling every census entry's own npm-script
 *  invocation is timed against. 2000ms, and the number IS the enforcement — the literal value a
 *  real `Date.now()` delta is compared against on every run. */
export const FAST_GATE_CENSUS_BOUND_MS = 2000;

/** W1-T2545: the fixed bound reports cost; refusal is relative to this run's census durations.
 * A fixed ceiling ejected growing suites (2509ms locally; 2268/2250ms hosted) despite passing CI,
 * restoring the blindness W1-T2478 closed.
 * W1-T3408: use the MEDIAN, never the minimum. On PR #5087 (2026-09-11), a cheap entry pinned
 * thresholds at 4000/4776ms while healthy siblings rose to 4296/5034ms under load; idle runs
 * passed 20/20. A cheap outlier must not manufacture RUNAWAY for a healthy neighbour.
 * The median tracks typical cost without being dragged by one cheap or expensive entry.
 * Record: docs/forensics/ci-parity.md (W1-T2545, W1-T3408). */

/** The same-run reference is floored, so a run with only trivially-cheap entries cannot make the ratio harsh for all of them. */
export const FAST_GATE_CENSUS_REFERENCE_FLOOR_MS = 1000;

/** PRIMARY CONTROL — the only thing that refuses a runaway census entry: how many times the same
 *  run's median census cost an entry may cost, TWICE (the run plus one re-measure), before it is
 *  refused as RUNAWAY. Sized against the measured spread (2026-08-31: 960/1128/2344/2615ms), so a
 *  merely-grown suite passes and one doing several times its typical sibling's work does not. */
export const FAST_GATE_CENSUS_RUNAWAY_MULTIPLE = 4;
export const FAST_GATE_CENSUS_REMEASURE_MARGIN = 1.1;

/** The middle value of `values` sorted ascending — the mean of the two middle values when `values`
 *  has even length. Unlike `Math.min`/`Math.max`, a single extreme entry (unusually cheap OR
 *  unusually expensive) cannot drag this statistic to that entry's own value (W1-T3408). */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** This run's refusal threshold, from this run's own census durations; `undefined` when none ran. */
export function censusRunawayThresholdMs(durationsMs: readonly number[]): number | undefined {
  if (durationsMs.length === 0) return undefined;
  const reference = Math.max(FAST_GATE_CENSUS_REFERENCE_FLOOR_MS, median(durationsMs));
  return reference * FAST_GATE_CENSUS_RUNAWAY_MULTIPLE;
}

// ── W1-T2643: THE CENSUS POPULATION IS AN ENUMERATED SET WITH A VERDICT, NEVER A COMMENT ───────
//
// Every file the recognizer finds gets exactly one entry carrying a verdict: ADMITTED (projected
// into {@link FAST_GATE_STEPS}, never hand-added there), REFUSED for cost (a dated, reproducible
// NUMBER), or REFUSED on the predicate (naming WHICH of clauses (a)/(b)/(c) it fails, so
// "considered and excluded" is never confused with "never looked at").
//
// INVARIANT: ONE CENSUS PREDICATE, NEVER TWO — `discoverSrcFilteredLsFilesCallers` below is
// W1-T2523's own recognizer, reused rather than re-derived.
//
// TRAP: a refusal stated only in prose is indistinguishable from a suite nobody remembered.
// `censusPopulationDrift` keeps this checkable, so a second census-shaped suite is UNKNOWN until
// this population names it, never silently absorbed.
// Why: every `measuredMs` re-measurement — docs/forensics/ci-parity.md (W1-T2643).

// The dependency-free declaration is also consumed by early diff classification.
export { CENSUS_POPULATION, RULE_SUITE_NAME_RE, censusJobSlug, isRuleSuitePath } from "./rule-suites.js";
export type { CensusPopulationMember, CensusPredicateClause, CensusVerdict } from "./rule-suites.js";

/** Minimum discovered rule-check files required to keep the fast lane from silently collapsing. */
export const MIN_RULE_SUITE_COUNT = 20;

/**
 * Return the committed test files that form the quick rule-check population. The census roster
 * contributes suites whose names do not advertise their shape; test/rules/ declares rules directly.
 * Other census, ratchet, and baseline basenames enrol unless a header opts out with a reason.
 * Roster members cannot opt out. `git ls-files` is intentional: preflight runs
 * after the commit exists, so a newly added untracked suite cannot make its own population test
 * pass before Git can see it.
 */
export function listRuleSuites(repoRoot: string): string[] {
  const result = spawnSync("git", ["ls-files", "--", "test"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ls-files -- test failed: ${result.stderr || result.error?.message || result.status}`);
  }
  const tracked = new Set(result.stdout.split(/\r?\n/).filter(Boolean));
  const suites = [...tracked]
    .filter((path) => {
      if (!isRuleSuitePath(path)) return false;
      return isRuleSuitePath(path, readFileSync(join(repoRoot, path), "utf8"));
    })
    .sort();
  if (suites.length < MIN_RULE_SUITE_COUNT) {
    throw new Error(`rule-check population too small: found ${suites.length}, expected at least ${MIN_RULE_SUITE_COUNT}`);
  }
  return suites;
}

// W1-T2644: the roster is the population, re-exported under the name that task's acceptance
// criterion names. An ALIAS, deliberately never a second array — a reader who greps either name
// finds the SAME data. Why: docs/forensics/ci-parity.md (W1-T2644).
export const CENSUS_SUITE_ROSTER: typeof CENSUS_POPULATION = CENSUS_POPULATION;

export const CENSUS_ADMITTED_MEMBERS: readonly (CensusPopulationMember & {
  readonly script: string;
  readonly verdict: { readonly status: "ADMITTED"; readonly measuredMs: number };
})[] = CENSUS_POPULATION.filter(
  (m): m is CensusPopulationMember & { script: string; verdict: { status: "ADMITTED"; measuredMs: number } } =>
    m.verdict.status === "ADMITTED",
);

/** THE PROJECTION: every census step is computed FROM {@link CENSUS_ADMITTED_MEMBERS}, never beside it. */
// W1-T12511: every admitted member is a rule suite, so ci.yml's light-gates `rule-checks` step runs it on every PR.
const CENSUS_FAST_GATE_STEPS: FastGateStep[] = CENSUS_ADMITTED_MEMBERS.map(
  (m) => ({ job: m.job, script: m.script, reason: m.reason, boundMs: FAST_GATE_CENSUS_BOUND_MS, ciJob: "commitlint", ciCheck: "rule-checks" }),
);

/** W1-T2809 — WHICH ENUMERATION IDIOM a candidate was recognised BY. TRAP: the recognizer
 *  implemented ONE (`git ls-files`) and was blind to the other; the populations MEASURED disjoint
 *  at 28 and 84 suites sharing one member, hazard (j)'s instance being in the second set only. */
export type CensusEnumerationIdiom = "ls-files" | "dir-walk";

/** One census-shaped candidate and its idiom. An executable `ls-files` walk takes precedence
 *  when a suite also executes a directory walk. Mentions in literals and comments carry no idiom. */
export interface CensusCandidate {
  readonly testFile: string;
  readonly idiom: CensusEnumerationIdiom;
  readonly walks: readonly string[];
}

function normalizeCensusWalk(raw: string): string | undefined {
  const normalized = raw.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  const match = /(?:^|\/)(src|test|scripts)(?:\/[^"'`,)\]} ]*)?|(?:^|\/)(plan\/tasks\.d)(?:\/[^"'`,)\]} ]*)?/.exec(
    normalized,
  );
  if (!match) return undefined;
  const walk = match[0].replace(/^\//, "");
  if (walk === "src" || walk === "test" || walk === "scripts" || walk === "plan/tasks.d") return `${walk}/`;
  return walk;
}

function censusWalksFromText(text: string): string[] {
  const walks: string[] = [];
  const joinCall = /\bjoin\s*\(([^)]*)\)/g;
  const quoted = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const match of text.matchAll(quoted)) {
    const walk = normalizeCensusWalk(match[2]);
    if (walk) walks.push(walk);
  }
  for (let call = joinCall.exec(text); call; call = joinCall.exec(text)) {
    const segments = [...call[1].matchAll(quoted)].map((m) => m[2]);
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i];
      if (segment === "src" || segment === "test" || segment === "scripts") {
        walks.push(normalizeCensusWalk([segment, ...segments.slice(i + 1)].join("/")) ?? `${segment}/`);
      }
      if (segment === "plan" && segments[i + 1] === "tasks.d") {
        walks.push(normalizeCensusWalk(segments.slice(i, i + 2).join("/")) ?? "plan/tasks.d/");
      }
    }
  }
  return walks;
}

/** Split a call using masked code: parentheses or commas in fixture strings cannot end it. */
function censusCallArgs(text: string, code: string, start: number, close = ")"): string[] {
  const args: string[] = [];
  let depth = 0;
  let from = start;
  for (let i = start; i < code.length; i += 1) {
    const c = code[i];
    if (c === close && depth === 0) {
      args.push(text.slice(from, i).trim());
      break;
    }
    if (c === "," && depth === 0) {
      args.push(text.slice(from, i).trim());
      from = i + 1;
    } else if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") depth -= 1;
  }
  return args;
}

/** One suite's comment-free text and literal-masked code, with the whole-file scans
 *  {@link censusExpression} repeats per identifier computed once: the brace-scope stack at every
 *  offset, each name's declarations, the helper headers and each callee's call sites. */
interface CensusSource {
  readonly text: string;
  readonly code: string;
  scopeAt(end: number): readonly number[];
  declarations(name: string): readonly RegExpExecArray[];
  readonly headers: readonly RegExpExecArray[];
  callsOf(name: string): readonly RegExpExecArray[];
}

function censusSource(text: string, code: string): CensusSource {
  // The open-brace stack after each brace in `code`; scopeAt(end) reads the last one before `end`.
  const braces: number[] = [];
  const stacks: (readonly number[])[] = [];
  let stack: readonly number[] = [];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === "{") stack = [...stack, i];
    else if (code[i] === "}") stack = stack.slice(0, -1);
    else continue;
    braces.push(i);
    stacks.push(stack);
  }
  const scopeAt = (end: number): readonly number[] => {
    let lo = 0;
    let hi = braces.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (braces[mid]! < end) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? [] : stacks[lo - 1]!;
  };
  const memo = (build: (name: string) => RegExp) => {
    const cache = new Map<string, readonly RegExpExecArray[]>();
    return (name: string): readonly RegExpExecArray[] => {
      let hits = cache.get(name);
      if (!hits) cache.set(name, (hits = [...code.matchAll(build(name))]));
      return hits;
    };
  };
  return {
    text,
    code,
    scopeAt,
    declarations: memo((name) => new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*(?::[^=;]+)?=\\s*`, "g")),
    headers: [...code.matchAll(/\b(?:function\s+(\w+)|(?:const|let)\s+(\w+)\s*=)\s*\(([^)]*)\)/g)],
    callsOf: memo((name) => new RegExp(`\\b${name}\\s*\\(`, "g")),
  };
}

/** Resolve local path/argv constants without allowing a literal's contents to become code. */
function censusExpression(expr: string, source: CensusSource, position: number, seen = new Set<string>()): string {
  const { text, code, scopeAt } = source;
  const scope = scopeAt(position);
  const masked = maskLiterals(expr);
  return expr.replace(/\b[A-Za-z_$][\w$]*\b/g, (name, offset: number) => {
    if (masked.slice(offset, offset + name.length) !== name || seen.has(name)) return name;
    if (/^\s*\(/.test(masked.slice(offset + name.length)) || /(?<!\.)\.\s*$/.test(masked.slice(0, offset))) return name;
    const declaration = source.declarations(name)
      .findLast((match) => scopeAt(match.index).every((open, index) => scope[index] === open));
    if (!declaration) {
      const helper = source.headers.findLast((header) => {
        if (header.index >= position) return false;
        const params = header[3].split(",").map((param) => param.trim().split(/[\s:]/)[0]);
        if (!params.includes(name)) return false;
        const body = code.indexOf("{", header.index + header[0].length);
        const arrow = code.indexOf("=>", header.index + header[0].length);
        return scope.includes(body) || (header[2] && arrow < position &&
          !code.slice(arrow, position).includes(";"));
      });
      if (!helper) return name;
      const helperName = helper[1] ?? helper[2];
      const key = `${helperName}:${name}`;
      if (seen.has(key)) return name;
      const index = helper[3].split(",").findIndex((param) => param.trim().split(/[\s:]/)[0] === name);
      const resolved: string[] = [];
      for (const call of source.callsOf(helperName)) {
        if (call.index === helper.index + helper[0].indexOf(helperName)) continue;
        const arg = censusCallArgs(text, code, call.index + call[0].length)[index];
        if (!arg) continue;
        const value = censusExpression(arg, source, call.index, new Set([...seen, key]));
        if (!/\b(?:mkdtempSync|mkdtemp|tmpdir)\s*\(/.test(maskLiterals(value))) resolved.push(value);
      }
      return resolved.find((value) => censusWalksFromText(value).length > 0) ?? resolved[0] ?? name;
    }
    const start = declaration.index + declaration[0].length;
    let end = start;
    let depth = 0;
    for (; end < code.length; end += 1) {
      const c = code[end];
      if (depth === 0 && (c === ";" || c === "\n")) break;
      if (c === "(" || c === "[" || c === "{") depth += 1;
      else if (c === ")" || c === "]" || c === "}") depth -= 1;
    }
    seen.add(name);
    return censusExpression(text.slice(start, end), source, declaration.index, seen);
  });
}

function censusExecutableWalks(source: string): { idiom: CensusEnumerationIdiom; walks: string[] }[] {
  const text = stripComments(source);
  const code = maskLiterals(text);
  const scan = censusSource(text, code);
  const out: { idiom: CensusEnumerationIdiom; walks: string[] }[] = [];
  const calls = /\b(readdirSync|globSync|execFileSync|execFile|spawnSync|spawn|execSync|exec|git)\s*\(/g;
  for (const match of code.matchAll(calls)) {
    const args = censusCallArgs(text, code, match.index + match[0].length)
      .map((arg) => censusExpression(arg, scan, match.index));
    const dirWalk = match[1] === "readdirSync" || match[1] === "globSync";
    const shell = match[1] === "execSync" || match[1] === "exec";
    const argv = (match[1] === "git" ? args[0] : args[1]) ?? "";
    const elements = censusCallArgs(argv, maskLiterals(argv), 1, "]").flatMap((element) => {
      const spread = /^\.\.\.\s*(\[.*\])$/s.exec(element)?.[1];
      return spread ? censusCallArgs(spread, maskLiterals(spread), 1, "]") : [element];
    });
    const value = (element: string) => /^(['"`])([^'"`]*)\1$/.exec(element)?.[2];
    let command = 0;
    let gitCwd: string | undefined;
    while (command < elements.length && value(elements[command])?.startsWith("-")) {
      const flag = value(elements[command++]);
      if (flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree") {
        if (flag === "-C" || flag === "--work-tree") gitCwd = elements[command];
        command += 1;
      }
    }
    if (!dirWalk && !(shell ? /^(['"`])git\s+ls-files\b/.test(args[0] ?? "")
      : (match[1] === "git" || /^(['"`])git\1$/.test(args[0] ?? "")) && value(elements[command] ?? "") === "ls-files")) continue;
    const options = args[dirWalk || shell || match[1] === "git" ? 1 : 2] ?? "";
    const cwd = /\bcwd\s*:\s*([^,}]+)/.exec(options)?.[1];
    const root = dirWalk ? `${args[0]} ${cwd ?? ""}` : cwd ?? gitCwd ?? "";
    // A known temporary root is evidence against repository scope, even if its child is "src".
    if (/\b(?:mkdtempSync|mkdtemp|tmpdir)\s*\(|\b(?:fixture|scratch|sandbox|ownTmp)\w*/i.test(maskLiterals(root)) ||
        /['"`]\/(?:tmp|var\/tmp)\//.test(root)) continue;
    const pathspecs = elements.slice(command + 1).filter((element) => {
      const literal = value(element);
      return literal === undefined || !literal.startsWith("-");
    });
    const target = shell
      ? (args[0] ?? "").slice(1, -1).split(/\s+/).map((word) => JSON.stringify(word)).join(",")
      : dirWalk ? args[0] ?? "" : pathspecs.join(",");
    const walks = censusWalksFromText(target);
    if (dirWalk && walks.length === 0 && /^[A-Za-z_$][\w$]*$/.test(args[0] ?? "")) {
      const helper = new RegExp(`(?:\\bfunction\\s+(\\w+)\\s*\\(|\\b(?:const|let)\\s+(\\w+)\\s*=\\s*\\()\\s*${args[0]}\\b`).exec(code);
      if (helper) {
        const name = helper[1] ?? helper[2];
        for (const call of scan.callsOf(name)) {
          if (call.index === helper.index + helper[0].indexOf(name)) continue;
          const arg = censusCallArgs(text, code, call.index + call[0].length)[0] ?? "";
          const resolved = censusExpression(arg, scan, call.index);
          if (!/\b(?:mkdtempSync|mkdtemp|tmpdir)\s*\(/.test(maskLiterals(resolved))) {
            walks.push(...censusWalksFromText(resolved));
          }
        }
      }
    }
    if (!dirWalk && walks.length === 0 && pathspecs.some((path) => /^\*[^/]*$/.test(value(path) ?? ""))) {
      walks.push("src/", "test/", "scripts/");
    }
    if (walks.length === 0 && (dirWalk ? /^(?:REPO_ROOT|repoRoot\([^)]*\)|process\.cwd\(\))$/.test(args[0] ?? "")
      : shell ? /^(['"`])git\s+ls-files\1$/.test(args[0] ?? "") : pathspecs.length === 0)) {
      // An unfiltered tracked-file listing walks all corpora; an unrelated import adds none.
      walks.push("src/", "test/", "scripts/", "plan/tasks.d/");
    }
    if (walks.length > 0) out.push({ idiom: dirWalk ? "dir-walk" : "ls-files", walks });
  }
  return out;
}

export function censusCandidateWalks(text: string): string[] {
  return [...new Set(censusExecutableWalks(text).flatMap((call) => call.walks))].sort();
}

/**
 * THE LABEL, EXPORTED RATHER THAN LEFT IN A COMMENT — a comment can be deleted silently; a
 * referenced constant cannot, because the test asserting it would not compile. W1-T2809 mandates
 * the second matcher ship labelled, "never silently, because A STOPGAP THAT SHIPS UNLABELLED
 * BECOMES PERMANENT". TRAP: matcher #2 is blind to idiom #3 exactly as #1 was blind to #2; the
 * successor is THE SEAM (W1-T2790's ratified ordering).
 * Why: docs/forensics/ci-parity.md (W1-T2809).
 */
export const CENSUS_DIR_WALK_STOPGAP =
  "STOPGAP (W1-T2809): the dir-walk matcher is a second text heuristic, blind to the next idiom " +
  "exactly as the ls-files probe was blind to this one. Its successor is the SEAM (W1-T2790's " +
  "ratified ordering): one shared tracked-file enumeration helper every census suite calls, " +
  "making discovery an exact import query that retires both matchers. Adopting the seam across " +
  "the measured ~84 dir-walk suites is its own filing, not a rider on this task.";

/** The enumeration idiom a census-shaped suite carries: the probe below greps it, {@link censusWalksOf} re-tests it. */
const CENSUS_ENUMERATION_IDIOM = "ls-files|readdirSync|globSync";

/** One coarse probe, exported so a test asserts the real argv. Each hit is then checked for
 *  executable enumeration and its scope; the probe's raw token match never admits a candidate. */
export const CENSUS_DISCOVERY_PROBE_ARGV: readonly string[] = [
  "grep",
  // W1-T3021 — `--untracked`, or this probe is blind LOCALLY to the one file a PR is adding.
  //
  // `git grep` searches TRACKED content only. A census-shaped suite that does not yet exist in the
  // index is therefore invisible to `censusPopulationDrift` on the author's machine and visible to
  // it in CI, where the tree is committed — so the drift guard reports a clean zero locally and
  // reds the PR that adds the suite. MEASURED: that is exactly how #4380 failed all four ci-shards
  // on `undisclosed census-shaped file(s): test/rule-citation-gate-engine-portable.test.ts` after a
  // local run of the same guard printed clean.
  //
  // COSTS NOTHING IN CI, WHICH IS WHY IT IS SAFE: a CI checkout has no untracked files, so the
  // discovered set there is byte-identical with and without this flag. It changes only what an
  // author sees before committing.
  //
  // `--exclude-standard` IS NOT NEEDED AND MUST NOT BE ADDED: `git grep --untracked` already
  // honours .gitignore (verified against git 2.39.5 and 2.54.0 — an ignored census-shaped fixture
  // is NOT returned), so scratch files cannot enter the population.
  "--untracked",
  "-lE",
  CENSUS_ENUMERATION_IDIOM,
  "--",
  "test/*.test.ts",
];

/** THE RECOGNIZER (W1-T2523's own, extracted so the drift guard reuses it rather than growing a
 *  second copy — ONE CENSUS PREDICATE, NEVER TWO; widened by W1-T2809). Every `test/*.test.ts`
 *  executing a tracked-file listing or directory/glob walk over a repository corpus is a candidate;
 *  an unreadable hit is KEPT. */
export function discoverCensusCandidates(
  repoRoot: string,
  spawn: PreflightSpawn,
  readFile: (path: string) => string,
): CensusCandidate[] {
  const res = spawn("git", [...CENSUS_DISCOVERY_PROBE_ARGV], { cwd: repoRoot });
  const hits = (res.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
  const out: CensusCandidate[] = [];
  for (const testFile of hits) {
    let text: string;
    try {
      text = readFile(testFile);
    } catch {
      // unreadable: kept in, not ruled out, and tagged with the gated idiom — pre-W1-T2809 behaviour exactly.
      out.push({ testFile, idiom: "ls-files", walks: ["src/"] });
      continue;
    }
    const calls = censusExecutableWalks(text);
    const idiom: CensusEnumerationIdiom = calls.some((call) => call.idiom === "ls-files") ? "ls-files" : "dir-walk";
    const walks = [...new Set(calls.flatMap((call) => call.walks))].sort();
    if (walks.length === 0) continue;
    out.push({ testFile, idiom, walks });
  }
  return out;
}

/** The `ls-files` PROJECTION of {@link discoverCensusCandidates} — the population
 *  {@link censusPopulationDrift} gates on. INVARIANT: the GATE is not widened with the REPORT.
 *  The guard requires every discovered file to carry an entry, and MEASURED the dir-walk idiom
 *  adds 83 with none. Why: docs/forensics/ci-parity.md (W1-T2809). */
function discoverSrcFilteredLsFilesCallers(
  repoRoot: string,
  spawn: PreflightSpawn,
  readFile: (path: string) => string,
): string[] {
  return discoverCensusCandidates(repoRoot, spawn, readFile)
    .filter((c) => c.idiom === "ls-files" && c.walks.some((walk) => walk.startsWith("src/") || walk === "src/"))
    .map((c) => c.testFile);
}

export interface CensusPopulationDriftReport {
  /** A census-shaped file with no {@link CENSUS_POPULATION} entry — the drift this exists to catch. */
  readonly unknown: readonly string[];
  /** An entry the recognizer no longer discovers. Corrected by editing the population, never left stale. */
  readonly stale: readonly string[];
}

/** THE DRIFT GUARD — a census of the census. Re-runs the SAME recognizer against the real tree
 *  and diffs it against {@link CENSUS_POPULATION}. Approximate, and says so: a suite reachable by
 *  a means this recognizer does not model is invisible to it. */
export function censusPopulationDrift(
  repoRoot: string,
  spawn: PreflightSpawn,
  readFile: (path: string) => string = (path) => readFileSync(join(repoRoot, path), "utf8"),
  resolvePath: typeof resolveTestPath = resolveTestPath,
): CensusPopulationDriftReport {
  const discovered = new Set(discoverSrcFilteredLsFilesCallers(repoRoot, spawn, readFile));
  const known = new Set(CENSUS_POPULATION.map((m) => {
    const resolved = resolvePath(m.testFile, { root: repoRoot });
    return "path" in resolved ? resolved.path : m.testFile;
  }));
  const unknown = [...discovered].filter((f) => !known.has(f)).sort();
  const stale = [...known].filter((f) => !discovered.has(f)).sort();
  return { unknown, stale };
}

export interface FastGateStep {
  job: string;
  script: string;
  reason: string;
  /** A small repository-local runner that is not a package.json npm script. */
  runner?: "rule-checks" | "census-precheck";
  boundMs?: number;
  /** Retain bounded stdout on PASS. Only evidence-producing signals may opt in. */
  retainSuccessOutput?: boolean;
  /** W1-T2653: remedy paths prescribed by this enforcing `job` (which may differ from local
   * `script`), paired here with its reason rather than hand-listed in the scope guard (design i).
   * Only remedyFilesForFailingChecks reads them; grant scope solely for THIS job's current failure,
   * never unconditionally (design ii). */
  remedyFiles?: readonly string[];
  /** W1-T3702: runPreflightFast skips (ok:true) when this repo-relative directory is absent,
   * BEFORE checking scriptNames. E.g. site/console repos without plan/ have nothing to lint
   * (design iv); undefined retains normal execution. */
  skipWhenAbsent?: string;
  /** W1-T12511: the ci.yml job KEY that runs this same check on every pull request, read from ci.yml per step and
   * never set on a guess. Absent: no such job exists, and the author static step keeps the step. */
  ciJob?: string;
  /** W1-T12511: the check-run name ci-gate.yml requires for it: the `ciJob` step's `id:`, or the job that aggregates it. */
  ciCheck?: string;
}

export const FAST_GATE_STEPS: FastGateStep[] = [
  {
    job: "rule-checks",
    ciJob: "commitlint",
    ciCheck: "rule-checks",
    script: "rule-checks:population",
    runner: "rule-checks",
    reason:
      "same-class — the tree-derived census and ratchet suites run in the early CI job and local preflight, before coverage can hide a deterministic red",
  },
  {
    job: "cli-reference",
    script: "cli-reference:check",
    reason: "required-core — absent from lib/ci-parity.ts and from every workflow file until this task; blocked #1352 (design iv)",
  },
  {
    job: "claims",
    ciJob: "commitlint",
    ciCheck: "claims",
    script: "claims",
    reason: "required-core — already a --ci-parity entry but unreachable without shelling test:ci; blocked #1352 twice in one sitting (design iv)",
  },
  {
    job: "learnings-budget-ratchet",
    ciJob: "commitlint",
    ciCheck: "learnings-budget-ratchet",
    script: "learnings-budget-ratchet",
    reason: "same-class — deterministic npm-script gate ci.yml's learnings-budget-ratchet job runs unconditionally, measured 0.16s",
  },
  {
    job: "jscpd",
    ciJob: "commitlint",
    ciCheck: "jscpd-gate",
    script: "jscpd",
    reason: "same-class — deterministic npm-script gate ci.yml's jscpd-gate job runs unconditionally, measured 0.17s",
  },
  {
    job: "comment-load-ratchet",
    ciJob: "commitlint",
    ciCheck: "comment-load-ratchet",
    script: "comment-load-signal",
    reason:
      "same-class — a deterministic, offline npm-script gate ci.yml's comment-load-ratchet job runs unconditionally. It " +
      "reads the tracked tree plus a local merge-base diff (git ls-files / merge-base / diff; never the network, never " +
      "node --test) and refuses a file whose comment-line count grew past scripts/comment-load-baseline.json or an added " +
      "comment block over 40 lines. Run locally it also records a shrink DOWN into that baseline, which is where an author " +
      "wants that edit made — see docs/comment-standard.md",
    remedyFiles: ["scripts/comment-load-baseline.json"],
  },
  {
    job: "depcruise",
    ciJob: "commitlint",
    ciCheck: "depcruise",
    script: "depcruise",
    reason: "same-class — deterministic npm-script gate ci.yml's depcruise job runs unconditionally, measured 0.48s",
  },
  {
    job: "api-client-drift",
    ciJob: "commitlint",
    ciCheck: "api-client-drift",
    script: "api-client:check",
    reason: "same-class — deterministic npm-script gate ci.yml's api-client-drift job runs unconditionally, measured 0.17s",
  },
  {
    job: "no-hand-rolled-fetch",
    ciJob: "commitlint",
    ciCheck: "no-hand-rolled-fetch",
    script: "no-hand-rolled-fetch:check",
    reason: "same-class — deterministic npm-script gate ci.yml's no-hand-rolled-fetch job runs unconditionally, measured 0.14s",
  },
  {
    job: "source-size",
    ciJob: "commitlint",
    ciCheck: "source-size",
    script: "source-size-signal",
    retainSuccessOutput: true,
    reason:
      "same-class (W1-T2488/W1-T2734) — a deterministic npm-script signal: refreshes origin/main, measures only changed " +
      "src/**/*.ts files from the merge base to HEAD, and publishes human plus schema-versioned JSON hotspot evidence. " +
      "Positive growth remains PASS because line count is a review-risk signal rather than a correctness verdict; only an " +
      "unreadable base or failed measurement refuses the step. The historical shared baseline is not read or written. " +
      "W1-T3140: deliberately no `remedyFiles` — a red here means the base was unreadable or the measurement failed, " +
      "neither of which a baseline edit can repair, so this step must never enter the recordable-ratchet auto-repair rung. " +
      "The absence is a decision, not an omission",
  },
  {
    job: "prompt-surface-gate",
    ciJob: "commitlint",
    ciCheck: "prompt-surface-gate",
    script: "prompt-surface-gate",
    reason: "same-class — runs the hosted prompt evidence check locally against the merge-base diff",
  },
  {
    job: "lint-plan",
    ciJob: "commitlint",
    ciCheck: "lint-plan",
    script: "lint-plan:fast",
    skipWhenAbsent: "plan",
    reason:
      "same-class (W1-T3702) — a plan/tasks.d/*.yaml filing is this repository's commonest PR shape, and " +
      "ci.yml's required lint-plan job (npm run --silent lint-plan -- --base HEAD^1) was the ONLY gate that " +
      "judges it, reachable only after a full CI round. `lint-plan:fast` (package.json) bakes `--base " +
      "origin/main` — the same diff scope HEAD^1 resolves to on a PR branch — onto the already-shipped " +
      "offline entrypoint (scripts/lint-plan-offline.mjs, deps.offline: true), so this step reads only the " +
      "plan and the merge-base diff and never the network, measured ~12s cold (tsx loading src/run-task.ts, " +
      "the same cold start `claims` above already pays at ~18s). `skipWhenAbsent: \"plan\"` lets a checkout " +
      "with no plan/ directory (the site/console repos this same table also runs in) skip rather than fail " +
      "— a missing input is not that checkout's defect (design note iv). Deliberately no `remedyFiles`: a " +
      "lint-plan violation's remedy is the offending task's own shard, never one fixed baseline path",
  },
  {
    job: "self-path-proof",
    script: "census:self-path-proof",
    skipWhenAbsent: "plan/tasks.d",
    reason:
      "same-class as lint-plan above — a PLAN-SHAPED gate a plan-only PR can fail, which CI reached only " +
      "after a full instrumented shard. `test/a-shards-proof-cannot-target-its-own-file.test.ts` ratchets each " +
      "shard's self-path proof count against scripts/self-path-proof-baseline.json. It blocked #6596 on " +
      "2026-09-22 (a shard taken from its baseline of 5 to 8), caught as ci-shard (2/4) FAILURE, when the same " +
      "script runs locally in ~1s. NOT A CENSUS-CLASS MEMBER, AND THAT IS DELIBERATE: the suite enumerates " +
      "with readdirSync, so discoverCensusCandidates classes it `dir-walk`, and W1-T2809 defers the whole " +
      "dir-walk class (~84 suites, measured) to its own filing — putting it in CENSUS_POPULATION would make " +
      "censusPopulationDrift report it `stale`. So it carries NO `boundMs` (the census class is keyed on " +
      "boundMs) and sits beside lint-plan, its plan-shaped sibling. The day the dir-walk deferral is resolved " +
      "and this suite is admitted as a census member, test/the-fast-gate-runs-the-self-path-proof-ratchet " +
      "refuses the resulting double entry. Deliberately no `remedyFiles`: this ratchet's remedy is fewer " +
      "self-path proofs in the offending shard, never a raise of the grandfather baseline",
  },
  // W1-T2643: the four census entries are no longer hand-written here — they are
  // CENSUS_ADMITTED_MEMBERS's own projection (see CENSUS_POPULATION above). Editing a census
  // suite's admission means editing CENSUS_POPULATION, never this array directly.
  ...CENSUS_FAST_GATE_STEPS,
  {
    job: "worker-branch-shape",
    script: "worker-branch-shape:check",
    reason:
      "same-class (W1-T2491) — a deterministic, offline, sub-second gate structurally identical to claims/jscpd/depcruise: a " +
      "plain local git+fs read (never node --test, never a network call) that refuses a branch claiming a task (by an anchored " +
      "Remudero-Task trailer, or by filing a plan/tasks.d/ shard) whose head ref does not carry the run-<taskId>-<epochMs> shape " +
      "seven modules read for dispatch visibility and merge credit (scripts/worker-branch-shape.mjs)",
  },
  {
    job: "census-precheck",
    script: "census-precheck",
    runner: "census-precheck",
    reason:
      "same-class (W1-T6435) — the census precheck hooks/pre-push runs (node scripts/census-precheck.mjs --base origin/main). " +
      "Nothing installs that hook in an operator or agent clone, so a hand-built PR passed this preflight and reddened a census " +
      "in CI (#10108: host-capability-fixtures). Exit 2 is the precheck's own 'could not measure'; the hook does not block on " +
      "it and neither does this step, but it is named UNMEASURED in the detail, never a silent pass. Deliberately no `boundMs` " +
      "(it spawns bounded suite children and a merge-base worktree, so it stays out of the census-class cost median) and no " +
      "`remedyFiles` (its remedy is the offending change, never a baseline file)",
  },
];

/** W1-T12511 — one check the author path leaves to hosted CI: its local name, the ci.yml job KEY that runs it on
 *  every pull request, and the required check-run name it reports under. */
export interface LeftToCi {
  job: string;
  ciJob: string;
  ciCheck: string;
}

/** W1-T12511 — what the author census step (counts only) leaves to CI. The census suites are rule suites the
 *  light-gates `rule-checks` step runs, or tracked `test/**` suites the ci shards (non-source diffs) and the
 *  coverage shards (source diffs) run; test/instrument-surface-completeness.test.ts is one of the latter. */
export const AUTHOR_CENSUS_LEFT_TO_CI: readonly LeftToCi[] = [
  { job: "census-precheck:census-suites", ciJob: "commitlint", ciCheck: "rule-checks" },
  { job: "census-precheck:census-suites", ciJob: "ci", ciCheck: "ci" },
  { job: "census-precheck:census-suites", ciJob: "coverage-ratchet", ciCheck: "coverage-ratchet" },
  { job: "census-precheck:instrument-surface", ciJob: "ci", ciCheck: "ci" },
  { job: "census-precheck:instrument-surface", ciJob: "coverage-ratchet", ciCheck: "coverage-ratchet" },
];

const PULL_REQUEST_BINDINGS: Readonly<Record<string, string | boolean>> = {
  "github.event_name": "pull_request", "always()": true, "success()": true, "cancelled()": false, "failure()": false,
  true: true, false: false,
};

/** W1-T12511 — whether a job-level `if:` can never skip its job on a pull request. It is evaluated with the event
 *  bound to pull_request, always()/success() true and cancelled()/failure() false; any other context, a
 *  non-boolean result or text it cannot read counts as able to skip. */
export function jobIfRunsOnPullRequest(condition: unknown): boolean {
  if (condition === undefined || condition === true) return true;
  if (typeof condition !== "string") return false;
  const tokens = condition.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").match(/'[^']*'|&&|\|\||[=!]=|[A-Za-z_][\w.-]*\(\)|[!()]|[^\s!()&|=']+/g) ?? [];
  let at = 0;
  let unreadable = false;
  const fail = (): boolean => { unreadable = true; return false; };
  const take = (want?: string): string | undefined => (tokens[at] !== undefined && (want === undefined || tokens[at] === want) ? tokens[at++] : undefined);
  const bool = (value: string | boolean): boolean => (typeof value === "boolean" ? value : fail());
  const atom = (): string | boolean => {
    const token = take();
    if (token === undefined) return fail();
    if (token === "(") {
      const inner = or();
      return take(")") === undefined ? fail() : inner;
    }
    if (token.startsWith("'")) return token.slice(1, -1);
    return Object.hasOwn(PULL_REQUEST_BINDINGS, token) ? PULL_REQUEST_BINDINGS[token]! : fail();
  };
  const compare = (): string | boolean => {
    const left = atom();
    const op = tokens[at] === "==" || tokens[at] === "!=" ? take() : undefined;
    return op === undefined ? left : (left === atom()) === (op === "==");
  };
  const unary = (): boolean => (take("!") !== undefined ? !unary() : bool(compare()));
  const and = (): boolean => {
    let value = unary();
    while (take("&&") !== undefined) value = unary() && value;
    return value;
  };
  function or(): boolean {
    let value = and();
    while (take("||") !== undefined) value = and() || value;
    return value;
  }
  const result = or();
  return !unreadable && at === tokens.length && result;
}

/** The ci.yml jobs and ci-gate.yml's REQUIRED check names the author split is confirmed against. */
export interface AuthorCiContract {
  jobs: Record<string, unknown>;
  required: string[];
  unreadable?: string;
}

function requiredChecksIn(node: unknown): string[] | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  for (const [key, value] of Object.entries(node)) {
    if (key === "REQUIRED" && typeof value === "string") return JSON.parse(value) as string[];
    const found = requiredChecksIn(value);
    if (found) return found;
  }
  return undefined;
}

/** Read the contract from `repoRoot`'s workflows. An unreadable file confirms nothing, so every step stays local. */
export function readAuthorCiContract(repoRoot: string): AuthorCiContract {
  try {
    const ci = parseYaml(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8")) as { jobs?: Record<string, unknown> } | null;
    const required = requiredChecksIn(parseYaml(readFileSync(join(repoRoot, ".github/workflows/ci-gate.yml"), "utf8")));
    const jobs = ci === null || typeof ci !== "object" ? undefined : ci.jobs;
    if (jobs === undefined || required === undefined) return { jobs: {}, required: [], unreadable: "ci.yml jobs or ci-gate.yml REQUIRED not found" };
    return { jobs, required };
  } catch (error) {
    return { jobs: {}, required: [], unreadable: String((error as Error)?.message ?? error) };
  }
}

type CiJobDoc = { name?: unknown; if?: unknown; needs?: unknown; steps?: { id?: unknown }[] };

/** W1-T12511 — why `row`'s ci.yml job does not answer for it on every pull request, or undefined when it does. */
export function ciJobRefusal(row: { ciJob: string; ciCheck?: string }, contract: AuthorCiContract): string | undefined {
  const jobs = contract.jobs as Record<string, CiJobDoc | undefined>;
  const job = jobs[row.ciJob];
  if (!job) return `ci.yml has no job ${row.ciJob}${contract.unreadable ? ` (${contract.unreadable})` : ""}`;
  if (!jobIfRunsOnPullRequest(job.if)) return `ci.yml job ${row.ciJob} has a job-level if: that can skip it on a pull request (${String(job.if)})`;
  if (row.ciCheck === undefined) return `${row.ciJob} names no ciCheck`;
  if (!contract.required.includes(row.ciCheck)) return `${row.ciCheck} is not a required check in ci-gate.yml`;
  const posts = job.name === row.ciCheck || (Array.isArray(job.steps) && job.steps.some((step) => step?.id === row.ciCheck)) ||
    Object.values(jobs).some((other) => other !== undefined && other.name === row.ciCheck && [other.needs].flat().includes(row.ciJob) && jobIfRunsOnPullRequest(other.if));
  return posts ? undefined : `ci.yml job ${row.ciJob} reports no check named ${row.ciCheck}`;
}

/** W1-T12511 — the author path's split: the fast-gate steps its static step still runs, what it leaves to CI and
 *  where, whether its census step may run counts only, and each `ciJob` it could not confirm (kept local). */
export interface AuthorCiSplit {
  staticSteps: FastGateStep[];
  leftToCi: LeftToCi[];
  censusCountsOnly: boolean;
  kept: { job: string; reason: string }[];
}

export function authorCiSplit(contract: AuthorCiContract, steps: readonly FastGateStep[] = FAST_GATE_STEPS,
  censusRows: readonly LeftToCi[] = AUTHOR_CENSUS_LEFT_TO_CI): AuthorCiSplit {
  const kept: AuthorCiSplit["kept"] = [];
  const staticSteps: FastGateStep[] = [];
  const leftToCi: LeftToCi[] = [];
  for (const step of steps) {
    const refusal = step.ciJob === undefined ? "no ciJob" : ciJobRefusal({ ciJob: step.ciJob, ciCheck: step.ciCheck }, contract);
    if (refusal === undefined) leftToCi.push({ job: step.job, ciJob: step.ciJob!, ciCheck: step.ciCheck! });
    else {
      staticSteps.push(step);
      if (step.ciJob !== undefined) kept.push({ job: step.job, reason: refusal });
    }
  }
  const censusRefusals = censusRows.map((row) => ({ job: row.job, reason: ciJobRefusal(row, contract) }))
    .filter((r): r is { job: string; reason: string } => r.reason !== undefined);
  kept.push(...censusRefusals);
  const censusCountsOnly = censusRefusals.length === 0;
  return { staticSteps, leftToCi: [...leftToCi, ...(censusCountsOnly ? censusRows : [])], censusCountsOnly, kept };
}

/** Pair a remedy path with its declaring job so the fix prompt names both (W1-T2653 design iii). */
export interface RemedyFileForGate {
  path: string;
  job: string;
}

/** W1-T2653: derive remedies only for CURRENTLY FAILING jobs from FAST_GATE_STEPS (design i/ii).
 * Unrelated failures grant no scope. Return sorted, deduplicated (path, job) pairs for
 * fixRungScopeStandDownReason's paths and renderFixPrompt's GATE REMEDY clause.
 * Pure: injected steps replace the default table without mutating module state. */
export function remedyFilesForFailingChecks(
  failingCheckNames: readonly string[],
  steps: readonly FastGateStep[] = FAST_GATE_STEPS,
): RemedyFileForGate[] {
  const failing = new Set(failingCheckNames);
  const seen = new Set<string>();
  const out: RemedyFileForGate[] = [];
  for (const step of steps) {
    if (!failing.has(step.job) || !step.remedyFiles) continue;
    for (const path of step.remedyFiles) {
      // Escape the NUL: a raw byte makes grep skip this file (CLAUDE.md (b), test/no-raw-nul.test.ts).
      const key = `${step.job}\u0000${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path, job: step.job });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.job.localeCompare(b.job));
}

// W1-T2523: census membership is REPORT ONLY, never a gate/verdict or completeness claim.
// TRAP: git grep -l <symbol> misses suites naming only populations (CLAUDE.md (j)); unrecognized
// coverage remains in unknownCoverage. Evidence: docs/forensics/ci-parity.md.

/** One recognised census suite; `walks` is the set of tracked-tree prefixes its own sweep is scoped to. */
interface KnownCensusSuite {
  readonly job: string;
  readonly testFile: string;
  readonly walks: readonly string[];
}

/** W1-T2969: registry censuses pin command names, policy keys or source-text reads; caller sweeps
 * missed three of four failures (#4283/#4290). Membership grants no fast-gate admission:
 * that requires a measured COST decision. */
const REGISTRY_CENSUS_SUITES: readonly KnownCensusSuite[] = [
  {
    // A fixed list of verb names plus two exact counts; adding a COMMANDS verb moves all three.
    job: "command-registry-census",
    testFile: "test/help-renders-a-summary-not-a-paragraph.test.ts",
    walks: ["src/run-task.ts"],
  },
  {
    // Every COMMANDS verb must map to a console route or a stated cli-only reason (`classifyVerbs`).
    job: "console-parity-ratchet",
    testFile: "test/console-parity-ratchet.test.ts",
    walks: ["src/run-task.ts"],
  },
  {
    // `expectedTopLevelKeys` pins the section set, `NET_NEW` the fields with no source literal to
    // lift from. A new policy row moves both.
    job: "policy-surface-census",
    testFile: "test/policy.test.ts",
    walks: ["src/lib/policy.ts", "plan/policy.yaml"],
  },
  {
    // W1-T2905 ratchets the per-file count of source-text reads in tests, and ANY added test file
    // can trip it — so the whole prefix joins, never one path.
    job: "source-text-census",
    testFile: "test/source-text-assertion-census.test.ts",
    walks: ["test/"],
  },
  {
    // Both fixture-copy suites import their test/ walk from scripts/fixture-copy-census.mjs.
    job: "fixture-copy-census",
    testFile: "test/fixture-copy-census.test.ts",
    walks: ["test/"],
  },
  {
    job: "fixture-copy-builder-census",
    testFile: "test/rules/a-generic-or-async-fixture-builder-is-counted-by-the-fixture-copy-census.test.ts",
    walks: ["test/"],
  },
  {
    // CLAUDE.md's OWN worked example for item (j) — "#2639 added one seamed policy read and reddened
    // test/config-reader-seams.test.ts ... that references nothing it touched." It walks src/ and
    // pins an EXACT count of unredirectable policy reads, so any file gaining one moves it; measured
    // a fifth time when W1-T2971's fourth cadence hook builder took it 25 -> 26.
    job: "config-reader-seams-census",
    testFile: "test/config-reader-seams.test.ts",
    walks: ["src/"],
  },
];

export const KNOWN_CENSUS_SUITES: readonly KnownCensusSuite[] = CENSUS_ADMITTED_MEMBERS.map((m) => ({
  job: m.job,
  testFile: m.testFile,
  walks: m.walks ?? [],
}));

/** The members of `population` a changed path can join, whatever their verdict: each one that names the folders it walks. */
export function walkedPopulationSuites(population: readonly CensusPopulationMember[]): readonly KnownCensusSuite[] {
  return population.flatMap((m) => (m.walks && m.walks.length > 0 ? [{ job: m.job, testFile: m.testFile, walks: m.walks }] : []));
}

/** Membership is wider than KNOWN_CENSUS_SUITES's admitted/verdict projection. Keep them separate:
 * unioning them would remove config-reader-seams from unknownCoverage without a verdict row,
 * violating W1-T2809 and W1-T2523. */
export const CENSUS_MEMBERSHIP_SUITES: readonly KnownCensusSuite[] = [
  ...walkedPopulationSuites(CENSUS_POPULATION),
  ...REGISTRY_CENSUS_SUITES,
];

/** W1-T9708 — the prefixes `testFile` walks as a census, or [] when it walks none: its
 *  {@link CENSUS_MEMBERSHIP_SUITES} row's, else the candidate recognizer's, as `rmd census-membership` reports. */
export function censusWalksOf(testFile: string, text: string | undefined): readonly string[] {
  const modelled = CENSUS_MEMBERSHIP_SUITES.find((s) => s.testFile === testFile);
  if (modelled !== undefined) return modelled.walks;
  return text !== undefined && new RegExp(CENSUS_ENUMERATION_IDIOM).test(text) ? censusCandidateWalks(text) : [];
}

/** A changed path and the job names it enters — `suites` is `[]` when it joins none, never omitted. */
export interface CensusMembershipEntry {
  readonly path: string;
  readonly suites: readonly string[];
}

/** Pure, non-blocking output: no `ok`, no verdict — a report a caller prints, never a gate.
 *  `unknownCoverage` names every re-derived caller {@link KNOWN_CENSUS_SUITES} does not carry,
 *  because this cannot say which prefixes an unrecognised suite walks and will not guess. */
export interface CensusMembershipReport {
  readonly entries: readonly CensusMembershipEntry[];
  readonly unknownCoverage: readonly string[];
  readonly candidateCoverage: readonly CensusCandidate[];
}

/** PURE core: membership by prefix match against {@link CENSUS_MEMBERSHIP_SUITES}. No git, filesystem or spawn. */
export function censusSuiteMembership(
  changedPaths: readonly string[],
  srcFilteredCallers: readonly string[],
  candidates: readonly CensusCandidate[] = [],
): CensusMembershipReport {
  // TWO QUESTIONS, TWO SETS (W1-T2969) — see CENSUS_MEMBERSHIP_SUITES for why they cannot be one.
  const knownTestFiles = new Set(KNOWN_CENSUS_SUITES.map((s) => s.testFile));
  const modelledTestFiles = new Set(CENSUS_MEMBERSHIP_SUITES.map((s) => s.testFile));
  const unknownCoverage = [...new Set(srcFilteredCallers.filter((f) => !knownTestFiles.has(f)))].sort();
  const candidateCoverage = candidates
    .filter((c) => !modelledTestFiles.has(c.testFile))
    .filter((c, index, all) => all.findIndex((other) => other.testFile === c.testFile) === index)
    .sort((a, b) => a.testFile.localeCompare(b.testFile));
  const entries = changedPaths.map((path) => ({
    path,
    suites: CENSUS_MEMBERSHIP_SUITES.filter((s) => s.walks.some((prefix) => path.startsWith(prefix))).map((s) => s.job),
  }));
  return { entries, unknownCoverage, candidateCoverage };
}

/** The impure edge: runs the probe through the injected {@link PreflightSpawn}, reads each hit's
 *  text through the injectable `readFile`, then hands the result to {@link censusSuiteMembership}.
 *  A `git grep` matching nothing exits 1 — git's documented "no match" — and reads as zero
 *  callers, never thrown. */
export function censusSuiteMembershipFor(
  changedPaths: readonly string[],
  repoRoot: string,
  spawn: PreflightSpawn,
  readFile: (path: string) => string = (path) => readFileSync(join(repoRoot, path), "utf8"),
): CensusMembershipReport {
  // W1-T2809 — THE WIDENED SET, not the `ls-files` projection. This report's contract is that a
  // suite it cannot place is NAMED rather than omitted, so the honest input is every candidate
  // either idiom finds.
  const candidates = discoverCensusCandidates(repoRoot, spawn, readFile);
  const srcFilteredCallers = candidates.map((c) => c.testFile);
  return censusSuiteMembership(changedPaths, srcFilteredCallers, candidates);
}

// ── W1-T3215: THE CALLER SWEEP MUST WALK PAST ONE HOP ──────────────────────────────────────────
//
// TRAP: CLAUDE.md's mandated sweep is `git grep -l <symbol>` over test/ — ONE hop from the changed
// symbol to the suites naming it BY NAME. MEASURED 2026-09-08 on #4722: that sweep, run on a diff
// changing only `prewarmBoardGithub`'s body, names four suites, all green. CI reddened a FIFTH,
// test/serve-prewarm-clientgate.test.ts, which names ZERO occurrences of `prewarmBoardGithub` — it
// drives `gatePrewarmOnClients`, the only src/ function that calls `prewarmBoardGithub`, and that
// suite has 22 matches on THAT name. One more hop — symbol -> its in-file caller -> the suites
// naming the caller — would have named it.
//
// INVARIANT — NEVER A GATE, same as {@link censusSuiteMembership} above: report-only, no `ok`,
// nothing wireable into a refusal. And bounded to exactly the hop the measured failure needed:
// MEASURED on this same #4722 diff, the one-hop sweep above finds 4 suites, this closure finds 6
// (adding exactly `test/serve-prewarm-clientgate.test.ts` and `test/task-card.test.ts`, both
// genuine `gatePrewarmOnClients` callers), and the whole-file fallback the task rationale rejects
// finds 76 — so this stays two orders of magnitude under the fallback while still repairing the
// miss. An UNBOUNDED walk (callers of callers of callers...) is that "reach most of the tree"
// failure; this stops at exactly one hop past the changed symbol, which is the whole gap the
// mandated sweep had.
// Why: same class as CLAUDE.md hazard (j) — a suite the sweep is structurally blind to — one hop
// further out than a census suite's zero-symbol blindness.

/** One changed symbol and what this walk found for it: `callers` are the `src/` functions whose
 *  body references the symbol — the hop the mandated `git grep -l <symbol>` sweep cannot take —
 *  and `suites` unions the suites naming the symbol directly with the suites naming any of those
 *  callers. `suites` is `[]` when the walk reaches nothing, never omitted. */
export interface CallerReachableEntry {
  readonly symbol: string;
  readonly callers: readonly string[];
  readonly suites: readonly string[];
}

/** Pure, non-blocking output: no `ok`, no verdict — a report a caller prints or runs, never a gate. */
export interface CallerReachableSuitesReport {
  readonly entries: readonly CallerReachableEntry[];
  /** Every suite reached, across every changed symbol, deduplicated and sorted — the list a caller
   *  actually runs. `[]` for an empty `changedSymbols` input: the empty set is never widened into
   *  "every suite". */
  readonly suites: readonly string[];
}

/** A `git grep` hit whose line is prose ABOUT the symbol — `{@link foo}` and its kin — never
 *  counts as a call site: counting it re-admits a false caller. MEASURED: an interface field's own
 *  doc comment, scanned back past the interface (which neither def regex below matches), misattributed
 *  to an unrelated preceding top-level `const`. Filtering the comment line out removes the false
 *  caller entirely rather than papering over it with a third def regex. */
function isCommentLine(line: string): boolean {
  const t = line.trimStart();
  return t.startsWith("*") || t.startsWith("//") || t.startsWith("/*");
}

/** `\`, `.`, `*`, `+`, `?`, `(`, `)`, `[`, `]`, `{`, `}`, `|`, `^`, `$` all need escaping to embed
 *  an arbitrary identifier inside a `RegExp` literally — a bare `$` (legal in a JS identifier) is
 *  the one this repo actually hits, and unescaped it silently turns into an end-of-input anchor. */
function escapeForRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A hit line counts as a CALL only when the symbol is immediately followed by `(` (optional
 *  whitespace between): `prewarmBoardGithub(github, refreshMs)` is a call, `prewarmBoardGithub's
 *  body` and `{@link prewarmBoardGithub}` are prose ABOUT it. MEASURED: without this, a COMMANDS
 *  registry `detail` string that merely NAMES a symbol in its own doc text — the same prose shape
 *  `git grep -l <symbol>` itself would be blind to reading as a call — resolved to `COMMANDS` as a
 *  false "caller" and pulled in every suite that ever mentions the command table, wiping out the
 *  bound this closure exists to hold. `isCommentLine` above catches the doc-comment shape; this
 *  catches the same prose landing inside an ordinary string literal instead. */
function isCallSite(content: string, symbol: string): boolean {
  return new RegExp(`\\b${escapeForRegExp(symbol)}\\s*\\(`).test(content);
}

/** The nearest UNINDENTED (module-top-level) function/const definition AT OR ABOVE `hitLine`
 *  (1-based, `git grep -n`'s own numbering) — the enclosing declaration whose body the hit sits
 *  inside, by this repo's own convention that only a top-level declaration starts in column 0. A
 *  nested closure (indented, e.g. the `const warm = ...` inside `prewarmBoardGithub`) is never
 *  mistaken for the owner, and the definition line itself resolves to its OWN name (the self-
 *  reference {@link srcCallersOf} then excludes). */
const TOP_LEVEL_FUNCTION_DEF = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/;
const TOP_LEVEL_CONST_DEF = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*[:=]/;

function enclosingTopLevelSymbol(lines: readonly string[], hitLine: number): string | undefined {
  for (let i = hitLine - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === undefined) continue;
    const m = TOP_LEVEL_FUNCTION_DEF.exec(line) ?? TOP_LEVEL_CONST_DEF.exec(line);
    if (m) return m[1];
  }
  return undefined;
}

/** Runs git in the checkout whose names are searched. */
function gitAt(repoRoot: string, spawn: PreflightSpawn, args: string[]): ReturnType<PreflightSpawn> {
  return spawn("git", args, { cwd: repoRoot });
}

/** The names one `git grep` may look for together: a match of one can never hide a match of another. git's `-w` ends a
 *  word at `$`, so a name holding one can overlap a plain name and is looked for alone. */
const PLAIN_NAME = /^\w+$/;

/** One `git grep -w -F` over `under`, for one name or for several. */
function searchTree(mode: string, names: readonly string[], under: string, repoRoot: string, spawn: PreflightSpawn): ReturnType<PreflightSpawn> {
  const patterns = names.length === 1 ? ["--", names[0]!] : names.flatMap((name) => ["-e", name]);
  return gitAt(repoRoot, spawn, ["grep", mode, "-w", "-F", ...patterns, "--", under]);
}

/** Every occurrence in `text` of a name of `names`, as git's `-w` finds it. */
function namesIn(text: string, names: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  for (const [word] of text.matchAll(/\w+/g)) if (names.has(word)) found.add(word);
  return found;
}

/**
 * From this many names on, one pass over the tracked files replaces the joined `git grep`: git tries every name on every
 * line. Measured on 60 real changes and their callers, a joined search takes 0.1 to 0.7 CPU s for up to 27 names and then
 * climbs with common names, to 15 s for 200. One pass takes 2 s for test/ and src/ together, whatever the number.
 */
export const ONE_PASS_FROM_NAMES = 25;

/** The files of one directory with their texts, for a search of `names` plain names; `undefined` when the caller is to ask git. */
type TreeTexts = (under: "src/" | "test/", names: number) => readonly [string, string][] | undefined;

/**
 * Each tracked file under src/ and test/ with its text, as `git grep` reads the working tree: no link, no deleted file and
 * no binary one (a NUL in the first 8,000 bytes). One sweep lists the files once and reads a directory once: for {@link ONE_PASS_FROM_NAMES} names, and then also for fewer, since
 * its texts are at hand. When git or a file did not answer, git is asked instead.
 */
function treeTexts(repoRoot: string, spawn: PreflightSpawn, readFile: (path: string) => string): TreeTexts {
  let listed: { paths: string[] | undefined } | undefined;
  const list = (): string[] | undefined => {
    const res = gitAt(repoRoot, spawn, ["ls-files", "-s", "-z", "--", "src/", "test/"]);
    if (res.status !== 0) return undefined;
    // An unmerged file is listed once for each side.
    return [...new Set((res.stdout ?? "").split("\0").filter((entry) => entry.startsWith("100")).map((entry) => entry.slice(entry.indexOf("\t") + 1)))];
  };
  const read = (under: string): [string, string][] | undefined => {
    listed ??= { paths: list() };
    if (listed.paths === undefined) return undefined;
    const texts: [string, string][] = [];
    for (const path of listed.paths) {
      if (!path.startsWith(under)) continue;
      try {
        const text = readFile(path);
        if (!text.slice(0, 8_000).includes("\0")) texts.push([path, text]);
      } catch (error) {
        // A deleted file names nothing, as for git. For any other failure the caller asks git, which reports it.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      }
    }
    return texts;
  };
  const kept = new Map<string, ReturnType<typeof read>>();
  return (under, names) => {
    if (!kept.has(under) && names >= ONE_PASS_FROM_NAMES) kept.set(under, read(under));
    return kept.get(under);
  };
}

/**
 * The files under test/ that name each of `names`: `git grep -l -w -F <name> -- test/`, the mandated one-hop sweep.
 * Two or more plain names are looked for by ONE child, because each child reads the whole tree: a change to 86 symbols
 * used to take 294 of them. A `git grep` matching nothing exits 1 — git's documented "no match" — and reads as no
 * suites, never thrown. A joined sweep that did not end that way is asked again name by name, so a child cut off by
 * its output bound never reads as a shorter list. From {@link ONE_PASS_FROM_NAMES} plain names on, one pass replaces it.
 */
function suitesNaming(names: readonly string[], repoRoot: string, spawn: PreflightSpawn, tree: TreeTexts): Map<string, Set<string>> {
  const suites = new Map<string, Set<string>>(names.map((name) => [name, new Set()]));
  let alone = [...suites.keys()];
  const plain = alone.filter((name) => PLAIN_NAME.test(name));
  const texts = tree("test/", plain.length);
  if (texts) {
    const wanted = new Set(plain);
    for (const [path, text] of texts) for (const name of namesIn(text, wanted)) suites.get(name)!.add(path);
    alone = alone.filter((name) => !wanted.has(name));
  } else if (plain.length > 1) {
    const res = searchTree("-o", plain, "test/", repoRoot, spawn);
    if (res.status === 0 || res.status === 1) {
      for (const hit of (res.stdout ?? "").split("\n")) {
        const at = hit.lastIndexOf(":");
        if (at > 0) suites.get(hit.slice(at + 1))?.add(hit.slice(0, at));
      }
      alone = alone.filter((name) => !PLAIN_NAME.test(name));
    }
  }
  for (const name of alone) {
    const res = searchTree("-l", [name], "test/", repoRoot, spawn);
    for (const file of (res.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean)) suites.get(name)!.add(file);
  }
  return suites;
}

/** Each hit of `git grep -n -w -F` for `names` under src/, by name. Joined and asked again as {@link suitesNaming} is. */
function srcHitsOf(names: readonly string[], repoRoot: string, spawn: PreflightSpawn, tree: TreeTexts): Map<string, string[]> {
  const hits = new Map<string, string[]>(names.map((name) => [name, []]));
  let alone = [...hits.keys()];
  const plain = new Set(alone.filter((name) => PLAIN_NAME.test(name)));
  const keep = (hit: string): void => {
    const content = SRC_HIT.exec(hit)?.[3];
    if (content !== undefined) for (const name of namesIn(content, plain)) hits.get(name)!.push(hit);
  };
  const texts = tree("src/", plain.size);
  if (texts) {
    for (const [path, text] of texts) text.split("\n").forEach((line, at) => { if (line !== "") keep(`${path}:${at + 1}:${line}`); });
    alone = alone.filter((name) => !plain.has(name));
  } else if (plain.size > 1) {
    const res = searchTree("-n", [...plain], "src/", repoRoot, spawn);
    if (res.status === 0 || res.status === 1) {
      for (const hit of (res.stdout ?? "").split("\n").filter(Boolean)) keep(hit);
      alone = alone.filter((name) => !plain.has(name));
    }
  }
  for (const name of alone) {
    const res = searchTree("-n", [name], "src/", repoRoot, spawn);
    hits.set(name, (res.stdout ?? "").split("\n").filter(Boolean));
  }
  return hits;
}

/** One `git grep -n` line: the path, the line number and the line. */
const SRC_HIT = /^(.+?):(\d+):(.*)$/;

/** THE ONE HOP THE MANDATED SWEEP DOES NOT TAKE: every `src/` function whose body CALLS `symbol`,
 *  found by walking every `git grep -n -w -F` hit that is an actual call site
 *  ({@link isCallSite}, never a comment mention — {@link isCommentLine}) back to its nearest
 *  top-level owner, excluding the symbol's own definition (self-reference). ENUMERATED FROM THE
 *  TREE, never a hand list: a caller added in the same commit is walked by the run that adds it,
 *  with no registry to edit. */
function srcCallersOf(
  symbol: string,
  hits: readonly string[],
  linesOf: (path: string) => readonly string[] | undefined,
): string[] {
  const byFile = new Map<string, number[]>();
  for (const hit of hits) {
    const m = SRC_HIT.exec(hit);
    if (!m) continue;
    const [, file, lineStr, content] = m;
    if (isCommentLine(content) || !isCallSite(content, symbol)) continue;
    const lines = byFile.get(file) ?? [];
    lines.push(Number(lineStr));
    byFile.set(file, lines);
  }
  const callers = new Set<string>();
  for (const [file, lineNums] of byFile) {
    const lines = linesOf(file);
    if (lines === undefined) continue; // unreadable: no owner can be attributed, same convention as discoverCensusCandidates
    for (const lineNum of lineNums) {
      const owner = enclosingTopLevelSymbol(lines, lineNum);
      if (owner && owner !== symbol) callers.add(owner);
    }
  }
  return [...callers].sort();
}

/**
 * W1-T3215 — THE SECOND HOP, BESIDE ITS FIRST. {@link censusSuiteMembership} above answers "which
 * population-walking suite does this diff join" for a suite the mandated `git grep -l <symbol>`
 * sweep cannot see because it names NO symbol at all; this answers the other half of the same gap
 * — a suite that names a symbol perfectly well, just not the CHANGED one, because it drives the
 * changed symbol's caller instead. An empty `changedSymbols` walks nothing (no `spawn` call at
 * all) and returns nothing, so the empty set is never widened into "every suite".
 *
 * PURE CONTRACT identical to {@link censusSuiteMembershipFor}: `spawn`/`readFile` injected, no
 * other I/O, `ok`-free, never wireable into a refusal.
 */
export function callerReachableSuites(
  changedSymbols: readonly string[],
  repoRoot: string,
  spawn: PreflightSpawn,
  readFile: (path: string) => string = (path) => readFileSync(join(repoRoot, path), "utf8"),
): CallerReachableSuitesReport {
  if (changedSymbols.length === 0) return { entries: [], suites: [] };
  const entries: CallerReachableEntry[] = [];
  const allSuites = new Set<string>();
  const read = new Map<string, readonly string[] | undefined>();
  const linesOf = (path: string): readonly string[] | undefined => {
    if (!read.has(path)) {
      try {
        read.set(path, readFile(path).split("\n"));
      } catch (error) {
        void error; // {@link srcCallersOf} skips a file it cannot read.
        read.set(path, undefined);
      }
    }
    return read.get(path);
  };
  const tree = treeTexts(repoRoot, spawn, readFile);
  const hits = srcHitsOf(changedSymbols, repoRoot, spawn, tree);
  const callersOf = new Map([...hits].map(([symbol, found]) => [symbol, srcCallersOf(symbol, found, linesOf)]));
  const direct = suitesNaming(changedSymbols, repoRoot, spawn, tree);
  const named = new Map([...suitesNaming([...callersOf.values()].flat().filter((name) => !direct.has(name)), repoRoot, spawn, tree), ...direct]);
  for (const symbol of changedSymbols) {
    const callers = callersOf.get(symbol)!;
    const suites = new Set([symbol, ...callers].flatMap((name) => [...named.get(name)!]));
    const sorted = [...suites].sort();
    entries.push({ symbol, callers, suites: sorted });
    for (const s of sorted) allSuites.add(s);
  }
  for (const s of suitesThroughHelpers(allSuites, new Set([...changedSymbols, ...[...callersOf.values()].flat()]), repoRoot, spawn, linesOf)) allSuites.add(s);
  return { entries, suites: [...allSuites].sort() };
}

const NAMED_SRC_IMPORT = /^import\s+(?!type\b)[^;]*?\{([^}]*)\}\s*from\s*["'][^"']*\bsrc\/[^"']*["']/gm;

/**
 * W1-T19385 — the suites that reach one of `names` only through a shared test helper: the helper imports the name from src/
 * and drives it, and its suites never say it. #24631 merged green on a short run while such a suite failed at its own head.
 * A name the helper merely mentions selects nothing. Neither does a helper that hands a whole module on (`export * from`):
 * a suite of such a helper says the name itself.
 */
function suitesThroughHelpers(hits: ReadonlySet<string>, names: ReadonlySet<string>, repoRoot: string, spawn: PreflightSpawn,
  linesOf: (path: string) => readonly string[] | undefined): string[] {
  const driving = [...hits].filter((path) => {
    if (!/^test\/helpers\/.*\.ts$/.test(path) || path.endsWith(".test.ts")) return false;
    const text = linesOf(path)?.join("\n") ?? "";
    return !/^export \* from/m.test(text) && [...text.matchAll(NAMED_SRC_IMPORT)].some(([, list]) =>
      list!.split(",").some((entry) => names.has(entry.trim().split(/\s+as\s+/)[0]!)));
  });
  if (driving.length === 0) return [];
  const res = gitAt(repoRoot, spawn, ["grep", "-l", "-F", ...driving.flatMap((path) => ["-e", `/${basename(path, ".ts")}.js`]), "--", "test/"]);
  return (res.stdout ?? "").split("\n").map((s) => s.trim()).filter((path) => path.endsWith(".test.ts"));
}

/** The `package.json` "scripts" key set, so a renamed script is told apart from a failing one (design vi). */
function fastGateScriptNames(repoRoot: string, packageJsonText?: string): Set<string> {
  const text = packageJsonText ?? readFileSync(join(repoRoot, "package.json"), "utf8");
  const pkg = JSON.parse(text) as { scripts?: Record<string, string> };
  return new Set(Object.keys(pkg.scripts ?? {}));
}

/** The `package.json` "name" of the repository {@link FAST_GATE_STEPS} describes. */
export const HARNESS_PACKAGE_NAME = "remudero";

/** The repo-relative runner file each `runner:` step executes. */
const FAST_GATE_RUNNER_FILES: Readonly<Record<NonNullable<FastGateStep["runner"]>, string>> = {
  "rule-checks": "scripts/list-rule-suites.mjs",
  "census-precheck": "scripts/census-precheck.mjs",
};

/**
 * W1-T8920 — is `repoRoot` a repository OTHER than the harness's own? The marker is the
 * `package.json` "name": a string that is not {@link HARNESS_PACKAGE_NAME}, in a tree that also lacks
 * `scripts/list-rule-suites.mjs`. A nameless package is treated as the harness (the
 * step table's strict reading, unchanged), so only a repo that positively names itself something
 * else gets the consumer treatment.
 */
function isConsumerRepo(repoRoot: string, packageJsonText?: string): boolean {
  // Unparseable text never reaches here: {@link fastGateScriptNames} has already thrown on it.
  const { name } = JSON.parse(packageJsonText ?? readFileSync(join(repoRoot, "package.json"), "utf8")) as { name?: unknown };
  if (typeof name !== "string" || name === HARNESS_PACKAGE_NAME) return false;
  return !existsSync(join(repoRoot, FAST_GATE_RUNNER_FILES["rule-checks"]));
}

/** W1-T11105 — the census-precheck counts unit a step log records, and the variable carrying the log to that script. */
export const CENSUS_COUNTS_STEP_JOB = "census-precheck:counts";
/** An environment variable, not a flag: the gate runs the worktree's own script, and an older tree rejects an unknown flag. */
export const CENSUS_COUNTS_LOG_ENV = "RMD_CENSUS_COUNTS_LOG";
/** The fast-gate jobs a light gate leaves out; its census counts come from {@link CENSUS_COUNTS_STEP_JOB} instead. */
export const LIGHT_GATE_SKIPPED_JOBS: readonly string[] = ["rule-checks", "census-precheck"];

/**
 * W1-T11105 — `rmd preflight --step-log <path>`: one JSON line per finished phase and fast-gate job, appended as each
 * finishes, so a gate killed at its backstop still leaves a record of what finished. A write failure is reported once
 * and stops the log; it never changes a verdict.
 */
export interface PreflightStepLog {
  path: string;
  plan(phases: readonly string[], fastJobs: readonly string[], lightSkipped?: readonly string[]): void;
  phase(name: string, value: unknown, ms: number): void;
  job(job: string, ok: boolean, ms: number): void;
  /** W1-T17901: a phase, step or job began or ended, so a killed gate names what it was in. */
  running(unit: string, now: boolean): void;
  /** W1-T17901: one test-slot log line; a wait for host memory and its end are kept, every other line is not. */
  slotLine(line: string): void;
}

export function createPreflightStepLog(path: string): PreflightStepLog {
  let broken = false;
  const write = (record: Record<string, unknown>) => {
    if (broken) return;
    try {
      appendFileSync(path, JSON.stringify(record) + "\n");
    } catch (e) {
      broken = true;
      console.error(`### step log NOT written to ${path}: ${String((e as Error)?.message ?? e)}`);
    }
  };
  return {
    path,
    plan: (phases, fastJobs, lightSkipped) => write({
      plan: { phases: [...phases], fast_jobs: [...fastJobs], ...(lightSkipped ? { light: true, skipped_jobs: [...lightSkipped] } : {}) },
    }),
    phase: (name, value, ms) => {
      const result = value as { ok?: unknown; steps?: unknown } | undefined;
      const steps = Array.isArray(result?.steps) ? (result.steps as Array<{ name?: unknown; ok?: unknown }>) : [];
      write({
        phase: name,
        ok: typeof result?.ok === "boolean" ? result.ok : null,
        ms: Math.round(ms),
        failed: steps.filter((step) => step?.ok === false).map((step) => String(step.name)),
      });
    },
    job: (job, ok, ms) => write({ job, ok, ms: Math.round(ms) }),
    running: (unit, now) => write({ [now ? "started" : "ended"]: unit, at: systemClock.now() }),
    slotLine: (line) => {
      const waiting = line.includes('"test_slot.static_waiting"');
      if (!waiting && !/"test_slot\.static_(?:admitted|wait_bound_exceeded|exceeds_host)"/.test(line)) return;
      const { label, headroomMiB, needMiB, holders } = JSON.parse(line) as Record<string, unknown>;
      write(waiting
        ? { memory_wait: { label, headroom_mib: headroomMiB, need_mib: needMiB, holders: Array.isArray(holders) ? holders.length : 0 }, at: systemClock.now() }
        : { memory_wait: null, at: systemClock.now() });
    },
  };
}

/** W1-T11105: the phases and fast-gate jobs one `rmd preflight` invocation runs, as its step log's first line names them. */
export function preflightStepLogPlan(rest: readonly string[], core: boolean): { phases: string[]; fastJobs: string[]; lightSkipped?: string[] } {
  const fastTier = core && !rest.includes("--no-fast");
  // W1-T11818: `--light` runs every fast job but LIGHT_GATE_SKIPPED_JOBS, and its plan says so.
  const light = fastTier && rest.includes("--light");
  const fullTiers = core ? ["--ci-parity", "--coverage", "--proofs"].filter((flag) => rest.includes(flag)).map((flag) => flag.slice(2)) : [];
  return {
    phases: ["default", ...(fastTier ? ["fast", "ci-checks", "fast-coverage"] : []), ...fullTiers],
    fastJobs: fastTier ? FAST_GATE_STEPS.map(({ job }) => job).filter((job) => !light || !LIGHT_GATE_SKIPPED_JOBS.includes(job)) : [],
    ...(light ? { lightSkipped: [...LIGHT_GATE_SKIPPED_JOBS] } : {}),
  };
}

export interface PreflightFastDeps {
  /** W1-T11105: each job's result is appended as it finishes; the census-precheck leaf hands the script the same log. */
  stepLog?: PreflightStepLog;
  /** W1-T11818: the light job set. `rule-checks` is not run and `census-precheck` answers its cheap counts only; both stay required in hosted CI. */
  light?: boolean;
  /** Only the commands are wanted (`rmd preflight --ahead`): the report-only rule-suite line is left to the run itself. */
  commandsOnly?: true;
  spawn?: PreflightSpawn;
  /** Test seam — production reads the repo's real package.json. */
  packageJsonText?: string;
  /** Test seam for the wall clock — a falsifier proves a refusal by elapsed time with no slow spawn. */
  now?: () => number;
  /** Test seam — a falsifier injects a narrowed list without mutating {@link FAST_GATE_STEPS}. */
  steps?: readonly FastGateStep[];
  /** Diagnostic monotonic clock only; never the census-pricing or re-measure clock. */
  timingNow?: () => number;
  readHostLoad?: () => { load1: number; cores: number } | null;
  readCgroupFile?: (path: string) => string;
  /** W1-T15966: the explicit `owner/repo` of the checkout. One a {@link FAST_PROFILES} row names runs that profile instead of {@link FAST_GATE_STEPS}. */
  repository?: string;
  onPhase?: PreflightPhaseReporter;
}

export interface PreflightFastResult {
  steps: CiParityStepResult[];
  ok: boolean;
}

interface CensusCrossing {
  entry: string;
  firstMs: number;
  medianMs: number;
  remeasureMs: number | null;
  reference: { entry: string; elapsedMs: number } | null;
  thresholdMs: number;
  confirmationThresholdMs: number | null;
  firstToMedian: number | null;
  remeasureToReference: number | null;
  load: { beforePerCore: number | null; afterPerCore: number | null };
  throttle: { nrThrottled: number | null; throttledUsec: number | null };
  high: number | null;
  verdict: "RUNAWAY" | "RE-MEASURED" | "COMMAND FAILED";
}

function readCensusTelemetry<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    void error; // An unread sample is unavailable telemetry and cannot change the command verdict.
    return null;
  }
}

function censusCounter(text: string | null, pattern: RegExp): number | null {
  if (text === null) return null;
  const count = Number(pattern.exec(text)?.[1]);
  return Number.isSafeInteger(count) ? count : null;
}

function sampleCensusHost(deps: PreflightFastDeps) {
  const load = readCensusTelemetry(deps.readHostLoad ?? (() => process.platform === "win32"
    ? null : { load1: loadavg()[0]!, cores: availableParallelism() }));
  const read = deps.readCgroupFile ?? ((path: string) => readFileSync(path, "utf8"));
  const membership = readCensusTelemetry(() => read("/proc/self/cgroup"));
  const path = membership === null ? undefined : /^0::(\/[^\n]*)$/m.exec(membership)?.[1];
  const cgroup = path === undefined || path.split("/").includes("..") ? null : join("/sys/fs/cgroup", path);
  const cpu = cgroup === null ? null : readCensusTelemetry(() => read(join(cgroup, "cpu.stat")));
  const memory = cgroup === null ? null : readCensusTelemetry(() => read(join(cgroup, "memory.events")));
  return {
    loadPerCore: load !== null && Number.isFinite(load.load1) && load.load1 >= 0 && load.cores > 0 ? load.load1 / load.cores : null,
    cgroup,
    nrThrottled: censusCounter(cpu, /^nr_throttled\s+(\d+)$/m),
    throttledUsec: censusCounter(cpu, /^throttled_usec\s+(\d+)$/m),
    high: censusCounter(memory, /^high\s+(\d+)$/m),
  };
}

function censusHostChange(before: ReturnType<typeof sampleCensusHost>, after: ReturnType<typeof sampleCensusHost>) {
  const sameCgroup = before.cgroup !== null && before.cgroup === after.cgroup;
  const delta = (start: number | null, end: number | null) =>
    sameCgroup && start !== null && end !== null && end >= start ? end - start : null;
  return {
    load: { beforePerCore: before.loadPerCore, afterPerCore: after.loadPerCore },
    throttle: { nrThrottled: delta(before.nrThrottled, after.nrThrottled), throttledUsec: delta(before.throttledUsec, after.throttledUsec) },
    high: delta(before.high, after.high),
  };
}

function censusCrossingDetail({ load, throttle, high, firstToMedian, remeasureToReference }: CensusCrossing): string {
  const perCore = (value: number | null) => value === null ? "unavailable" : `${value.toFixed(2)}/core`;
  const ratio = (value: number | null) => value === null ? "unavailable" : `${value.toFixed(2)}x`;
  const throttled = throttle.throttledUsec === null ? "unavailable" : `${throttle.throttledUsec / 1_000_000} s`;
  const periods = throttle.nrThrottled === null ? "unavailable" : `+${throttle.nrThrottled}`;
  return `under load ${perCore(load.beforePerCore)} → ${perCore(load.afterPerCore)}, ` +
    `cpu throttled ${throttled} (${periods} periods), memory.high ${high === null ? "unavailable" : `+${high}`} ` +
    `(first/median ${ratio(firstToMedian)}, re-measure/reference ${ratio(remeasureToReference)})`;
}

/**
 * Runs `fn` with `NODE_TEST_CONTEXT` and `NODE_OPTIONS` removed from `process.env`, then restores
 * them — the isolation test/reapable-prefix.test.ts establishes for a spawned `node --test` CHILD,
 * applied here to a GRANDCHILD (`npm run --silent census:*` spawns its own).
 *
 * TRAP, MEASURED (W1-T2478): `node --test`'s recursion guard reads that variable from its
 * inherited environment, and `defaultPreflightSpawn` passes `process.env` through untouched. Set,
 * a nested run skips every file and exits 0 HAVING ASSERTED NOTHING — the #3304 shape again.
 * Why: docs/forensics/ci-parity.md (W1-T2478).
 */
function withoutNodeTestContext<T>(fn: () => T): T {
  const savedContext = process.env.NODE_TEST_CONTEXT;
  const savedOptions = process.env.NODE_OPTIONS;
  delete process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_OPTIONS;
  try {
    return fn();
  } finally {
    if (savedContext !== undefined) process.env.NODE_TEST_CONTEXT = savedContext;
    else delete process.env.NODE_TEST_CONTEXT;
    if (savedOptions !== undefined) process.env.NODE_OPTIONS = savedOptions;
    else delete process.env.NODE_OPTIONS;
  }
}

/**
 * W1-T6435 — the census-precheck leaf: the SAME command hooks/pre-push runs for the branch's own
 * tree, with the SAME exit reading (0 pass, 2 "could not measure" not blocking, anything else
 * refuses). Exit 2 is reported as UNMEASURED by name so it never reads as a measured pass.
 */
export const AUTHOR_CENSUS_ANSWERED_ENV = "RMD_AUTHOR_CENSUS_ANSWERED";

function withoutAuthorCensusAnswer<T>(fn: () => T): T {
  const savedAnswer = process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  delete process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  try {
    return fn();
  } finally {
    if (savedAnswer !== undefined) process.env[AUTHOR_CENSUS_ANSWERED_ENV] = savedAnswer;
    else delete process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  }
}

export function authorCensusAnswer(value: string | undefined, head: string | undefined): { sha: string; outcome: string } | undefined {
  const answer = /^([0-9a-f]{40}):(ok|time-bound)$/.exec(value ?? "");
  return answer && answer[1] === head ? { sha: answer[1], outcome: answer[2]! } : undefined;
}

function censusAnswerHead(repoRoot: string): { head: string } | { unreadable: string } {
  try {
    return { head: hostWorktreeGit(repoRoot, ["rev-parse", "HEAD"]).trim() };
  } catch (error) {
    return { unreadable: String((error as Error)?.message ?? error) };
  }
}

/** W1-T12511: whether this fast gate is the author preflight's static stage, read from its census answer for HEAD. */
function authorStaticStage(repoRoot: string): boolean {
  const recorded = process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  if (!recorded) return false;
  const head = censusAnswerHead(repoRoot);
  return authorCensusAnswer(recorded, "head" in head ? head.head : undefined) !== undefined;
}

function censusPrecheckLeaf(repoRoot: string, spawn: PreflightSpawn, stepLog?: PreflightStepLog, countsOnly = false): CiParityLeafResult {
  const recorded = process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  const head = recorded ? censusAnswerHead(repoRoot) : undefined;
  const answered = authorCensusAnswer(recorded, head && "head" in head ? head.head : undefined);
  if (answered) {
    // The author's census-precheck passed on this head, so its counts did too; nothing re-measures them.
    stepLog?.job(CENSUS_COUNTS_STEP_JOB, true, 0);
    return { ok: true, detail: `PASS — census-precheck answered by the author preflight's census-precheck step at ${answered.sha} (${answered.outcome}); not run again` };
  }
  // W1-T11818: the light gate asks the cheap static counts only (W1-T11098); the census suites stay a hosted-CI job.
  const label = `node scripts/census-precheck.mjs --base origin/main${countsOnly ? " --counts-only" : ""}`;
  const args = ["scripts/census-precheck.mjs", "--base", "origin/main", ...(countsOnly ? ["--counts-only"] : [])];
  const res = withoutNodeTestContext(() =>
    // Always set, so that no value from outside reaches the child: the file is this harness's own, or none (W1-T19878).
    spawn(process.execPath, args, { cwd: repoRoot,
      env: { [LEDGER_STEP_FACTS_ENV]: ownLedgerStepFacts() ?? "", ...(stepLog ? { [CENSUS_COUNTS_LOG_ENV]: stepLog.path } : {}) } }));
  const spawnFailed = spawnFailureDetail(label, res);
  if (spawnFailed) return { ok: false, detail: spawnFailed };
  if (res.status === 2) {
    const why = (res.stdout + res.stderr).trim();
    return {
      ok: true,
      detail: `PASS — ${label}: UNMEASURED (exit 2) — the precheck could not measure; not blocking, as in the pre-push hook, and NOT a measured pass${why ? `\n${why}` : ""}`,
    };
  }
  return shellOut(() => res, label, process.execPath, args, { cwd: repoRoot });
}

/**
 * W1-T15966 — the registered fast-preflight profile of the sandbox repository. The sandbox holds no `package.json`, no npm
 * script and none of core's runners, so {@link FAST_GATE_STEPS} cannot run there: its first read, the "scripts" key set, throws.
 * A profile is chosen by the EXPLICIT `owner/repo` identity the caller resolved from the checkout's origin, never by a
 * guess from the tree's shape; an identity no profile names keeps the harness and consumer selections unchanged.
 */
export const SANDBOX_REPOSITORY = "craigoley/remudero-sandbox";

export interface SandboxFastStep {
  job: string;
  reason: string;
  run(repoRoot: string, spawn: PreflightSpawn): CiParityLeafResult;
}

export interface FastProfile {
  repository: string;
  /** The quality checks' scope, reported with every result rather than implying task-linter coverage. */
  scope: string;
  steps: readonly SandboxFastStep[];
}

/** Every tracked-shape `.mjs` below `scripts/`, repo-relative and sorted; symlinks are never followed. */
function sandboxScriptFiles(repoRoot: string, dir = "scripts"): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...sandboxScriptFiles(repoRoot, rel));
    else if (entry.isFile() && entry.name.endsWith(".mjs")) out.push(rel);
  }
  return out.sort();
}

const SANDBOX_FAST_STEPS: readonly SandboxFastStep[] = [
  {
    job: "sandbox-scripts-syntax",
    reason: "the sandbox's only code is its scripts/*.mjs gate runners, and node alone can parse them; no npm, tsc or core runner is needed",
    run(repoRoot, spawn) {
      if (!existsSync(join(repoRoot, "scripts"))) return { ok: true, detail: "SKIPPED — no scripts/ directory in this checkout; nothing to parse here" };
      const files = sandboxScriptFiles(repoRoot);
      const failed: string[] = [];
      for (const file of files) {
        const leaf = shellOut(spawn, `node --check ${file}`, process.execPath, ["--check", file], { cwd: repoRoot });
        if (!leaf.ok) failed.push(leaf.detail);
      }
      return failed.length > 0
        ? { ok: false, detail: `FAIL — ${failed.length} of ${files.length} scripts failed node --check\n${failed.join("\n")}` }
        : { ok: true, detail: `PASS — node --check over ${files.length} scripts/*.mjs file(s)` };
    },
  },
];

/** The registered fast profiles, keyed by explicit `owner/repo`. The harness and consumers are deliberately absent. */
export const FAST_PROFILES: readonly FastProfile[] = [{
  repository: SANDBOX_REPOSITORY,
  scope: "scoped quality profile — script syntax only; does not satisfy the §5C task pre-flight gate's plan-PR and pre-dispatch task-linter obligations",
  steps: SANDBOX_FAST_STEPS,
}];

/** The profile registered for exactly this `owner/repo`, or undefined: the caller then keeps its existing selection. */
export function fastProfileFor(repository: string | undefined): FastProfile | undefined {
  return repository === undefined ? undefined : FAST_PROFILES.find((profile) => profile.repository === repository);
}

function runProfileFast(repoRoot: string, profile: FastProfile, spawn: PreflightSpawn, onPhase?: PreflightPhaseReporter): PreflightFastResult {
  const steps = profile.steps.map((step) => {
    const result = runStep(step.job, () => observeSynchronousPreflightPhase(step.job, () => step.run(repoRoot, spawn), onPhase));
    return { ...result, detail: `${result.detail}\n${profile.scope}` };
  });
  return { steps, ok: steps.every((s) => s.ok) };
}

/** `rmd preflight --fast`'s engine. One step per {@link FAST_GATE_STEPS} entry, run and reported
 *  independently, the same discipline as {@link runCiParity}. A script absent from
 *  `package.json`'s "scripts" reports `SCRIPT MISSING`, distinct from `FAIL` (the script ran and
 *  its gate failed), so a rename goes loud (design vi). An entry declaring `boundMs` has its own
 *  spawn timed inside {@link withoutNodeTestContext}; one without runs as it always has. */
export function runPreflightFast(repoRoot: string, deps: PreflightFastDeps = {}): PreflightFastResult {
  const spawn = deps.spawn ?? defaultPreflightSpawn;
  const profile = deps.steps === undefined ? fastProfileFor(deps.repository) : undefined;
  if (profile !== undefined) return runProfileFast(repoRoot, profile, spawn, deps.onPhase);
  const scriptNames = fastGateScriptNames(repoRoot, deps.packageJsonText);
  const now = deps.now ?? Date.now;
  // W1-T12511: the author's static stage (marked by its census answer for this head) runs only the steps no CI job runs.
  const authorStatic = deps.steps === undefined && authorStaticStage(repoRoot);
  const gateSteps = deps.steps ?? (authorStatic ? authorCiSplit(readAuthorCiContract(repoRoot)).staticSteps : FAST_GATE_STEPS);
  const timingClock = deps.timingNow ? clockFromMillisFn(deps.timingNow) : undefined;
  const timings = gateSteps.map(() => createStaticCheckTiming(spawn, timingClock));
  // W1-T8920 — in a repo that is not the harness's own, core's steps it does not hold are skipped.
  const consumer = isConsumerRepo(repoRoot, deps.packageJsonText);
  const timedCensus = (script: string, spawn: PreflightSpawn) => {
    const startedAt = now();
    const result = withoutNodeTestContext(() =>
      shellOut(spawn, `npm run --silent ${script}`, "npm", ["run", "--silent", script], { cwd: repoRoot }),
    );
    return { result, elapsedMs: now() - startedAt };
  };
  // W1-T2545 — PASS ONE: run every step and keep each census entry's measured cost. Nothing is
  // refused on cost here: the threshold is derived from the population, which is not complete
  // until the last entry has run.
  const censusCosts = new Map<number, number>();
  const lightSkips = (job: string) => deps.light === true && LIGHT_GATE_SKIPPED_JOBS.includes(job);
  const logged = (i: number, step: CiParityStepResult) => {
    // A job the light gate skips names no unit of it, so it leaves no record.
    if (!lightSkips(gateSteps[i].job)) {
      deps.stepLog?.job(gateSteps[i].job, step.ok, timings[i].snapshot().durationMs ?? 0);
      deps.stepLog?.running(gateSteps[i].job, false);
    }
    return step;
  };
  // W1-T17684: a light gate asks its census counts first, so one stopped at its backstop still carries their verdict.
  const asksFirst = (i: number) => deps.light === true && gateSteps[i].runner === "census-precheck";
  const natural = gateSteps.map((_, i) => i);
  const runOrder = [...natural.filter(asksFirst), ...natural.filter((i) => !asksFirst(i))];
  // Each result keeps its place in gateSteps; only the order they run in changes.
  const steps = new Array<CiParityStepResult>(gateSteps.length);
  for (const i of runOrder) {
    const { job, script, runner, boundMs, retainSuccessOutput, skipWhenAbsent } = gateSteps[i];
    const spawn = timings[i].wrap("initial");
    if (!lightSkips(job)) deps.stepLog?.running(job, true);
    steps[i] = logged(i, runStep(job, () => observeSynchronousPreflightPhase(job, () => {
      if (skipWhenAbsent !== undefined && !existsSync(join(repoRoot, skipWhenAbsent))) {
        return { ok: true, detail: `SKIPPED — no ${skipWhenAbsent}/ directory in this checkout; nothing for ${job} to check here` };
      }
      if (consumer && runner !== undefined && !existsSync(join(repoRoot, FAST_GATE_RUNNER_FILES[runner]))) {
        return { ok: true, detail: `SKIPPED — ${job}: "${FAST_GATE_RUNNER_FILES[runner]}" is core's runner and this repo does not hold it` };
      }
      if (consumer && runner === undefined && !scriptNames.has(script)) {
        return { ok: true, detail: `SKIPPED — ${job}: "${script}" is core's step and this repo does not define it` };
      }
      if (deps.light === true && runner === "rule-checks") {
        return { ok: true, detail: `SKIPPED — light gate: ${job} stays a required hosted-CI job and is not run here` };
      }
      if (runner === "rule-checks") {
        return withoutNodeTestContext(() =>
          withoutAuthorCensusAnswer(() =>
            shellOut(
              spawn,
              "node --import tsx scripts/list-rule-suites.mjs --run",
              process.execPath,
              ["--import", "tsx", "scripts/list-rule-suites.mjs", "--run"],
              { cwd: repoRoot },
            ),
          ),
        );
      }
      if (runner === "census-precheck") return censusPrecheckLeaf(repoRoot, spawn, deps.stepLog, deps.light === true);
      if (!scriptNames.has(script)) {
        return { ok: false, detail: `SCRIPT MISSING — "${script}" is not defined in package.json's "scripts"; this step did not run` };
      }
      if (boundMs === undefined) {
        return shellOut(spawn, `npm run --silent ${script}`, "npm", ["run", "--silent", script], { cwd: repoRoot, retainSuccessOutput });
      }
      const { result, elapsedMs } = timedCensus(script, spawn);
      censusCosts.set(i, elapsedMs);
      // The SOFT bound reports and never refuses: a census suite's growing cost is news about the tree.
      if (elapsedMs > boundMs && result.ok) {
        return { ok: true, detail: `${result.detail} — COST ${elapsedMs}ms, over the ${boundMs}ms soft bound (reported, not refused)` };
      }
      return result;
    }, deps.onPhase)));
  }

  // PASS TWO (W1-T3408): compare successful entries against this run's median, insulating the
  // ratio from slow hosts and accidentally-fast siblings. Remeasure a crossing once; refuse only
  // a second crossing beyond the 10% margin (#6821: healthy commands crossed by 0.7–5.7%).
  // W1-T5676: retime the median-cost reference back to back, never reuse pass-one load
  // (4897ms vs stale 4884ms falsely refused, 2026-10-04). The median position cannot cross:
  // its entry costs at most 2x the median while a crossing costs over 4x.
  const threshold = censusRunawayThresholdMs([...censusCosts.values()]);
  if (threshold !== undefined) {
    const medianMs = median([...censusCosts.values()]);
    const byCost = [...censusCosts].sort((a, b) => a[1] - b[1]);
    const referenceIndex = byCost[Math.floor(byCost.length / 2)]![0];
    for (const [i, firstMs] of censusCosts) {
      if (firstMs <= threshold || !steps[i].ok) continue;
      const { job, script } = gateSteps[i];
      const before = sampleCensusHost(deps);
      const measurement: { elapsedMs: number | null } = { elapsedMs: null };
      const again = runStep(job, () => observeSynchronousPreflightPhase(job, () => {
        const r = timedCensus(script, timings[i].wrap("remeasure"));
        measurement.elapsedMs = r.elapsedMs;
        return r.result;
      }, deps.onPhase));
      const reference = gateSteps[referenceIndex];
      const againMs = measurement.elapsedMs;
      const refAgainMs = again.ok ? observeSynchronousPreflightPhase(reference.job,
        () => timedCensus(reference.script, timings[referenceIndex].wrap("reference", job)), deps.onPhase).elapsedMs : null;
      const after = sampleCensusHost(deps);
      const confirmationThreshold = refAgainMs === null ? null : Math.ceil(
        Math.max(FAST_GATE_CENSUS_REFERENCE_FLOOR_MS, refAgainMs) * FAST_GATE_CENSUS_RUNAWAY_MULTIPLE * FAST_GATE_CENSUS_REMEASURE_MARGIN,
      );
      const censusCrossing: CensusCrossing = {
        entry: job, firstMs, medianMs, remeasureMs: againMs,
        reference: refAgainMs === null ? null : { entry: reference.job, elapsedMs: refAgainMs },
        thresholdMs: threshold, confirmationThresholdMs: confirmationThreshold,
        firstToMedian: medianMs > 0 ? firstMs / medianMs : null,
        remeasureToReference: againMs !== null && refAgainMs !== null && refAgainMs > 0 ? againMs / refAgainMs : null,
        ...censusHostChange(before, after),
        verdict: "COMMAND FAILED",
      };
      const hostDetail = censusCrossingDetail(censusCrossing);
      if (againMs === null || confirmationThreshold === null) {
        steps[i] = logged(i, { ...again, censusCrossing, detail: `${again.detail} (on the re-measure after ${firstMs}ms crossed ${threshold}ms)` });
        continue;
      }
      const refAgain = `${reference.job} re-timed back to back at ${refAgainMs}ms`;
      if (againMs <= confirmationThreshold) {
        steps[i] = {
          ...steps[i],
          censusCrossing: { ...censusCrossing, verdict: "RE-MEASURED" },
          detail: `${steps[i].detail} — RE-MEASURED: ${firstMs}ms crossed the ${threshold}ms runaway bound once; one re-run took ${againMs}ms, against ${refAgain}, within the ${confirmationThreshold}ms confirmation margin (passed) ${hostDetail}`,
        };
        continue;
      }
      const measured = `${firstMs}ms then ${againMs}ms on one re-measure`;
      steps[i] = logged(i, {
        ...steps[i],
        ok: false,
        censusCrossing: { ...censusCrossing, verdict: "RUNAWAY" },
        detail:
          `${job}: RUNAWAY — npm run --silent ${script} took ${measured}, the re-measure over ${confirmationThreshold}ms ` +
          `(${FAST_GATE_CENSUS_RUNAWAY_MULTIPLE}x the median-cost entry ${refAgain}, floored at ` +
          `${FAST_GATE_CENSUS_REFERENCE_FLOOR_MS}ms, plus the margin); its own result would have PASSed. Refused by a bound ` +
          `derived from this run's own measurements, never by a written constant a growing corpus outgrows. Re-measured ${hostDetail}`,
      });
    }
  }
  if (!consumer && !deps.light && !deps.commandsOnly && (authorStatic || gateSteps.some(({ runner }) => runner === "rule-checks"))) {
    const base = (authorStatic ? flagValue(process.argv.slice(2), "--from") : undefined) ?? "origin/main";
    try {
      const { ruleSuiteShadowLine } = require("../../scripts/record-rule-suite-reads.mjs") as {
        ruleSuiteShadowLine(root: string, listSuites: () => string[], base: string): string;
      };
      console.log(ruleSuiteShadowLine(repoRoot, () => listRuleSuites(repoRoot), base));
    } catch (error) {
      console.log(`rule-checks: shadow unavailable: ${String(error).replace(/\s+/g, " ")}`);
    }
  }
  return {
    steps: steps.map((step, i) => ({ ...step, staticTiming: timings[i].snapshot() })),
    ok: steps.every((s) => s.ok),
  };
}

// W1-T1074: opt-in, additive preflight --coverage runs diff-coverage.mjs via the full coverage leaf.
// INVARIANTS: the runner owns its refreshed three-dot base; EMPTY diffs and DIRTY diffed files
// short-circuit this linear pipeline (design ii). Require an SF: record for every changed source
// before PASS: uninstrumented files otherwise vacuously pass (iii). No arm exemptions or lowered
// thresholds (vi/vii). Evidence: docs/forensics/ci-parity.md.

/** Every path `origin/main...HEAD` touches. The CALLER never supplies this (design ii). */
// W1-T3013: deliberately unchecked unlike mergeBaseDiffForCoverage; the caller already refuses
// empty output as coverage-mode:diff-scope, so this path fails closed end to end.
function computeChangedFiles(repoRoot: string, spawn: PreflightSpawn): string[] {
  const res = spawn("git", ["diff", "--name-only", `${requirePinnedBase(repoRoot, spawn)}...HEAD`], { cwd: repoRoot });
  return res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Of `files`, the ones `git status --porcelain` reports dirty. TRAP: NEVER `.trim()` the raw
 *  porcelain string before slicing — the status column can start with a space (` M path`), so
 *  trimming the blob shifts every `slice(3)` by a character. Trim PER LINE, after the slice. */
function dirtyDiffedFiles(repoRoot: string, spawn: PreflightSpawn, files: readonly string[]): string[] {
  if (files.length === 0) return [];
  const res = spawn("git", ["status", "--porcelain", "--", ...files], { cwd: repoRoot });
  return res.stdout
    .split("\n")
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
}

/** The `SF:` paths an lcov instruments. Only the file SET is needed, so `diff-coverage.mjs` stays untouched. */
function lcovInstrumentedFiles(lcovText: string): Set<string> {
  const files = new Set<string>();
  for (const line of lcovText.split("\n")) {
    if (line.startsWith("SF:")) files.add(line.slice(3).trim());
  }
  return files;
}

/** A "source file" for the instrumentation assertion (design iii): under `src/`, and not itself a test. */
function isChangedSourceFile(path: string): boolean {
  if (!path.startsWith("src/")) return false;
  if (/(^|\/)test(s)?\//.test(path)) return false;
  if (/\.test\.[cm]?[jt]sx?$/.test(path)) return false;
  if (/\.spec\./.test(path)) return false;
  return true;
}

/** W1-T4404 (iii) — preflight reports the SAME selection CI's shadow computes, from the same
 *  function, so local and CI can never disagree about what a change affects. Report-only while the
 *  selector is in shadow: it names what it would run and never narrows this mode's full run. */
export function affectedSuitesStep(
  repoRoot: string,
  changedFiles: readonly string[],
  readInput: () => AffectedSuitesInput = () => readAffectedSuitesInput(repoRoot, changedFiles),
): CiParityStepResult {
  const name = "coverage-mode:affected-suites";
  try {
    const selection = selectAffectedSuites(changedFiles, readInput());
    const what = selection.fullRun ? `the FULL suite (${selection.reasons[0]})` : `${selection.suites.length} suite(s)`;
    return { name, ok: true, detail: `${name}: REPORT — the shadow selector would run ${what}; this mode still runs everything` };
  } catch (e) {
    return { name, ok: true, detail: `${name}: REPORT — the selector could not read its input (${(e as Error).message}); it would run the FULL suite` };
  }
}

export interface PreflightCoverageDeps {
  spawn?: PreflightSpawn;
  coverageFreeBytes?: (path: string) => number;
  /** Isolates fake coverage-mode fixtures from the parent full gate's real checkout lock. */
  coverageLockDiscriminator?: string;
  /** Seams for the host-wide test slot the coverage run takes. Production omits this. */
  testSlot?: TestSlotOptions;
  /** Test seam — production reads the lcov this mode's own step just wrote. */
  lcovText?: string;
}

export interface PreflightCoverageResult {
  steps: CiParityStepResult[];
  ok: boolean;
}

/** `rmd preflight --coverage`'s engine (W1-T1074) — see the banner above. Unlike
 *  {@link runCiParity}/{@link runPreflightFast}'s independent-jobs discipline, this is ONE linear
 *  pipeline that REFUSES once a stage cannot support a trustworthy verdict. */
export function runPreflightCoverage(repoRoot: string, deps: PreflightCoverageDeps = {}): PreflightCoverageResult {
  const spawn = deps.spawn ?? defaultPreflightSpawn;
  const steps: CiParityStepResult[] = [];

  const refresh = runStep("coverage-mode:base-refresh", () => refreshOriginMain(repoRoot, spawn));
  steps.push(refresh);
  if (!refresh.ok) return { steps, ok: false };

  // W1-T3017: outside runStep, requirePinnedBase would crash preflightCommand. Report a named
  // refusal instead: an unresolvable base cannot support an honest three-dot coverage range.
  const pin = pinnedBase(repoRoot, spawn);
  if ("failure" in pin) {
    steps.push({
      name: "coverage-mode:base-pin",
      ok: false,
      detail: `coverage-mode:base-pin: REFUSED — ${pin.failure}; refusing to diff against the moving ref instead`,
    });
    return { steps, ok: false };
  }

  const changedFiles = computeChangedFiles(repoRoot, spawn);
  if (changedFiles.length === 0) {
    steps.push({
      name: "coverage-mode:diff-scope",
      ok: false,
      // W1-T3013: the sentence is now a shared constant, so the two coverage modes cannot drift.
      detail: `coverage-mode:diff-scope: REFUSED — ${EMPTY_DIFF_COVERAGE_REFUSAL}`,
    });
    return { steps, ok: false };
  }
  steps.push({
    name: "coverage-mode:diff-scope",
    ok: true,
    detail: `coverage-mode:diff-scope: PASS — ${changedFiles.length} file(s) changed against a freshly refreshed origin/main...HEAD`,
  });
  steps.push(affectedSuitesStep(repoRoot, changedFiles));

  const dirty = dirtyDiffedFiles(repoRoot, spawn, changedFiles);
  if (dirty.length > 0) {
    steps.push({
      name: "coverage-mode:tree-clean",
      ok: false,
      detail:
        `coverage-mode:tree-clean: REFUSED — uncommitted change(s) to diffed file(s), so the lcov this run would produce and the diff it compares against would not come from the same tree: ${dirty.join(", ")}`,
    });
    return { steps, ok: false };
  }
  steps.push({
    name: "coverage-mode:tree-clean",
    ok: true,
    detail: "coverage-mode:tree-clean: PASS — the working tree is clean in every diffed file",
  });

  const lcovPath = join(repoRoot, "coverage", "lcov.info");
  const test = runStep("coverage-mode:test-with-coverage", () => testWithCoverageLeaf(repoRoot, spawn, lcovPath, deps.coverageFreeBytes, deps.coverageLockDiscriminator, deps.testSlot));
  steps.push(test);
  if (!test.ok) return { steps, ok: false };

  let lcovText: string;
  try {
    lcovText = deps.lcovText ?? readFileSync(lcovPath, "utf8");
  } catch (e) {
    steps.push(toolchainFailure("coverage-mode:instrumentation", e));
    return { steps, ok: false };
  }

  const instrumented = lcovInstrumentedFiles(lcovText);
  const sourceFiles = changedFiles.filter(isChangedSourceFile);
  const uninstrumented = sourceFiles.filter((f) => !instrumented.has(f));
  if (uninstrumented.length > 0) {
    steps.push({
      name: "coverage-mode:instrumentation",
      ok: false,
      detail:
        `coverage-mode:instrumentation: UNPROVEN — this run's lcov carries no SF: record for: ${uninstrumented.join(", ")} — ` +
        "no test loaded them, so this run cannot trust ANY coverage verdict about them, positive or negative",
    });
    return { steps, ok: false };
  }
  steps.push({
    name: "coverage-mode:instrumentation",
    ok: true,
    detail: `coverage-mode:instrumentation: PASS — this run's lcov carries an SF: record for every one of the ${sourceFiles.length} changed source file(s)`,
  });

  const diffText = mergeBaseDiffText(repoRoot, spawn);
  const diffCoverage = runStep("coverage-mode:diff-coverage", () =>
    shellOut(spawn, "diff-coverage.mjs (origin/main...HEAD, refreshed base)", process.execPath, [join(repoRoot, "scripts", "diff-coverage.mjs"), "--lcov", lcovPath], {
      cwd: repoRoot,
      input: diffText,
    }),
  );
  steps.push(diffCoverage);

  return { steps, ok: steps.every((s) => s.ok) };
}

// ── W1-T3099: Standing rule 15, at author time ────────────────────────────────────────────────

/** Keep checkSatisfiedByGuard's remedy verbatim: telling authors only to split caused another
 * refusal even after correct splits (#3626, #3631, #3636, #3669; review.ts). */
export const RULE_15_SPLIT_REMEDY =
  "REMEDY: file the shard in its own plan-only PR (no src/ or test/ file in that diff), then build " +
  "it in a second PR. In the filing PR's body, substantiate each criterion by NAMING the proof that " +
  "will carry it.";

/** The verdict {@link rule15SplitViolation} returns. `refused: false` carries no reason. */
export interface Rule15SplitVerdict {
  refused: boolean;
  reason?: string;
}

/** W1-T3099: preflight and lint-plan --base reuse the judge's criterionFieldTampered and
 * planOnlyDiff predicates, preventing a divergent local rule. Authorship is unknowable from a
 * diff, so planOnly alone passes here; the judge also requires humanAuthored. This deliberate
 * under-refusal may pass worker filings locally but never blocks a filing the judge allows. */
export function rule15SplitViolation(diff: string): Rule15SplitVerdict {
  if (!criterionFieldTampered(diff)) return { refused: false };
  // The filing PR's own shape — the judge's derivation, not "no src/ file" spelled a second time.
  if (planOnlyDiff(diff)) return { refused: false };
  return {
    refused: true,
    reason:
      "Standing rule 15: plan/tasks.yaml's (or a plan/tasks.d/ shard's) acceptance criteria were " +
      "added/edited in a diff that also touches non-plan files. " +
      RULE_15_SPLIT_REMEDY,
  };
}

/** Refuse parity failures before a push; a scroll-back warning would still cost a full CI cycle. */
export function rule15SplitStep(diff: string): CiParityStepResult {
  const verdict = rule15SplitViolation(diff);
  return verdict.refused
    ? { name: "rule-15-split", ok: false, detail: verdict.reason ?? "Standing rule 15 violation" }
    : { name: "rule-15-split", ok: true, detail: "no acceptance criterion added or edited beside a non-plan file" };
}
