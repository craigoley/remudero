/**
 * THE HARNESS ASKS THE FAST GATE BEFORE IT OPENS A BUILD'S PULL REQUEST.
 *
 * A worker's own `rmd preflight --fast` is advisory: `preflightFailureNotice` only reports it. On
 * 2026-10-09 four fleet builds opened PRs carrying reds that gate names in seconds — #10482
 * (depcruise cycle, bound-kind, ledger-rotation, reach ratchet), #10491 (catch-erasure,
 * ledger-rotation, reach ratchet), #10516 (env-registry) — and each cost one or more fix rounds.
 * This module runs the same gate as a child process (never on the daemon's event loop) and names the
 * failing steps so the worker can be handed them before the PR opens.
 *
 * Only the census/ratchet fast gate runs on the host, not the selector's neighbouring suites: those take
 * minutes per build and already run under CI; the fast gate is the set a build can satisfy alone. A build with a hosted
 * run also has the tests it is most likely to break run there, and the older ones it broke join the failed steps.
 *
 * W1-T9619 — THE GATE RUNS TRUSTED CODE, CONTAINED, AND ITS VERDICT IS ONE THE HARNESS OBSERVED. The gate's
 * steps run scripts the worktree holds, unreviewed. So: the entry is always the harness's own code with
 * `--repo-root <worktree>` (never the worktree's bin/rmd or bundle); the child's environment is
 * {@link PREOPEN_GATE_ENV_ALLOWLIST} only; it runs in the review proof children's bubblewrap sandbox; and
 * pass or fail is the child's exit status. Step names come from a summary in a harness-made directory outside
 * the worktree; a `coverage/preflight-summary.json` inside the worktree is never read. No sandbox, no run:
 * the gate is unmeasured with the reason, never run with the daemon's environment.
 * A typecheck blocked by a build-info write can recover when the compiler exits successfully in the same sandbox.
 */
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import { accessSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CHILD_ENTRY_SPAWNED_STEP, childEntryArgv, childEntrySpawnedRow } from "./child-entry-argv.js";
import { CENSUS_COUNTS_STEP_JOB, LIGHT_GATE_SKIPPED_JOBS } from "./ci-parity.js";
import { isWipSubject, normalizeSubjectCase } from "./commit-message.js";
import { runPushGate, type PushGateKeyFields, type PushGateOutcome } from "./git-push.js";
import { systemClock, type Clock } from "./clock.js";
import { childHeapPolicyArgs } from "./daemon-memory-policy.js";
import { loadConfig } from "./config.js";
import { appendLedger } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { execFileRouted } from "./spawn-helper.js";
import { PROOF_ENV_ALLOWLIST, PROOF_SANDBOX_BINARY, parseWhitelistedProof, proofChildEnv, proofLinkedModuleRoots, proofSandboxArgv, type SuiteRegistryTarget } from "./review.js";
import type { AcceptanceCriterion } from "./plan.js";
import { SAVED_EDITS_COUNTS_COMMAND } from "./compaction.js";
import type { AsyncOpenPullRequestProofRunner } from "./pr-open.js";
import { redactProofOutput } from "./proofExecutor.js";
import { neutralizeFenceMarkers } from "./fix-fence.js";
import { envelope } from "./untrusted-envelope.js";
import { TEST_SLOT_DIR_ENV, TEST_SLOTS_ENV } from "./test-slot.js";
import { dropGateHome, RMD_TMP_PREFIX } from "./tmp.js";
import { parseGateSandboxMeasurement, type GateSandboxMeasurement } from "./gate-sandbox-metrics.js";
import { spoolEscalation, withdrawSpooledEscalation } from "./host-escalation-spool.js";
import { LEDGER_COLD_READERS_FILE } from "./ledger-cold-readers.js";
import { BROKEN_SUITE_STEP, hostedGateStanding, hostedSuitesWaitMs, hostGateRow, preopenGateHealth, type HostedGateStanding, type PreopenGateHealth } from "./preopen-gate-health.js";
import { acquireInflightLock, InflightLockError, type InflightLockHandle } from "./inflight-lock.js";
import { producerAudit, producerAuditLedgerField, PRODUCER_AUDIT_METHOD, type ProducerAudit } from "./producer-audit.js";
import { hostedGateLedgerFields, startHostedGate, type HostedGate, type HostedGateFiles, type HostedGateRecord, type HostedGateRun, type HostedGateVerdict, type HostedSuites } from "./preopen-gate-hosted.js";
import { HOSTED_LIMITS, type FailingSuite } from "./nearby-suites.js";
import { worktreeBuildInfoPath } from "./typecheck-buildinfo.js";
import { WORKTREE_BUILDINFO_NAME } from "./typecheck-run.js";
import { readWorktreeBase } from "./worker.js";

export const PREOPEN_GATE_STEP = "implement.preopen_gate";
export const PREOPEN_UNMEASURED_ALERT_AT = 3;

/** Fleet-wide consecutive gate observations, in ledger order; other steps do not interrupt it. */
export function detectUnmeasuredPreopenStreak(rows: readonly Record<string, unknown>[], threshold = PREOPEN_UNMEASURED_ALERT_AT) {
  let consecutive = 0;
  let firstTs: unknown;
  let firstRunId: unknown;
  let newestTs: unknown;
  let reason: unknown;
  for (const row of rows) {
    if (row.step !== PREOPEN_GATE_STEP) continue;
    if (row.result === "pass" || row.result === "fail") {
      consecutive = 0;
      firstTs = firstRunId = newestTs = reason = undefined;
    } else if (row.result === "unmeasured") {
      if (consecutive === 0) { firstTs = row.ts; firstRunId = row.run_id; }
      consecutive++;
      newestTs = row.ts;
      reason = row.reason;
    }
  }
  return { alert: consecutive >= threshold, consecutive, firstTs, firstRunId, newestTs, reason };
}

/** Called after the gate row is durable. Alert transport failure must never stop a build. */
export function updatePreopenGateAlert(opts: {
  stateDir: string;
  readRows: () => readonly Record<string, unknown>[];
  log: GateLog;
  clock?: Clock;
  host?: string;
}): void {
  try {
    const rows = opts.readRows();
    const streak = detectUnmeasuredPreopenStreak(rows);
    const health = preopenGateHealth(rows, (opts.clock ?? systemClock).now());
    const prior = rows.findLast(row => row.step === `${PREOPEN_GATE_STEP}.alert` && (row.action === "raised" || row.action === "cleared"));
    const identity = { taskId: "HARNESS", summary: "fleet pre-open gates are unmeasured" };
    const meta = { source: PREOPEN_GATE_STEP, host: opts.host ?? "fleet", clock: opts.clock ?? systemClock };
    const lastGate = rows.map(hostGateRow).findLast(row => row.step === PREOPEN_GATE_STEP);
    const unhealthy = health.state === "unhealthy";
    if ((unhealthy || streak.alert) && (prior?.action !== "raised" || unhealthy && prior.health_state !== "unhealthy")) {
      spoolEscalation(opts.stateDir, {
        ...identity, class: "BLOCKED", runId: String(streak.firstRunId), headDedup: "independent",
        detail: unhealthy ? `${health.nonPassStreak} measured non-passes since last pass ${health.lastPass}; ` +
          `historical pass rate ${health.passRate}, streak probability ${health.streakProbability}. Dominant failures: ` +
          health.failedSteps.map(step => `${step.name} (${step.count}): ${step.detail ?? "no recorded detail"}`).join("; ")
          : `${streak.consecutive} consecutive pre-open gates were unmeasured across the fleet. ` +
          `First: ${streak.firstTs} (run ${streak.firstRunId}); newest: ${streak.newestTs}. Reason: ${streak.reason}`,
        options: [
          { label: "repair gate execution", detail: "inspect the named containment or backstop failure on the host and restore measured gates" },
          { label: "wait for recovery", detail: "builds continue; a canary pass clears an unhealthy alert" },
        ],
        recommendation: "repair gate execution",
        consequence: "build pull requests continue opening without a measured local fast gate",
      }, meta);
      opts.log(`${PREOPEN_GATE_STEP}.alert`, { consecutive: streak.consecutive, streak_first_ts: streak.firstTs,
        health_state: health.state, action: "raised" });
    } else if (prior?.action === "raised" && (lastGate?.result === "pass" ||
      (prior.health_state !== "unhealthy" && !unhealthy && streak.consecutive === 0))) {
      withdrawSpooledEscalation(opts.stateDir, identity, "The pre-open gate recovered; its alert condition has ended.", meta);
      opts.log(`${PREOPEN_GATE_STEP}.alert`, { consecutive: 0, streak_first_ts: prior.streak_first_ts, action: "cleared" });
    }
  } catch (error) {
    opts.log(`${PREOPEN_GATE_STEP}.alert`, { action: "failed", reason: `could not update pre-open gate alert: ${String(error)}` });
  }
}

/** BACKSTOP only: a gate that has not answered by then is reported unmeasured, never a pass. */
export const PREOPEN_GATE_BACKSTOP_MS = 15 * 60_000;

/** W1-T9619: how a gate ran — inside the sandbox, or not at all because no sandbox could be built. */
export type GateContainmentMode = "sandboxed" | "unmeasured";

/** W1-T9602: what the harness push gate, asked after the fast gate, came to. */
export interface PreopenPushGate {
  outcome: PushGateOutcome["kind"];
  /** Wall time of the push gate alone; the result's own `durationMs` stays the fast gate's. */
  durationMs: number;
  reused?: boolean;
  reason?: string;
  key?: { tree: string; head: string; base: string; recipe: string };
}

/** W1-T10920: why the summary's steps failed, and which of them the gate's sandbox broke. `environmentLine` is the line that says so. */
export interface GateStepDetail { failedDetail?: Record<string, string>; environmentSteps?: string[]; environmentLine?: Record<string, string>; offlineSteps?: string[] }

export type PreopenGateResult = (
  | { kind: "pass"; durationMs: number; offlineSteps?: string[]; containment?: GateContainmentMode; pushGate?: PreopenPushGate }
  | ({ kind: "fail"; failedSteps: string[]; durationMs: number; containment?: GateContainmentMode; pushGate?: PreopenPushGate } & GateStepDetail)
  | ({ kind: "unmeasured"; reason: string; durationMs: number; deadlineEnforcedBy?: GateDeadlineEnforcer; containment?: GateContainmentMode } & GateStepDetail)
  | { kind: "skipped"; reason: "gate-unhealthy"; durationMs: number }
) & { sandboxMetrics?: GateSandboxMeasurement; containment?: GateContainmentMode; backstopMs?: number; backstopBasis?: PreopenGateHealth["backstopBasis"]; canary?: boolean; light?: LightGateShadow; gateMode?: "light";
  typecheckRecovered?: true;
  /** W1-T17901: what the gate was in and what it waited for, from its step log. */
  progress?: GateProgress;
  /** W1-T17962: the same gate's answer from GitHub's runner. W1-T18857: `decidedBy` says whether this result is that answer. */
  hosted?: HostedGateRecord;
  /** W1-T11257: the shadow producer audit of a measured tree; it never changes the kind or the steps. */
  producerAudit?: ProducerAudit;
  /** W1-T20311: generated files the harness regenerated and committed before this answer. */
  regenerated?: string[];
  /** How many commit subjects the harness reworded before this answer. */
  reworded?: number };

/**
 * W1-T9556 — who ended a gate at its backstop: coreutils `timeout` (needs no node loop), the deadline runner
 * (its own idle loop), or the parent's execFile timer (the daemon's loop — the last line, and the one a frozen
 * loop holds off).
 */
export type GateDeadlineEnforcer = "timeout" | "runner" | "parent";

export interface GateRun {
  exitCode: number | null;
  error?: string;
  /** Set when the backstop ended the gate: which enforcer did. */
  deadlineEnforcedBy?: GateDeadlineEnforcer;
  /** W1-T9619: set by the default runner; an injected runner leaves it absent. */
  containment?: GateContainmentMode;
  /** W1-T9619: the failing steps read from the harness-owned summary, or why it could not be read. */
  summary?: GateSummary;
  /** A fresh, sandboxed compiler run passed after the original could not write its build info. */
  typecheckRecovered?: true;
  /** W1-T11105: the step log the child appended as it went, read on every exit, a backstop kill included. */
  stepLog?: PreflightStepRecord[] | { unreadable: string };
  sandboxMetrics?: GateSandboxMeasurement;
  /** W1-T11818: set by the default runner when it launched the light job set; absent means the full gate. */
  gateMode?: "light";
}

/** W1-T11818: the variable that restores the full gate; anything else, or unset, runs the light job set. */
export const PREOPEN_GATE_MODE_ENV = "RMD_PREOPEN_GATE";

/**
 * W1-T10920: what a gate summary's failed steps said. `failedDetail` is each failed step's own `detail`, tail-bounded
 * ({@link gateDetailTail}); `environmentSteps` are the failed steps the gate's own sandbox broke ({@link gateStepIsEnvironment}),
 * judged on the FULL detail before it is cut; `offlineSteps` are those that need the network it does not have ({@link gateStepNeedsNetwork}).
 */
export type GateSummary = ({ failedSteps: string[]; failedDetail?: Record<string, string>; environmentSteps?: string[]; environmentLine?: Record<string, string>; offlineSteps?: string[]; unwritableTypecheckBuildInfo?: string[]; lintPlanMergeBase?: string } | { unreadable: string }) & { sandboxMetrics?: GateSandboxMeasurement };

/** PRIMARY CONTROL: bound one step's retained detail on a gate row (W1-T10920) — its failed tests, else its last lines. */
export const GATE_DETAIL_MAX_BYTES = 2048;
/** How much of the line that made a step an environment one a gate row keeps. */
const ENVIRONMENT_LINE_MAX_CHARS = 300;

/**
 * W1-T17726: `lines` without the plan lint's advisory warnings, when the lint also printed a blocking line. The lint prints a
 * task's `✗` block first and its `  ⚠` warnings after it, so a tail kept the warnings and lost the reason. A warning can span
 * several lines, so each one is dropped up to the next `✗` line. Output with no `✗` line is returned as it is.
 */
function withoutLintAdvisories(lines: string[]): string[] {
  if (!lines.some((line) => line.startsWith("✗ "))) return lines;
  let advisory = false;
  return lines.filter((line) => {
    if (line.startsWith("✗ ")) advisory = false;
    else if (line.startsWith("  ⚠ ")) advisory = true;
    return !advisory;
  });
}

/** Lines of a TAP result block that say nothing about why the test failed. */
const TAP_NOISE = /^\s*(?:---|duration_ms: .*|type: '\w+'|failureType: '\w+')$/;
/** What one failed test of a TAP report said. `end` is the part that is kept when it is cut. */
interface TapFailure { name: string; said: string; end: "first" | "last" }

/**
 * Each failed test of a TAP report. A test marked TODO or SKIP did not fail the run, and a group that failed only through a
 * test inside it is named by that test. A file that broke outside any test has no message in its block: node prints what the
 * file wrote as `# ` lines above it, so those are what it said, and as in other output their end is kept.
 */
function tapFailures(lines: readonly string[]): TapFailure[] {
  const failures: TapFailure[] = [];
  for (let i = 0; i < lines.length; i++) {
    const indent = /^(\s*)not ok \d+ /.exec(lines[i]!)?.[1];
    if (indent === undefined || lines[i + 1] !== `${indent}  ---`) continue;
    const end = lines.indexOf(`${indent}  ...`, i + 1);
    const [name, ...block] = lines.slice(i, end === -1 ? lines.length : end) as [string, ...string[]];
    const above = i;
    i += block.length;
    if (/ # (?:TODO|SKIP)\b/.test(name) || block.includes(`${indent}  failureType: 'subtestsFailed'`)) continue;
    if (block.includes(`${indent}  error: 'test failed'`)) {
      let from = above;
      while (from > 0 && lines[from - 1]!.startsWith(`${indent}# `)) from -= 1;
      const printed = lines.slice(from, above).filter((line) => !line.startsWith(`${indent}# Subtest: `));
      if (printed.length > 0) {
        failures.push({ name, said: printed.join("\n"), end: "last" });
        continue;
      }
    }
    // The place comes after the message, so that a cut takes the place first.
    const said = block.filter((line) => !TAP_NOISE.test(line));
    const place = said.filter((line) => line.startsWith(`${indent}  location: `));
    failures.push({ name, said: [...said.filter((line) => !place.includes(line)), ...place].join("\n"), end: "first" });
  }
  return failures;
}

/** `text` cut to `bytes` on a character boundary, keeping its first or its last part. */
function cutTo(text: string, bytes: number, end: "first" | "last"): string {
  const whole = Buffer.from(text);
  if (whole.length <= bytes) return text;
  return (end === "first" ? whole.subarray(0, bytes) : whole.subarray(whole.length - bytes)).toString("utf8").replace(/^\uFFFD+|\uFFFD+$/g, "");
}

/** Every failed test within {@link GATE_DETAIL_MAX_BYTES}: names come first in the budget, and what is left is shared equally. */
function tapFailureDetail(failures: readonly TapFailure[]): string {
  const names = failures.map(({ name }) => name).join("\n");
  const each = Math.floor((GATE_DETAIL_MAX_BYTES - Buffer.byteLength(names) - failures.length) / failures.length);
  if (each <= 0) return cutTo(names, GATE_DETAIL_MAX_BYTES, "first");
  return failures.map(({ name, said, end }) => `${name}\n${cutTo(said, each, end)}`).join("\n").trimEnd();
}

/**
 * What a gate row keeps of `detail`, at most {@link GATE_DETAIL_MAX_BYTES}. A refusing plan lint's warnings are left out first
 * ({@link withoutLintAdvisories}). Longer output keeps the failed tests of a TAP report, which prints each one where it ran and
 * not at the end; any other output keeps its last whole lines, and one over-long line is cut from its end.
 */
export function gateDetailTail(detail: string): string {
  const lines = withoutLintAdvisories(detail.trimEnd().split("\n"));
  const failures = Buffer.byteLength(lines.join("\n")) > GATE_DETAIL_MAX_BYTES ? tapFailures(lines) : [];
  if (failures.length > 0) return tapFailureDetail(failures);
  const kept: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = Buffer.byteLength(lines[i]) + (kept.length > 0 ? 1 : 0);
    if (bytes + cost > GATE_DETAIL_MAX_BYTES) {
      if (kept.length === 0) return Buffer.from(lines[i]).subarray(-GATE_DETAIL_MAX_BYTES).toString("utf8").replace(/^�+/, "");
      break;
    }
    kept.unshift(lines[i]);
    bytes += cost;
  }
  return kept.join("\n");
}

/** A tsc diagnostic: a compile error is always the build's, whatever words its message carries. */
const TS_DIAGNOSTIC = /\berror TS\d+:/;
/** The step producers' own did-not-run markers (commit-message.ts typecheckStep / spawnFailureDetail, ci-parity's NOT_RUN). */
// runPreflightFast prefixes spawnFailureDetail with the step and command; script names can contain colons too.
const DID_NOT_RUN = /^[^\n]+: (?:NOT_RUN\b|SPAWN FAILURE — [^\n]+; the check did NOT run, so this is not a result about the code(?:\n|$))/;
/** scripts/claims-check.mjs's own line: claims ran out of time and none failed (W1-T17894). It never prints it beside a failure. */
const CLAIMS_NOT_RUN = /^claims-check: NOT_RUN -- /m;
const SANDBOX_START = /^bwrap: /m;
const SANDBOX_ERRNO = /\b(?:EPERM|EACCES|EROFS|ENOENT)\b/;
const SANDBOX_PATH = /(?:^|\/)(?:node_modules|\.cache|cache|\.swc|\.npm)(?:\/|$)/;

/** A failed assertion as node:assert, vitest and jest print it. Only a product's own step is asked: core's steps never run its tests. */
const FAILED_ASSERTION = /^\s*AssertionError\b|\bERR_ASSERTION\b/m;
/** The test runner's own count of failed tests: Vitest's "Tests  2 failed", node:test's "# fail 2". */
const FAILED_TESTS = /^\s*Tests\s+[1-9]\d* failed\b|^(?:#|\u2139) fail [1-9]\d*\s*$/m;
/** Vitest's warning that it runs on without its module cache. The tests did run, so the errno in it says nothing about the step. */
const VITEST_CACHE_WARNING = /\bfsModuleCache is enabled, but its directory\b/;

/** Whether a product's step ran and a test in it failed. That is the build's, whatever else the output names. */
function projectTestFailed(name: string, output: string): boolean {
  const detail = stripVTControlCharacters(output);
  return name.startsWith("project:") && !DID_NOT_RUN.test(detail) && (FAILED_ASSERTION.test(detail) || FAILED_TESTS.test(detail));
}

/**
 * W1-T10920 — a failed step its sandbox broke, not the build: a did-not-run marker on its first line, a claims check that
 * only ran out of time, a bwrap error, or a
 * path-qualified sandbox errno with no compiler diagnostic. The worker is never handed such a step to fix: it cannot, and since
 * 2026-10-19 every gate's typecheck failed this way while the worker's own `tsc` and CI's passed.
 */
export function gateStepIsEnvironment(detail: string): boolean {
  return environmentLineOf(detail) !== undefined;
}

/** The line {@link gateStepIsEnvironment} answers from, or undefined when the step is the build's own. */
function environmentLineOf(output: string): string | undefined {
  const detail = stripVTControlCharacters(output);
  if (TS_DIAGNOSTIC.test(detail)) return undefined;
  const lines = detail.split("\n");
  if (DID_NOT_RUN.test(detail)) return lines[0];
  return lines.find((line) => CLAIMS_NOT_RUN.test(line)) ?? lines.find((line) => SANDBOX_START.test(line)) ?? lines.find((line) => {
    if (VITEST_CACHE_WARNING.test(line)) return false;
    const paths = line.match(/(?:\/|(?:\.\/)?node_modules\/)[^\s'"`,;:)\]}]+/g) ?? [];
    const sandboxPath = paths.some((path) => within(path, HARNESS_ROOT.replace(/\/$/, "")) || within(path, "/tmp") || SANDBOX_PATH.test(path));
    const runtimeFailure = /(?:failed|failure|error|cannot|unable)/i.test(line) && /\b(?:swc|tsx)\b/i.test(line) && /\b(?:cache|ipc|listen|pipe)\b/i.test(line);
    return sandboxPath && (SANDBOX_ERRNO.test(line) || runtimeFailure);
  });
}

/** W1-T19005: npm's own report that `npm audit` never reached the registry. The gate's sandbox has no network, so the step gave no
 * answer about the build and never can here; hosted CI runs the same script. A found vulnerability prints neither line. */
export function gateStepNeedsNetwork(detail: string): boolean {
  return /^npm (?:error|ERR!) audit endpoint returned an error/m.test(detail) && /\bgetaddrinfo (?:EAI_AGAIN|ENOTFOUND)\b/.test(detail);
}

export interface PreopenGateOptions {
  history?: { stateDir: string; readRows: () => readonly Record<string, unknown>[] };
  /** Runs the fast gate in `cwd`; resolves when the child exits, whatever its status. */
  runGate?: (cwd: string) => Promise<GateRun>;
  readFile?: (path: string) => string;
  clock?: Clock;
  /** Ends the fast gate early, which then reads unmeasured. Only the default `runGate` honours it. */
  signal?: AbortSignal;
  /** W1-T8778: where `child_entry.spawned` goes. Default: the host ledger, best effort. Only the default `runGate` writes it. */
  log?: GateLog;
  /** W1-T9619: the default runner's sandbox; default {@link defaultGateContainment}. */
  contain?: GateContain;
  /** W1-T9602: the harness push gate; default the push leaf's own {@link runPushGate}, which calls `onScanned` as it says there. */
  runPushGate?: (cwd: string, onScanned?: (key: PushGateKeyFields) => void) => Promise<PushGateOutcome>;
  /** W1-T10267: the procfs-write census asked of the changed test files; default {@link changedProcfsWriteOffences}. */
  scanProcfsWrites?: (cwd: string) => string[];
  /** W1-T11257: the shadow producer audit; default {@link producerAudit} when the gate runner is the harness's own. */
  auditProducers?: (cwd: string) => Promise<ProducerAudit>;
  /** W1-T17962: where this build's hosted run goes, or undefined for a build that has none. Absent: no build has one. */
  hosted?: (cwd: string) => Promise<HostedGateRun | undefined>;
  /** W1-T18857: when a build waiting for its hosted answer asks for it; default the hosted gate's own times. */
  hostedLooks?: { firstLookMs: number; lookEveryMs: number };
  /** Where {@link PREOPEN_GATE_MODE_ENV} is read when the hosted answer could decide; default this process's own. */
  env?: NodeJS.ProcessEnv;
}

/** W1-T11257: run the shadow producer audit, recording a throw as unaudited; undefined when no audit applies. */
async function shadowProducerAudit(worktreePath: string, deps: PreopenGateOptions): Promise<ProducerAudit | undefined> {
  // An injected gate runner owns the whole gate; it gets the audit only when it injects one too.
  const audit = deps.auditProducers ?? (deps.runGate ? undefined : (cwd: string) => producerAudit(cwd));
  if (!audit) return undefined;
  try {
    return await audit(worktreePath);
  } catch (error) {
    return { audited: false, method: PRODUCER_AUDIT_METHOD, durationMs: 0, reason: `the producer audit threw: ${String((error as Error)?.message ?? error).slice(0, 160)}` };
  }
}

/** W1-T10267: fs entry points that block when handed a procfs path (same list as the W1-T3345 census). */
const PROCFS_WRITE_CALLS = ["mkdirSync", "mkdtempSync", "writeFileSync", "appendFileSync", "rmSync", "openSync", "createWriteStream", "cpSync"];
const PROCFS_WRITE_OPTION = /\b(?:dir|path|cwd|root|out|outDir)\s*:\s*["'`]\/proc\//;

/** W1-T10267: `file:line  text` for each line aiming a write-shaped call at procfs. Pure. */
export function procfsWriteOffences(files: readonly { name: string; text: string }[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    f.text.split("\n").forEach((raw, i) => {
      if (!raw.includes("/proc/")) return;
      if (PROCFS_WRITE_CALLS.some((c) => raw.includes(`${c}(`)) || PROCFS_WRITE_OPTION.test(raw)) out.push(`${f.name}:${i + 1}  ${raw.trim().slice(0, 120)}`);
    });
  }
  return out;
}

/** W1-T10267: scan the test files this branch changed against origin/main; an unreadable diff yields no offences (the hosted census still runs). */
export function changedProcfsWriteOffences(cwd: string): string[] {
  let names: string[];
  try {
    // Committed, staged and unstaged changes (merge-base against the working tree), plus untracked files:
    // the harness commits a worker's edits only after this gate, so a new test is not yet in any commit.
    const git = (args: string[]) => hostWorktreeGit(cwd, args, { timeout: 20_000 });
    const base = git(["merge-base", "origin/main", "HEAD"]).trim();
    const changed = git(["diff", "--name-only", "--diff-filter=AMRC", base, "--", "test/"]);
    const untracked = git(["ls-files", "--others", "--exclude-standard", "--", "test/"]);
    names = [...new Set(`${changed}\n${untracked}`.split("\n").map((n) => n.trim()))]
      .filter((n) => n.endsWith(".test.ts") && !n.endsWith("no-test-aims-a-write-at-procfs.test.ts"));
  } catch (error) {
    process.stderr.write(`preopen gate: procfs-write scan skipped, diff unreadable: ${String((error as Error)?.message ?? error).slice(0, 120)}\n`);
    return [];
  }
  const files: { name: string; text: string }[] = [];
  for (const name of names) {
    try { files.push({ name, text: readFileSync(join(cwd, name), "utf8") }); } catch (error) { process.stderr.write(`preopen gate: procfs-write scan skipped ${name}: ${String((error as NodeJS.ErrnoException)?.code ?? "unreadable")}\n`); }
  }
  return procfsWriteOffences(files);
}

export type GateLog = (step: string, extra?: Record<string, unknown>) => void;

/** The default `child_entry.spawned` writer: one ledger row, and a failure to write it is noted, never the gate's failure. */
export const ledgerGateLog: GateLog = (step, extra = {}) => {
  try {
    appendLedger(ledgerPathFor(loadConfig()), { run_id: `PREOPEN-GATE-${process.pid}`, task_id: "HARNESS", step, lane: "harness", ...extra });
  } catch (error) {
    process.stderr.write(`preopen gate: could not ledger ${step}: ${String((error as Error)?.message ?? error).slice(0, 120)}\n`);
  }
};

/** The harness's own `bin/rmd` (the checkout this module runs from): the gate's entry when no current bundle is. */
export const HARNESS_RMD = fileURLToPath(new URL("../../bin/rmd", import.meta.url));

/**
 * W1-T8920 / W1-T9619 — the command that runs the fast gate for `cwd`: the harness's rmd with `--repo-root <cwd>`,
 * for a consumer worktree and a core worktree alike. A worktree's own `bin/rmd` is never what runs.
 */
export function preopenGateCommand(cwd: string, harnessRmd: string = HARNESS_RMD, extraArgs: readonly string[] = []): { file: string; args: string[] } {
  return { file: harnessRmd, args: ["preflight", "--fast", "--repo-root", cwd, ...extraArgs] };
}

const HARNESS_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * W1-T8778 / W1-T9619 — the command that runs the fast gate: the HARNESS's precompiled run-task entry under plain
 * node when childEntryArgv finds one current, else {@link preopenGateCommand}'s harness `bin/rmd`, which starts tsx.
 * Either way `--repo-root <cwd>`. `child_entry.spawned` records which ran and why.
 */
export function preopenGateLaunch(
  cwd: string, log: GateLog = ledgerGateLog, harnessRmd: string = HARNESS_RMD, harnessRoot: string = HARNESS_ROOT,
  rowExtra: Record<string, unknown> = {}, extraArgs: readonly string[] = [],
): { file: string; args: string[] } {
  const launch = childEntryArgv(harnessRoot, "run-task", "src/run-task.ts", ["preflight", "--fast", "--repo-root", cwd, ...extraArgs], undefined, { log });
  const nodeArgs = launch.kind === "bundle" ? childHeapPolicyArgs() : [];
  log(CHILD_ENTRY_SPAWNED_STEP, { ...childEntrySpawnedRow("run-task", "preflight --fast", launch), ...rowExtra,
    node_args: nodeArgs, ...(launch.kind === "tsx" ? { node_args_unavailable: "tsx launcher" } : {}) });
  return launch.kind === "bundle" ? { file: process.execPath, args: [...nodeArgs, ...launch.argv] } : preopenGateCommand(cwd, harnessRmd, extraArgs);
}

/** W1-T9556: the plain-node runner that holds the gate's deadline on its own loop and kills the gate's process group. */
export const DEADLINE_RUNNER = fileURLToPath(new URL("../../scripts/run-with-deadline.mjs", import.meta.url));
/** Mirrors scripts/run-with-deadline.mjs: a deadline kill's exit status (coreutils `timeout`'s too) and its stderr line. */
export const GATE_DEADLINE_EXIT_CODE = 124;
export const GATE_DEADLINE_MARKER = "rmd-deadline-exceeded";
/** How long a group signalled SIGTERM at the deadline has to leave before it is SIGKILLed. A teardown grace, not a bound on the gate. */
export const GATE_KILL_GRACE_MS = 5_000;

/** A PATH lookup with no spawn: the first executable `name` on `pathEnv`, or `null`. */
export function findOnPath(name: string, pathEnv: string | undefined = process.env.PATH): string | null {
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here (absent or not executable): the next PATH entry is the answer, and none at all means `null`.
    }
  }
  return null;
}

let resolvedTimeoutBin: string | null | undefined;
/** coreutils `timeout`, resolved once per process; `null` where it is absent (macOS dev hosts). */
export function gateTimeoutBin(): string | null {
  if (resolvedTimeoutBin === undefined) resolvedTimeoutBin = findOnPath("timeout");
  return resolvedTimeoutBin;
}

/** Which enforcers are armed for a launch, outermost-first: what `child_entry.spawned` records as `deadline_enforced_by`. */
export function armedEnforcers(timeoutBin: string | null): GateDeadlineEnforcer[] {
  return timeoutBin ? ["timeout", "runner", "parent"] : ["runner", "parent"];
}

/** The runner argv that runs `file args` under an absolute `deadlineAt`, with coreutils `timeout` inside when present. */
export function deadlineRunnerArgs(file: string, args: readonly string[], deadlineAt: number, timeoutBin: string | null, runner: string = DEADLINE_RUNNER): string[] {
  return [runner, String(deadlineAt), String(GATE_KILL_GRACE_MS), ...(timeoutBin ? ["--kernel-timeout", timeoutBin] : []), "--", file, ...args];
}

/** Classify a finished gate child: a backstop kill by any enforcer is "fast gate exceeded its backstop". */
export function classifyGateExit(error: (Error & { code?: unknown; killed?: boolean }) | null, stderr: string): GateRun {
  if (!error) return { exitCode: 0 };
  const code = typeof error.code === "number" ? error.code : null;
  if (error.killed === true) return { exitCode: code, error: "fast gate exceeded its backstop", deadlineEnforcedBy: "parent" };
  if (code === GATE_DEADLINE_EXIT_CODE) {
    const by = new RegExp(`${GATE_DEADLINE_MARKER} enforced_by=(timeout|runner)`).exec(stderr)?.[1] as GateDeadlineEnforcer | undefined;
    return { exitCode: code, error: "fast gate exceeded its backstop", deadlineEnforcedBy: by ?? "timeout" };
  }
  return { exitCode: code, ...(code === null ? { error: error.message } : {}) };
}

// ── W1-T9619: THE GATE CHILD'S ENVIRONMENT AND SANDBOX ───────────────────────────────────────────────────────────

/**
 * Every variable a gate child may receive: the review proof children's list (W1-T6124) plus the host test-slot
 * pair, so the gate's typecheck still queues on the host-wide slot (the Codex writer's precedent, codexTestSlotArgs:
 * lock records only, no credential). Nothing else crosses — GH_TOKEN, GH_APP_*, provider keys stay with the daemon.
 */
export const PREOPEN_GATE_ENV_ALLOWLIST = [...PROOF_ENV_ALLOWLIST, TEST_SLOT_DIR_ENV, TEST_SLOTS_ENV] as const;
/** The name the ledger records for the allowlist; never its values. */
export const PREOPEN_GATE_ENV_ALLOWLIST_NAME = "PREOPEN_GATE_ENV_ALLOWLIST";

/** The gate child's environment: {@link proofChildEnv} with HOME at `home`, the slot pair, and nothing off the allowlist. */
export function preopenGateEnv(home: string, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set<string>(PREOPEN_GATE_ENV_ALLOWLIST);
  const env: NodeJS.ProcessEnv = proofChildEnv(home, parent);
  for (const key of [TEST_SLOT_DIR_ENV, TEST_SLOTS_ENV]) if (typeof parent[key] === "string") env[key] = parent[key];
  for (const key of Object.keys(env)) if (!allowed.has(key) || env[key] === undefined) delete env[key];
  return env;
}

export interface GateContainInput {
  cwd: string;
  /** The throwaway HOME, which also holds the gate's summary. */
  home: string;
  harnessRoot: string;
  /** The child's environment ({@link preopenGateEnv}). */
  env: NodeJS.ProcessEnv;
}

/** A sandbox: run `file ...argv <command>`, where `argv` ends in `--`. Or why there is none. */
export type GateContainment = { mode: "sandboxed"; file: string; argv: string[] } | { mode: "unavailable"; reason: string };
export type GateContain = (input: GateContainInput) => GateContainment | Promise<GateContainment>;

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * The bubblewrap argv for a gate child: {@link proofSandboxArgv}'s (worktree, its gitdir and HOME writable;
 * runtime, git common dir with its config masked and node_modules targets read-only; no network) plus the
 * harness's code read-only with its `.git` masked (its config can carry a credential-bearing remote) and the
 * host test-slot dir writable. Extra binds go before the proof binds, so a deeper proof bind lands on top.
 *
 * A read-only proof bind of a path AT OR UNDER the harness is dropped: the harness bind already shows that path,
 * read-only, as the host has it. Kept, it broke every gate from 2026-10-17 03:43Z: a worker worktree's
 * `node_modules` links to the run's engine tree's (the harness), itself a link to the managed checkout's install
 * (W1-T9738), and W1-T9860 binds that middle hop. bwrap resolves the hop's source to the install but mounts onto
 * the hop's DESTINATION, which inside the sandbox is the harness's absolute symlink, so the mount fails ENOENT (PR 12595).
 */
/** Folders Vite and Vitest write inside `node_modules` while they load a config and keep results. */
const TOOL_SCRATCH_DIRS = [".vite-temp", ".vite"] as const;

/**
 * W1-T19005: binds that give one gate its own copy of each tool scratch folder of a shared install. A product worktree's
 * `node_modules` links to an install that other worktrees use, mounted read-only here, so Vite could not write its bundled
 * config and no test or build step ran. Each folder is mounted from the gate's throwaway HOME: the install stays read-only
 * and no gate sees another's files. bwrap cannot create a mount point on a read-only bind, so the empty folder is made on
 * the host first. Where that fails there is no bind, and the step reads as broken by its sandbox, as before.
 */
function toolScratchBinds(cwd: string, home: string): string[] {
  const link = join(cwd, "node_modules");
  if (!existsSync(link)) return [];
  const install = realpathSync(link);
  if (within(install, realpathSync(cwd)) || !["vite", "vitest"].some((tool) => existsSync(join(install, tool)))) return [];
  return TOOL_SCRATCH_DIRS.flatMap((name) => {
    const shared = join(install, name);
    const own = join(realpathSync(home), ".rmd-tool-scratch", name);
    try {
      mkdirSync(shared, { recursive: true });
      if (!lstatSync(shared).isDirectory()) return [];
      mkdirSync(own, { recursive: true });
    } catch (error) {
      process.stderr.write(`preopen gate: no private ${name} for the shared install: ${String((error as NodeJS.ErrnoException)?.code ?? error)}\n`);
      return [];
    }
    return ["--bind", own, shared];
  });
}

/** End of the shared sandbox's /tmp mount and parent-directory prefix. Mount /tmp before
 * the extra harness binds, or a disk bind would hide a harness whose path is under /tmp. */
export function preopenSandboxBindStart(base: readonly string[]): number {
  const mount = base.findIndex((flag, i) => (flag === "--tmpfs" && base[i + 1] === "/tmp") || (flag === "--bind" && base[i + 2] === "/tmp"));
  if (mount < 0) throw Error("the proof sandbox has no private /tmp mount");
  let at = mount + (base[mount] === "--tmpfs" ? 2 : 3);
  while (base[at] === "--dir") at += 2;
  return at;
}

export function preopenGateSandboxArgv(input: GateContainInput, parentEnv: NodeJS.ProcessEnv = process.env): string[] {
  const base = proofSandboxArgv({ cwd: input.cwd, home: input.home, env: parentEnv });
  const harness = realpathSync(input.harnessRoot);
  const extra = [harness, ...proofLinkedModuleRoots(harness)].flatMap((path) => ["--ro-bind", path, path]);
  const slotsEnv = input.env[TEST_SLOT_DIR_ENV];
  const slots = typeof slotsEnv === "string" && existsSync(slotsEnv) && statSync(slotsEnv).isDirectory() ? realpathSync(slotsEnv) : undefined;
  if (slots !== undefined) extra.push("--bind", slots, slots);
  const masks: string[] = [];
  const dotGit = join(harness, ".git");
  if (existsSync(dotGit)) masks.push(...(lstatSync(dotGit).isDirectory() ? ["--tmpfs", dotGit] : ["--ro-bind", "/dev/null", dotGit]));
  const key = parentEnv.GH_APP_PRIVATE_KEY_PATH;
  const realKey = key && existsSync(key) ? realpathSync(key) : undefined;
  if (realKey !== undefined && [harness, ...(slots === undefined ? [] : [slots])].some((root) => within(realKey, root))) masks.push("--ro-bind", "/dev/null", realKey);
  const at = preopenSandboxBindStart(base);
  const chdir = base.lastIndexOf("--chdir");
  const proofBinds: string[] = [];
  for (let i = at; i < chdir; i += 3) {
    const [flag, from, to] = base.slice(i, i + 3) as [string, string, string];
    if (!(flag === "--ro-bind" && from === to && within(to, harness))) proofBinds.push(flag, from, to);
  }
  return [...base.slice(0, at), ...extra, ...proofBinds, ...toolScratchBinds(input.cwd, input.home), ...masks, ...base.slice(chdir)];
}

/** PRIMARY CONTROL: retained characters in a sandbox failure line on a ledger row. */
export const SANDBOX_FAILURE_TEXT_MAX = 160;

/** Keep the failure's identifying head and diagnostic tail within the same character bound. */
export function boundFailureLine(line: string, max = SANDBOX_FAILURE_TEXT_MAX): string {
  if (line.length <= max) return line;
  const head = Math.ceil((max - 1) / 2);
  const tail = max - head - 1;
  return `${line.slice(0, head)}…${line.slice(line.length - tail)}`;
}

/** A spawn failure's first useful line, bounded for a ledger row. */
function sandboxFailureText(error: unknown, binary: string): string {
  const err = error as NodeJS.ErrnoException & { stderr?: unknown };
  if (err.code === "ENOENT") return `${binary} is not installed`;
  const line = String(err.stderr ?? "").split("\n").find((l) => l.trim() !== "") ?? String(err.message ?? error);
  return boundFailureLine(line.trim());
}

/**
 * The real sandbox: refuse off Linux and for a worktree overlapping the harness checkout, build the argv, and
 * start it once around `node -e ""` (as the review proof children do), so a sandbox that cannot start is named
 * here and never read as the gate's own exit status. Async: the daemon's loop never waits on it.
 */
export async function defaultGateContainment(
  input: GateContainInput,
  { binary = PROOF_SANDBOX_BINARY, platform = process.platform, parentEnv = process.env }: { binary?: string; platform?: NodeJS.Platform; parentEnv?: NodeJS.ProcessEnv } = {},
): Promise<GateContainment> {
  if (platform !== "linux") return { mode: "unavailable", reason: `${binary} is Linux-only; this ${platform} host cannot contain the gate` };
  let argv: string[];
  try {
    const cwd = realpathSync(input.cwd);
    const harness = realpathSync(input.harnessRoot);
    if (within(cwd, harness) || within(harness, cwd)) return { mode: "unavailable", reason: "the worktree and the harness checkout overlap" };
    argv = preopenGateSandboxArgv(input, parentEnv);
  } catch (error) {
    return { mode: "unavailable", reason: `the sandbox argv could not be built: ${boundFailureLine(String((error as Error)?.message ?? error))}` };
  }
  return execFileRouted(binary, [...argv, process.execPath, "-e", ""], { cwd: input.cwd, env: input.env, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" }).then(
    (): GateContainment => ({ mode: "sandboxed", file: binary, argv }),
    (error: unknown): GateContainment => ({ mode: "unavailable", reason: `${binary} cannot start here (${sandboxFailureText(error, binary)})` }),
  );
}

export interface RunGateDeadline {
  /** The backstop; default {@link PREOPEN_GATE_BACKSTOP_MS}. */
  backstopMs?: number;
  /** coreutils `timeout`, or `null` for none; default {@link gateTimeoutBin}. */
  timeoutBin?: string | null;
  /** Where the absolute deadline is read from; default the system clock. */
  clock?: Clock;
  /** Ends the gate early: its whole process group is stopped, and the run settles once the group has left. */
  signal?: AbortSignal;
}

export interface RunGateContainment {
  /** Default {@link defaultGateContainment}. */
  contain?: GateContain;
  /** The environment the allowlist is cut from; default `process.env`. */
  parentEnv?: NodeJS.ProcessEnv;
  /** The harness checkout the gate's code comes from; default this module's own. */
  harnessRoot?: string;
  readFile?: (path: string) => string;
}

/** The summary file the harness asks the gate child to write, inside the harness-made HOME. */
export const GATE_SUMMARY_NAME = "preflight-summary.json";
/** W1-T11105: the step log the harness asks the gate child to append, beside its summary. */
export const GATE_STEP_LOG_NAME = "preflight-steps.ndjson";

/** One line of `rmd preflight --step-log`: a plan, a finished phase, or a finished fast-gate job. */
export type PreflightStepRecord = Record<string, unknown>;

/**
 * W1-T11105 — SHADOW ONLY: what a light gate (census counts plus every step but the census suites and rule-checks)
 * would have decided on this run, derived from the full gate's own step log. The full gate still decides.
 */
export type LightGateShadow =
  | { result: "pass" | "fail" | "unreached"; failed: string[]; unreached: string[]; durationMs: number; miss: boolean; wouldSaveMs?: number }
  | { unmeasured: string };

/** The records of a step log, or why it can't be read. */
export function readPreflightStepLog(
  file: string,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): PreflightStepRecord[] | { unreadable: string } {
  let text: string;
  try {
    text = readFile(file);
  } catch (e) {
    return { unreadable: `no readable step log (${(e as Error).message})` };
  }
  const records: PreflightStepRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const record: unknown = JSON.parse(line);
      if (record && typeof record === "object" && !Array.isArray(record)) records.push(record as PreflightStepRecord);
    } catch (error) {
      // A line the backstop kill tore mid-write names no finished unit, so the units it would have named read unreached.
      const torn = String((error as Error)?.message ?? error);
      records.push({ torn });
    }
  }
  return records;
}

/** W1-T17901: how long a gate waited for host memory, and, when it was cut off, what it was in and what it waited for. */
export interface GateProgress {
  memoryWaitedMs: number;
  /** The units begun and not ended, outermost first; absent once every one ended. */
  runningUnits?: string[];
  /** The wait still open when the gate ended. */
  waitingFor?: Record<string, unknown> & { for_ms: number };
}

/** What a step log says a gate was doing when it ended at `endedAt`; an unreadable log says nothing. */
export function gateProgress(log: PreflightStepRecord[] | { unreadable: string }, endedAt: number): GateProgress | undefined {
  if (!Array.isArray(log)) return undefined;
  const running: string[] = [];
  let memoryWaitedMs = 0;
  let open: { at: number; wait: Record<string, unknown> } | undefined;
  for (const record of log) {
    if (typeof record.started === "string") running.push(record.started);
    const ended = typeof record.ended === "string" ? running.lastIndexOf(record.ended) : -1;
    if (ended >= 0) running.splice(ended, 1);
    if (record.memory_wait === undefined || typeof record.at !== "number") continue;
    if (open !== undefined) memoryWaitedMs += Math.max(0, record.at - open.at);
    open = record.memory_wait !== null && typeof record.memory_wait === "object"
      ? { at: record.at, wait: record.memory_wait as Record<string, unknown> } : undefined;
  }
  const waitingFor = open === undefined ? undefined : { ...open.wait, for_ms: Math.max(0, endedAt - open.at) };
  return { memoryWaitedMs: memoryWaitedMs + (waitingFor?.for_ms ?? 0), ...(running.length > 0 ? { runningUnits: running } : {}), ...(waitingFor ? { waitingFor } : {}) };
}

/** W1-T17901: the progress fields on the `implement.preopen_gate` row. They decide nothing. */
function gateProgressLedgerFields(progress: GateProgress | undefined): Record<string, unknown> {
  if (progress === undefined) return {};
  return {
    memory_waited_ms: progress.memoryWaitedMs,
    ...(progress.runningUnits ? { ended_in: progress.runningUnits } : {}),
    ...(progress.waitingFor ? { ended_waiting_for_memory: progress.waitingFor } : {}),
  };
}

/**
 * W1-T11105: the light gate's verdict from the full run's step log. Its units are every planned phase but "fast",
 * every fast-gate job but {@link LIGHT_GATE_SKIPPED_JOBS}, and the census counts. Any failed unit fails it; a unit
 * the log never recorded leaves it unreached. `full` is the fast gate's own classification, and a step it left to hosted CI
 * for want of a network is no failure here either.
 */
export function deriveLightGate(
  log: PreflightStepRecord[] | { unreadable: string },
  full: Exclude<PreopenGateResult, { kind: "skipped" }>,
  lightMode = false,
  typecheckRecovered = false,
): LightGateShadow {
  if (!Array.isArray(log)) return { unmeasured: log.unreadable };
  const plan = log.find((record) => record.plan !== null && typeof record.plan === "object")?.plan as
    { phases?: unknown; fast_jobs?: unknown } | undefined;
  if (!plan || !Array.isArray(plan.phases)) return { unmeasured: "the step log names no plan" };
  const phases = plan.phases.map(String);
  const fastJobs = Array.isArray(plan.fast_jobs) ? plan.fast_jobs.map(String) : [];
  // W1-T19005: a product's preflight has one phase, its declared checks, and no fast tier. When the light set was asked for, that
  // phase is the whole gate; without this no product's gate could ever pass.
  const product = lightMode && phases.length === 1 && phases[0] === "default" && fastJobs.length === 0;
  if (!product && (!phases.includes("fast") || fastJobs.length === 0)) {
    return { unmeasured: "this preflight ran no fast tier, so a light gate would be the full gate" };
  }
  const latest = new Map<string, PreflightStepRecord>();
  for (const record of log) {
    if (typeof record.phase === "string") latest.set(`phase:${record.phase}`, record);
    else if (typeof record.job === "string") latest.set(record.job, record);
  }
  const units = [
    ...phases.filter((phase) => phase !== "fast").map((phase) => `phase:${phase}`),
    ...fastJobs.filter((job) => !LIGHT_GATE_SKIPPED_JOBS.includes(job)),
    ...(product ? [] : [CENSUS_COUNTS_STEP_JOB]),
  ];
  const offline = preopenGateStepDetail(full).offlineSteps ?? [];
  const failed: string[] = [];
  const unreached: string[] = [];
  let durationMs = 0;
  for (const unit of units) {
    const record = latest.get(unit);
    if (!record || typeof record.ok !== "boolean") {
      unreached.push(unit);
      continue;
    }
    if (typeof record.ms === "number" && Number.isFinite(record.ms)) durationMs += record.ms;
    if (record.ok) continue;
    const named = Array.isArray(record.failed) ? record.failed.map(String) : [];
    const outstanding = unit === "phase:default" && typecheckRecovered ? named.filter((step) => step !== "typecheck") : named;
    if (named.length > 0 && outstanding.every((step) => offline.includes(step))) continue;
    failed.push(...(unit.startsWith("phase:") && named.length > 0 ? outstanding : [unit]));
  }
  const result = failed.length > 0 ? "fail" : unreached.length > 0 ? "unreached" : "pass";
  const miss = result === "pass" && full.kind === "fail" && full.failedSteps.some((step) => LIGHT_GATE_SKIPPED_JOBS.includes(step));
  const saves = result === "pass" && (full.kind === "pass" || full.kind === "unmeasured");
  return { result, failed, unreached, durationMs, miss, ...(saves ? { wouldSaveMs: Math.max(0, full.durationMs - durationMs) } : {}) };
}

/**
 * W1-T11818: the gate's verdict when the child ran the light job set. The child's exit decides a failure or a
 * backstop kill exactly as before; a clean exit passes only if every light unit is recorded green in the step log.
 * A unit the log never recorded, or an unreadable log, is unmeasured, never a pass; a failed unit the exit missed fails.
 */
export function lightGateVerdict(
  fast: Exclude<PreopenGateResult, { kind: "skipped" }>,
  light: LightGateShadow | undefined,
): Exclude<PreopenGateResult, { kind: "skipped" }> {
  if (fast.kind !== "pass") return fast;
  const kept = { durationMs: fast.durationMs, ...(fast.offlineSteps ? { offlineSteps: fast.offlineSteps } : {}), ...(fast.containment ? { containment: fast.containment } : {}), ...(fast.sandboxMetrics ? { sandboxMetrics: fast.sandboxMetrics } : {}) };
  if (light === undefined) return { kind: "unmeasured", reason: "light gate: the child wrote no step log", ...kept };
  if ("unmeasured" in light) return { kind: "unmeasured", reason: `light gate: ${light.unmeasured}`, ...kept };
  if (light.result === "fail") return { kind: "fail", failedSteps: light.failed, ...kept };
  if (light.result === "unreached") return { kind: "unmeasured", reason: `light gate: no record of ${light.unreached.join(", ")}`, ...kept };
  return fast;
}

/** W1-T11818: in light mode there is no full run to compare with, so a saving or a miss is never claimed. */
function lightModeShadow(light: LightGateShadow | undefined): LightGateShadow | undefined {
  if (light === undefined || "unmeasured" in light) return light;
  return { result: light.result, failed: light.failed, unreached: light.unreached, durationMs: light.durationMs, miss: false };
}

/** W1-T11105: the light gate's shadow fields on the `implement.preopen_gate` row. */
export function lightGateLedgerFields(light: LightGateShadow | undefined): Record<string, unknown> {
  if (light === undefined) return {};
  if ("unmeasured" in light) return { light_unmeasured: light.unmeasured };
  return {
    light_result: light.result,
    light_failed: light.failed,
    light_unreached: light.unreached,
    light_duration_ms: light.durationMs,
    light_miss: light.miss,
    ...(light.wouldSaveMs === undefined ? {} : { light_would_save_ms: light.wouldSaveMs }),
  };
}

/** The unmeasured reason of a gate its caller stopped. */
export const GATE_STOPPED_EARLY = "the fast gate was stopped before it finished";

/** A build-info path can reject writes even when the parent directory passes the write probe. */
function unwritableTypecheckBuildInfo(detail: string): string[] | undefined {
  const [header, ...diagnostics] = detail.trimEnd().split("\n");
  if (header !== "typecheck: FAIL — tsc -p tsconfig.json --noEmit" || diagnostics.length === 0) return undefined;
  const paths = diagnostics.map((line) => /^error TS5033: Could not write file '([^']+)': .*\b(?:EACCES|EPERM|EROFS|EISDIR|permission denied|read-only file system|is a directory)\b/i.exec(line)?.[1]);
  return paths.every((path) => path !== undefined) ? paths : undefined;
}

function isOwnTypecheckBuildInfo(cwd: string, path: string): boolean {
  const stem = path.replace(/(?:\.\d+of\d+)?\.tsbuildinfo$/, ".tsbuildinfo");
  return stem === worktreeBuildInfoPath(cwd) || stem === join(cwd, WORKTREE_BUILDINFO_NAME);
}

/** Run the whole program cold through the normal preflight admission and compiler, with a private build-info path. */
const RECHECK_TYPECHECK = `
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
const { typecheckStep, defaultPreflightSpawn } = await import(process.argv[1]);
const cache = mkdtempSync(join(process.env.HOME, "typecheck-"));
const result = typecheckStep(process.cwd(), (file, args, options) =>
  defaultPreflightSpawn(file, [...args, "--incremental", "--tsBuildInfoFile", join(cache, "recheck.tsbuildinfo")], options), {}, () => false);
if (!result.ok) process.stdout.write(result.detail);
process.exitCode = result.ok ? 0 : 1;
`;

/** Redact the gate's private paths and secrets before bounding diagnostic output. */
function retainedGateDetail(detail: string, home: string): string {
  const hostHome = homedir();
  const redacted = redactProofOutput(detail).split(home).join("$GATE_HOME");
  return gateDetailTail(hostHome === "/" ? redacted : redacted.split(hostHome).join("$HOME"));
}

const LINT_PLAN_STEP = "lint-plan";
const LINT_PLAN_ARGS = ["--import", "tsx", "scripts/lint-plan-offline.mjs"];
const LINT_PLAN_SCRIPT = ["node", ...LINT_PLAN_ARGS, "--base", "origin/main", "--merge-base"].join(" ");
const CONSOLE_PARITY_STEP = "ci-checks:console-parity";
const CONSOLE_PARITY_REPORT = /^(?:console-parity: (?:\d+ COMMANDS verb|REFUSING)|UNMAPPED —|ADDED to the cli-only set)/m;
const CONSOLE_PARITY_PASS = /^console-parity: [1-9]\d* COMMANDS verb\(s\) — .* 0 unmapped\.$/m;

/** The worktree cut records its main SHA before the worker runs. Use it only to move a stale comparison forward. */
async function lintPlanRecheckBase(cwd: string, compared: string, signal?: AbortSignal): Promise<string | undefined> {
  const cut = readWorktreeBase(cwd);
  if (!cut || !/^[a-f0-9]{40}$/.test(cut) || cut.startsWith(compared)) return undefined;
  const git = (args: string[]) => hostWorktreeGitAsync(cwd, args, { signal, timeout: 2_000, configReadTimeoutMs: 2_000 });
  try {
    const previousFork = await git(["merge-base", compared, cut]);
    if (!previousFork.trim().startsWith(compared)) return undefined;
    const cutFork = await git(["merge-base", cut, "HEAD"]);
    if (cutFork.trim() !== cut) return undefined;
    const manifest = JSON.parse(await git(["show", "HEAD:package.json"]));
    if (manifest?.scripts?.["lint-plan:fast"] === LINT_PLAN_SCRIPT) return cut;
  } catch (error) {
    // An unreadable base or manifest leaves the original lint verdict in force.
    process.stderr.write(`preopen gate: could not verify the lint-plan recheck base (${(error as Error).name})\n`);
  }
  return undefined;
}

function applyLintPlanRecheck(run: GateRun, summary: Exclude<GateSummary, { unreadable: string }>): GateRun {
  const otherSteps = (steps: string[]) => steps.filter((step) => step !== LINT_PLAN_STEP);
  const failedSteps = otherSteps(summary.failedSteps);
  const failedDetail = { ...summary.failedDetail };
  delete failedDetail[LINT_PLAN_STEP];
  const environmentLine = { ...summary.environmentLine };
  delete environmentLine[LINT_PLAN_STEP];
  return {
    ...run, exitCode: failedSteps.length === 0 ? 0 : 1,
    summary: { ...summary, failedSteps, failedDetail, environmentLine,
      environmentSteps: otherSteps(summary.environmentSteps ?? []), offlineSteps: otherSteps(summary.offlineSteps ?? []) },
    stepLog: Array.isArray(run.stepLog) ? run.stepLog.map((record) => record.job === LINT_PLAN_STEP && record.ok === false
      ? { ...record, ok: true } : record) : run.stepLog,
  };
}

function applyConsoleParityRecheck(run: GateRun, summary: Exclude<GateSummary, { unreadable: string }>): GateRun {
  const otherSteps = (steps: string[]) => steps.filter((name) => name !== CONSOLE_PARITY_STEP);
  const failedSteps = otherSteps(summary.failedSteps);
  const failedDetail = { ...summary.failedDetail };
  delete failedDetail[CONSOLE_PARITY_STEP];
  const environmentLine = { ...summary.environmentLine };
  delete environmentLine[CONSOLE_PARITY_STEP];
  return {
    ...run, exitCode: failedSteps.length === 0 ? 0 : 1,
    summary: { ...summary, failedSteps, failedDetail, environmentLine,
      environmentSteps: otherSteps(summary.environmentSteps ?? []), offlineSteps: otherSteps(summary.offlineSteps ?? []) },
    stepLog: Array.isArray(run.stepLog) ? run.stepLog.map((record) => {
      if (record.ok !== false) return record;
      if (record.job === CONSOLE_PARITY_STEP) return { ...record, ok: true };
      if (record.phase !== "ci-checks" || !Array.isArray(record.failed) || !record.failed.includes(CONSOLE_PARITY_STEP)) return record;
      const failed = otherSteps(record.failed);
      return { ...record, failed, ok: failed.length === 0 };
    }) : run.stepLog,
  };
}

/**
 * `harnessRmd` given means the caller chose the launcher (tests): it is run as given and no bundle is considered.
 *
 * W1-T9556: the gate runs under scripts/run-with-deadline.mjs, so its deadline is held by a process whose loop is
 * idle — and by coreutils `timeout` inside it where present — rather than by this process's loop, which a sync
 * spawn or ledger read can freeze for minutes. execFile's own timeout stays as a third, later line.
 *
 * W1-T9619: the runner starts the sandbox, which starts the harness's gate entry; every process gets the
 * allowlisted environment and a throwaway HOME, removed when the gate settles.
 */
export function defaultRunGate(
  cwd: string, harnessRmd?: string, log?: GateLog, deadline: RunGateDeadline = {}, containment: RunGateContainment = {},
): Promise<GateRun> {
  const backstopMs = deadline.backstopMs ?? preopenGateHealth([], (deadline.clock ?? systemClock).now()).backstopMs;
  const timeoutBin = deadline.timeoutBin === undefined ? gateTimeoutBin() : deadline.timeoutBin;
  const startedAt = (deadline.clock ?? systemClock).now();
  const deadlineAt = startedAt + backstopMs;
  const harnessRoot = containment.harnessRoot ?? HARNESS_ROOT;
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}preopen-gate-home-`));
  const cleanup = () => dropGateHome(home);
  const run = (sandbox: GateContainment): Promise<GateRun> => {
    if (sandbox.mode !== "sandboxed") return Promise.resolve({ exitCode: null, error: `the gate could not be contained: ${sandbox.reason}`, containment: "unmeasured" });
    const summaryFile = join(home, GATE_SUMMARY_NAME);
    const stepLogFile = join(home, GATE_STEP_LOG_NAME);
    // Only our maintained launcher promises the new options. A caller-selected legacy launcher
    // keeps its existing argv contract and reports missing measurements explicitly.
    // W1-T11818: only our maintained launcher is asked for the light set, and RMD_PREOPEN_GATE=full restores today's gate.
    const lightMode = harnessRmd === undefined && (containment.parentEnv ?? process.env)[PREOPEN_GATE_MODE_ENV] !== "full";
    const extraArgs = ["--summary-file", summaryFile, ...(harnessRmd === undefined ? ["--sandbox-metrics", "--step-log", stepLogFile] : []), ...(lightMode ? ["--light"] : [])];
    const { file, args } = harnessRmd === undefined
      ? preopenGateLaunch(cwd, log, join(harnessRoot, "bin", "rmd"), harnessRoot, {
        deadline_enforced_by: armedEnforcers(timeoutBin), launcher: "harness", containment: "sandboxed", env_allowlist: PREOPEN_GATE_ENV_ALLOWLIST_NAME,
      }, extraArgs)
      : preopenGateCommand(cwd, harnessRmd, extraArgs);
    // A stop is a SIGTERM to the deadline runner, which ends the gate's whole process group before it exits.
    const launch = (file: string, args: string[]) => execFileRouted(process.execPath, deadlineRunnerArgs(sandbox.file, [...sandbox.argv, file, ...args], deadlineAt, timeoutBin),
      { cwd, env, encoding: "utf8", timeout: backstopMs + 2 * GATE_KILL_GRACE_MS, maxBuffer: 64 * 1024 * 1024, stop: deadline.signal });
    return launch(file, args).then(
      () => classifyGateExit(null, ""),
      (error: Error & { code?: unknown; killed?: boolean; stderr?: unknown }) => deadline.signal?.aborted
        ? { exitCode: null, error: GATE_STOPPED_EARLY } : classifyGateExit(error, String(error.stderr ?? "")),
    ).then(async (exited) => {
      const read = readGateSummary(summaryFile, startedAt, containment.readFile);
      const summary = exited.exitCode === 1 && exited.error === undefined ? read : undefined;
      const sandboxMetrics = read.sandboxMetrics ?? { sandbox_unmeasured: "unreadable" in read ? read.unreadable : "the child wrote no sandbox measurement" };
      // W1-T11105: read on every exit, so a gate the backstop ended still says which units finished.
      const stepLog = harnessRmd === undefined ? readPreflightStepLog(stepLogFile, containment.readFile) : undefined;
      let result: GateRun = { ...exited, containment: "sandboxed", sandboxMetrics, ...(summary ? { summary } : {}), ...(stepLog ? { stepLog } : {}), ...(lightMode ? { gateMode: "light" } : {}) };
      const stopped = () => deadline.signal?.aborted === true;
      if (!summary || "unreadable" in summary || stopped()) return result;
      if (summary.lintPlanMergeBase && harnessRmd === undefined) {
        const base = await lintPlanRecheckBase(cwd, summary.lintPlanMergeBase, deadline.signal);
        if (base && !stopped()) {
          const passed = await launch(process.execPath, [...LINT_PLAN_ARGS, "--base", base])
            .then(() => true, () => false);
          if (passed && !stopped()) result = applyLintPlanRecheck(result, summary);
        }
      }
      // A launcher failure can leave parity without a ratchet verdict. Ask only that check again, in the same sandbox.
      const current = result.summary;
      const parity = summary.failedDetail?.[CONSOLE_PARITY_STEP];
      if (current && !("unreadable" in current) && parity?.startsWith(`${CONSOLE_PARITY_STEP}: FAIL — predicts CI:`) &&
          !CONSOLE_PARITY_REPORT.test(parity) && !stopped()) {
        const passed = await launch("npm", ["run", "--silent", "console-parity"]).then(
          ({ stdout }) => CONSOLE_PARITY_PASS.test(stdout) && /^OK (?:— unchanged\.|\(with a recordable shrink above\)\.)$/m.test(stdout),
          () => false, // The original failure stands when the check still fails or cannot run.
        );
        if (passed && !stopped()) {
          const recovered = applyConsoleParityRecheck(result, current);
          const verdict = classifyGateRun(recovered, 0);
          const light = recovered.stepLog && deriveLightGate(recovered.stepLog, verdict, true);
          if (!lightMode || lightGateVerdict(verdict, light).kind !== "unmeasured") {
            result = recovered;
          }
        }
      }
      const paths = summary.unwritableTypecheckBuildInfo;
      if (paths === undefined || paths.some((path) => !isOwnTypecheckBuildInfo(cwd, path))) return result;
      return launch(process.execPath, ["--import", join(harnessRoot, "node_modules/tsx/dist/loader.mjs"),
        "--input-type=module", "-e", RECHECK_TYPECHECK, pathToFileURL(join(harnessRoot, "src/lib/commit-message.ts")).href])
        .then<GateRun, GateRun>(
          () => stopped() ? result : { ...result, typecheckRecovered: true },
          (error: { code?: unknown; stdout?: string }) => {
            const output = error.stdout;
            if (stopped() || error.code !== 1 || typeof output !== "string" || !output.startsWith("typecheck: ") ||
              !result.summary || "unreadable" in result.summary) return result;
            const { failedDetail } = result.summary;
            const typecheck = retainedGateDetail(`${failedDetail?.typecheck ?? ""}\n${output}`, home);
            return { ...result, summary: { ...result.summary, failedDetail: { ...failedDetail, typecheck } } };
          },
        );
    });
  };
  let env: NodeJS.ProcessEnv = {};
  let settled: Promise<GateRun>;
  try {
    env = preopenGateEnv(home, containment.parentEnv ?? process.env);
    const contain = containment.contain ?? ((input: GateContainInput) => defaultGateContainment(input, { parentEnv: containment.parentEnv }));
    const sandbox = contain({ cwd, home, harnessRoot, env });
    // A sandbox already in hand starts the child in this call, before the caller's loop can stall (W1-T9556).
    settled = sandbox instanceof Promise ? sandbox.then(run) : run(sandbox);
  } catch (error) {
    // A containment or launch that threw: no child started, so the gate is unmeasured with why, never a pass.
    cleanup();
    return Promise.resolve({ exitCode: null, error: `the gate could not start: ${boundFailureLine(String((error as Error)?.message ?? error))}` });
  }
  return settled.finally(cleanup);
}

/** The failing step names a summary at `summaryFile` records, if written at or after `startedAt`, or why it can't be read. */
export function readGateSummary(
  summaryFile: string,
  startedAt: number,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): GateSummary {
  let parsed: { ok?: unknown; finishedAt?: unknown; steps?: unknown; sandboxMetrics?: unknown };
  try {
    parsed = JSON.parse(readFile(summaryFile)) as typeof parsed;
  } catch (e) {
    return { unreadable: `no readable preflight summary (${(e as Error).message})` };
  }
  if (!parsed || typeof parsed !== "object") return { unreadable: "the preflight summary is not an object" };
  const finished = typeof parsed.finishedAt === "string" ? Date.parse(parsed.finishedAt) : NaN;
  if (!Number.isFinite(finished) || finished < startedAt) return { unreadable: "the preflight summary predates this gate run" };
  const steps = Array.isArray(parsed.steps) ? (parsed.steps as Array<{ name?: unknown; ok?: unknown; detail?: unknown }>) : [];
  const failed = steps.filter((s) => s && s.ok === false);
  // W1-T10920: the summary sits in the gate's throwaway HOME; its path names nothing the row should keep.
  const home = dirname(summaryFile);
  const hostHome = homedir();
  const failedDetail: Record<string, string> = {};
  const environmentSteps: string[] = [];
  const environmentLine: Record<string, string> = {};
  const scrubbed = (text: string): string => {
    const redacted = redactProofOutput(text).split(home).join("$GATE_HOME");
    return hostHome === "/" ? redacted : redacted.split(hostHome).join("$HOME");
  };
  const offlineSteps: string[] = [];
  let lintPlanMergeBase: string | undefined;
  const typechecks = failed.filter((step) => step.name === "typecheck");
  const typecheckDetail = typechecks.length === 1 ? typechecks[0]?.detail : undefined;
  const unwritableBuildInfo = typeof typecheckDetail === "string" ? unwritableTypecheckBuildInfo(typecheckDetail) : undefined;
  const failedSteps = failed.map((s) => {
    const name = typeof s.name === "string" && s.name ? s.name : "(unnamed step)";
    if (name === "project:unavailable") environmentSteps.push(name);
    if (typeof s.detail === "string" && s.detail.trim() !== "") {
      if (name === LINT_PLAN_STEP && s.detail.startsWith("lint-plan: FAIL — npm run --silent lint-plan:fast\n")) {
        lintPlanMergeBase = /^rmd lint-plan: \d+ task\(s\) checked \(\d+ new\/changed vs origin\/main at merge-base ([a-f0-9]{12})\)/m.exec(s.detail)?.[1];
      }
      if (gateStepNeedsNetwork(s.detail)) offlineSteps.push(name);
      else if (name !== "project:unavailable" && !projectTestFailed(name, s.detail)) {
        const line = environmentLineOf(s.detail);
        if (line !== undefined) {
          environmentSteps.push(name);
          environmentLine[name] = scrubbed(line).trim().slice(0, ENVIRONMENT_LINE_MAX_CHARS);
        }
      }
      failedDetail[name] = gateDetailTail(scrubbed(s.detail));
    }
    return name;
  });
  return {
    failedSteps,
    ...(Object.keys(failedDetail).length > 0 ? { failedDetail } : {}),
    ...(environmentSteps.length > 0 ? { environmentSteps } : {}),
    ...(Object.keys(environmentLine).length > 0 ? { environmentLine } : {}),
    ...(offlineSteps.length > 0 ? { offlineSteps } : {}),
    ...(unwritableBuildInfo ? { unwritableTypecheckBuildInfo: unwritableBuildInfo } : {}),
    ...(lintPlanMergeBase ? { lintPlanMergeBase } : {}),
    ...(parsed.sandboxMetrics === undefined ? {} : { sandboxMetrics: parseGateSandboxMeasurement(parsed.sandboxMetrics) }),
  };
}

/** The step a failed gate is handed back under when its summary named none. */
export const GATE_FAILED_NO_STEP_NAMED = "(the fast gate failed and its summary named no step)";

const API_CLIENT_STEP = "api-client-drift";
const API_CLIENT_SOURCE = "openapi/daemon.yaml";
const API_CLIENT_OUTPUT = "packages/api-client/src/schema.d.ts";

/**
 * W1-T20311: a stale generated API client needs no model. Regenerate it with the HARNESS's generator (the worktree supplies
 * only data) and commit that one file. True when a commit was made; only a second gate run says whether it healed anything.
 * Nothing is committed while {@link withoutLeftOutFiles} holds files aside: it puts the old index back over the commit.
 */
async function regenerateStaleApiClient(cwd: string, result: PreopenGateResult, signal?: AbortSignal): Promise<boolean> {
  if (result.kind !== "fail" || !result.failedDetail?.[API_CLIENT_STEP]?.includes(`${API_CLIENT_OUTPUT} is STALE`) || signal?.aborted) return false;
  const git = (args: string[]) => hostWorktreeGitAsync(cwd, args, { signal });
  const paths = [API_CLIENT_SOURCE, API_CLIENT_OUTPUT];
  try {
    if (Number(await git(["rev-list", "--count", "origin/main..HEAD"])) === 0) return false;
    const index = (await git(["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
    if (readdirSync(dirname(index)).some((name) => name.startsWith("rmd-left-out-"))) return false;
    // The generator follows links: neither path may lead out of the worktree.
    if (paths.some((path) => realpathSync(join(cwd, path)) !== join(realpathSync(cwd), path))) return false;
    if ((await git(["status", "--porcelain", "--", ...paths])) !== "") return false;
    await execFileRouted(process.execPath, [join(HARNESS_ROOT, "scripts", "generate-api-client.mjs")], { cwd, encoding: "utf8", timeout: 60_000 });
    await git(["commit", "-m", "chore(api-client): regenerate the client from openapi/daemon.yaml", "--", API_CLIENT_OUTPUT]);
    return true;
  } catch (error) {
    // The gate's failure stands and goes back to the worker.
    process.stderr.write(`preopen gate: could not regenerate ${API_CLIENT_OUTPUT}: ${boundFailureLine(String((error as Error)?.message ?? error))}\n`);
    return false;
  }
}

/** The two subject rules a rewording satisfies without judging what the subject says. */
const REWORDABLE_RULE = /\[subject-(?:case|full-stop)\]/;
const EMITTER_SUBJECT_CASE = /^commit \d+\/\d+ \(subject-case\): subject does not start lower-case: /m;

/** `message` with a lower-case start and no closing full stop on its Conventional Commits subject; otherwise unchanged. */
function rewordedMessage(message: string): string {
  return message.replace(/^([a-z]+(?:\([^)\n]*\))?!?: )(.+)/, (header: string, prefix: string, subject: string) => {
    const open = subject.replace(/[.\s]+$/, "");
    // An acronym or an id ("CI", "P77") is lowered whole; any other word only loses its capital.
    const fixed = open.replace(/^\p{Lu}[^\s]*/u, (word) => /\p{Ll}/u.test(word) ? word[0]!.toLowerCase() + word.slice(1) : word.toLowerCase());
    return fixed === "" ? header : prefix + fixed;
  });
}

function rewordedEmitterMessage(message: string): string {
  return message.replace(/^([a-z][a-z0-9-]*(?:\([^\n)]*\))?!?:[^\S\n]*)(\S[^\n]*)/,
    (header: string, prefix: string, subject: string) => isWipSubject(header) ? header : prefix + normalizeSubjectCase(subject));
}

/**
 * A case refusal from emitter-checks or a case or full stop refusal from commitlint needs no model. Each affected commit is
 * written again with the same tree, parents and author; index and files are not touched. A commit any remote holds is
 * never rewritten. Returns how many were reworded; only a second gate run says whether that healed anything.
 */
async function rewordRefusedSubjects(cwd: string, result: PreopenGateResult, signal?: AbortSignal): Promise<number> {
  if (result.kind !== "fail" || signal?.aborted) return 0;
  const commitlint = REWORDABLE_RULE.test(result.failedDetail?.commitlint ?? "");
  const emitter = result.failedSteps.includes("emitter-checks") && EMITTER_SUBJECT_CASE.test(result.failedDetail?.["emitter-checks"] ?? "");
  if (!commitlint && !emitter) return 0;
  const git = (args: string[], extra: { env?: NodeJS.ProcessEnv; input?: string } = {}) => hostWorktreeGitAsync(cwd, args, { signal, ...extra });
  const lines = (text: string) => text.split("\n").filter(Boolean);
  try {
    const head = (await git(["rev-parse", "HEAD"])).trim();
    const local = new Set(lines(await git(["rev-list", head, "--not", "--remotes"])));
    const rewritten = new Map<string, string>();
    let reworded = 0;
    for (const sha of lines(await git(["rev-list", "--reverse", "--topo-order", `origin/main..${head}`]))) {
      const raw = await git(["cat-file", "commit", sha]);
      const split = raw.indexOf("\n\n");
      const headers = raw.slice(0, split).split("\n");
      const message = raw.slice(split + 2);
      const parents = headers.filter((line) => line.startsWith("parent ")).map((line) => line.slice("parent ".length));
      const rewordedForCommitlint = commitlint ? rewordedMessage(message) : message;
      const next = emitter && parents.length <= 1 ? rewordedEmitterMessage(rewordedForCommitlint) : rewordedForCommitlint;
      if (next === message && !parents.some((parent) => rewritten.has(parent))) continue;
      if (!local.has(sha)) return 0;
      const author = /^author (.*) <(.*)> (\d+ [+-]\d{4})$/m.exec(headers.join("\n"))!;
      const committer = /^committer (.*) <(.*)> (\d+ [+-]\d{4})$/m.exec(headers.join("\n"))!;
      const tree = headers[0]!.slice("tree ".length);
      const written = await git(["commit-tree", tree, ...parents.flatMap((parent) => ["-p", rewritten.get(parent) ?? parent]), "-F", "-"],
        { input: next, env: {
          GIT_AUTHOR_NAME: author[1], GIT_AUTHOR_EMAIL: author[2], GIT_AUTHOR_DATE: `@${author[3]}`,
          GIT_COMMITTER_NAME: committer[1], GIT_COMMITTER_EMAIL: committer[2], GIT_COMMITTER_DATE: `@${committer[3]}`,
        } });
      rewritten.set(sha, written.trim());
      if (next !== message) reworded++;
    }
    if (reworded > 0) await git(["update-ref", "HEAD", rewritten.get(head)!, head]);
    return reworded;
  } catch (error) {
    // The gate's failure stands and goes back to the worker.
    process.stderr.write(`preopen gate: could not reword the commit subjects: ${boundFailureLine(String((error as Error)?.message ?? error))}\n`);
    return 0;
  }
}

/**
 * The fast gate's answer for a build's worktree. A stale generated client is regenerated, a refused commit subject is
 * reworded, and the whole gate asked again;
 * an answer that measured nothing never replaces the failure the first run saw.
 */
export async function runPreopenGate(worktreePath: string, deps: PreopenGateOptions = {}): Promise<PreopenGateResult> {
  // Read here, once: both runs are judged by the same history, and the loop pays for one read.
  let rows: readonly Record<string, unknown>[];
  try {
    rows = deps.history?.readRows() ?? [];
  } catch (error) {
    return { kind: "unmeasured", reason: `pre-open gate admission failed: ${String(error)}`, durationMs: 0 };
  }
  const first = await runPreopenGateOnce(worktreePath, deps, rows);
  const regenerated = await regenerateStaleApiClient(worktreePath, first, deps.signal);
  const reworded = await rewordRefusedSubjects(worktreePath, first, deps.signal);
  if (!regenerated && reworded === 0) return first;
  const second = await runPreopenGateOnce(worktreePath, deps, rows);
  const answer = second.kind === "pass" || second.kind === "fail" ? second : first;
  return { ...answer, durationMs: first.durationMs + second.durationMs,
    ...(regenerated ? { regenerated: [API_CLIENT_OUTPUT] } : {}), ...(reworded > 0 ? { reworded } : {}) };
}

/**
 * Run the fast gate in a build's worktree and classify the result. Pass and fail are the child's exit status
 * (0 and 1) as the harness observed it; any other status, a deadline kill or a missing sandbox is unmeasured.
 */
async function runPreopenGateOnce(worktreePath: string, deps: PreopenGateOptions, rows: readonly Record<string, unknown>[]): Promise<PreopenGateResult> {
  const clock = deps.clock ?? systemClock;
  const now = () => clock.now();
  const startedAt = now();
  let health: PreopenGateHealth;
  let lease: InflightLockHandle | undefined;
  try {
    const stateDir = deps.history?.stateDir;
    health = preopenGateHealth(rows, startedAt);
    if (health.state === "unhealthy" && stateDir) {
      try {
        lease = acquireInflightLock(join(stateDir, "preopen-canary"), "gate", { run_id: `preopen-${process.pid}-${startedAt}` });
      } catch (error) {
        if (!(error instanceof InflightLockError)) throw error;
        return { kind: "skipped", reason: "gate-unhealthy", durationMs: 0,
          backstopMs: health.backstopMs, backstopBasis: health.backstopBasis, canary: false };
      }
    }
  } catch (error) {
    return { kind: "unmeasured", reason: `pre-open gate admission failed: ${String(error)}`, durationMs: 0 };
  }
  let beside: HostedBeside | undefined;
  try {
    // A gate with no hosted run starts its child at once, as it always did.
    beside = deps.hosted ? await startHostedBeside(worktreePath, deps.hosted, deps, clock) : undefined;
    const asked = now();
    const decision = beside ? await decideBesidePrePush(beside, health.state === "unhealthy" ? "the host's gate is on trial" : hostedGateStanding(rows, asked), deps) : undefined;
    // The first time, a part gets the time after which it would end itself (HOSTED_LIMITS).
    if (beside) beside.suitesWaitMs = hostedSuitesWaitMs(rows, asked) ?? HOSTED_LIMITS.endMs;
    // A hosted answer's gate time is the wait for it, not what the pre-push checks took beyond that.
    const waitedMs = decision?.run ? decision.record.waitedMs ?? 0 : 0;
    const measured = await measurePreopenGate(worktreePath, deps, health.backstopMs, beside ? now() - waitedMs : startedAt, beside, decision?.run);
    const result = beside ? await withHosted(measured, beside, decision, clock) : measured;
    // An injected runner without history owns its deadline; do not claim a bound it did not use.
    if (deps.runGate && !deps.history) return result;
    return { ...result, backstopMs: health.backstopMs, backstopBasis: health.backstopBasis, canary: lease !== undefined };
  } finally {
    lease?.release();
    beside?.over.abort();
    // A gate that threw still takes its scratch ref down.
    await beside?.gate.finish(true);
  }
}

interface PrePushAnswer { asked: PushGateOutcome; durationMs: number }

/**
 * W1-T17962: the hosted run of one gate, the head it was sent, and the host's own fast-gate result. `suites` is the wait for
 * the run's suite reports, which goes on beside the host's own checks; `over` ends it with the gate.
 */
interface HostedBeside {
  gate: HostedGate; sentHead?: string; hostResult?: PreopenGateResult["kind"];
  /** The pre-push checks beside the hosted run, and their answer once it was waited for; undefined when they threw. */
  asking?: Promise<PrePushAnswer | undefined>;
  prePush?: PrePushAnswer;
  suitesWaitMs?: number; suites?: Promise<HostedSuites | undefined>; over: AbortController;
}

/** `measured` with what the hosted run said: its record for the row, and the older tests the build broke as failed steps. */
async function withHosted(measured: PreopenGateResult, beside: HostedBeside, decision: HostedDecision | undefined, clock: Clock): Promise<PreopenGateResult> {
  const record = await beside.gate.finish();
  const doneAt = clock.now();
  const suites = await beside.suites;
  const hosted = { ...record, hostResult: beside.hostResult, ...decision?.record, ...(suites ? { suites: { ...suites, waitedMs: clock.now() - doneAt } } : {}) };
  const broken = suites?.broken ?? [];
  if (broken.length === 0 || (measured.kind !== "pass" && measured.kind !== "fail")) return { ...measured, hosted };
  const failed = measured.kind === "fail" ? measured : { failedSteps: [], failedDetail: {} };
  const details = broken.slice(0, BROKEN_SUITES_WITH_DETAIL).map((suite) => [brokenSuiteStep(suite), brokenSuiteDetail(suite)]);
  return { ...measured, kind: "fail", failedSteps: [...failed.failedSteps, ...broken.map(brokenSuiteStep)],
    failedDetail: { ...failed.failedDetail, ...Object.fromEntries(details) }, hosted };
}

/** BACKSTOP: how many broken tests are handed back with what they said, so that the prompt stays readable. The others are named. */
const BROKEN_SUITES_WITH_DETAIL = 10;
const brokenSuiteStep = ({ suite }: FailingSuite): string => `${BROKEN_SUITE_STEP}${suite}`;

/** What a broken test said, and every title when its cut text lost one. It comes from outside, so it is redacted and cut here again. */
function brokenSuiteDetail({ titles, detail }: FailingSuite): string {
  const whole = titles.every((title) => detail.includes(title));
  return gateDetailTail(redactProofOutput([detail, ...(whole ? [] : titles.map((title) => `✖ ${title}`))].join("\n")));
}

/** One head in this many is still judged by both gates, so that a hosted gate that has gone wrong is seen. */
export const HOSTED_GATE_COMPARE_ONE_IN = 10;

type HostedDecision = { run?: GateRun; record: Pick<HostedGateRecord, "decidedBy" | "hostDecides" | "waitedMs"> };

/**
 * What {@link decideByHosted} says, once the pre-push checks have ended too. They end before a host's gate starts, whenever it
 * turns out to be needed: both keep the processor busy, and that gate's time sets its own limit. A stop waits for neither.
 */
async function decideBesidePrePush(beside: HostedBeside, standing: HostedGateStanding | string, deps: PreopenGateOptions): Promise<HostedDecision> {
  const decision = await decideByHosted(beside, standing, deps);
  beside.prePush = await unlessStopped(async () => beside.asking, deps.signal);
  if (decision.run && deps.signal?.aborted) return { run: { exitCode: null, error: GATE_STOPPED_EARLY }, record: { waitedMs: decision.record.waitedMs } };
  return decision;
}

/**
 * W1-T18857: the hosted answer as the gate's own run, or why the host's gate has to run. A run that is `undefined` means it does.
 * The answer is taken for a pass and for a failure: both went through the rules the host's light gate is judged by.
 */
async function decideByHosted({ gate, sentHead }: HostedBeside, standing: HostedGateStanding | string, deps: PreopenGateOptions): Promise<HostedDecision> {
  const host = (hostDecides: string, waitedMs?: number): HostedDecision =>
    ({ record: { decidedBy: "host", hostDecides, ...(waitedMs === undefined ? {} : { waitedMs }) } });
  if (typeof standing === "string") return host(standing);
  if ((deps.env ?? process.env)[PREOPEN_GATE_MODE_ENV] === "full") return host(`${PREOPEN_GATE_MODE_ENV}=full asks for the full gate`);
  if (sentHead === undefined) return host("nothing was sent");
  if (!standing.decides) return host(standing.reason!);
  if (Number.parseInt(sentHead.slice(0, 8), 16) % HOSTED_GATE_COMPARE_ONE_IN === 0) return host("this head compares the two gates");
  const answer = await gate.wait({ waitMs: standing.waitMs, signal: deps.signal, ...deps.hostedLooks });
  if (deps.signal?.aborted) return { run: { exitCode: null, error: GATE_STOPPED_EARLY }, record: { waitedMs: answer.waitedMs } };
  if (answer.verdict === undefined || answer.files === undefined) return host(`no hosted answer: ${answer.outcome}: ${answer.reason}`, answer.waitedMs);
  if (answer.verdict.result === "unmeasured") return host(`the hosted gate measured nothing: ${answer.verdict.reason}`, answer.waitedMs);
  return { run: hostedGateRun(answer.files), record: { decidedBy: "hosted", waitedMs: answer.waitedMs } };
}

/**
 * W1-T17962: start the pre-push checks that guard the real push, and send the head to GitHub's runner as soon as their secret
 * scan has passed. The other checks go on beside the hosted run. Undefined for a build that has no hosted run.
 */
async function startHostedBeside(worktreePath: string, hosted: NonNullable<PreopenGateOptions["hosted"]>, deps: PreopenGateOptions, clock: Clock): Promise<HostedBeside | undefined> {
  const over = new AbortController();
  const unsent = (reason: string): HostedGate => {
    const answer = () => Promise.resolve<HostedGateRecord>({ outcome: "not_pushed", reason });
    return { wait: answer, finish: answer, suites: () => Promise.resolve(undefined) };
  };
  try {
    const run = await hosted(worktreePath);
    if (run === undefined) return undefined;
    const first = await unlessStopped(async () => {
      const from = clock.now();
      let passed = (_key: PushGateKeyFields): void => {};
      const scanned = new Promise<PushGateKeyFields>((resolve) => { passed = resolve; });
      const asked = (deps.runPushGate ?? ((cwd, onScanned) => runPushGate(cwd, { onScanned })))(worktreePath, passed)
        .then((outcome): PrePushAnswer => ({ asked: outcome, durationMs: clock.now() - from }));
      const asking = asked.catch(() => undefined /* Checks that threw judged nothing: they are asked again where their answer is needed. */);
      return Promise.race([scanned.then((key) => ({ key, asking })), asked.then((ended) => ({ ended, asking }))]);
    }, deps.signal);
    if (first === undefined) return { over, gate: unsent("the build was stopped") };
    if ("key" in first) return { over, asking: first.asking, sentHead: first.key.head, gate: startHostedGate(run, first.key, classifyHostedGate, clock) };
    const { asked } = first.ended;
    return { over, asking: first.asking, gate: unsent(`the pre-push checks did not pass: ${asked.kind === "skipped" ? asked.reason : asked.kind}`) };
  } catch (error) {
    // The host's gate runs whatever happened here, and the row says why nothing was sent.
    return { over, gate: unsent(`the hosted run could not be prepared: ${boundFailureLine(String((error as Error)?.message ?? error))}`) };
  }
}

/** `work`'s value, or undefined once `signal` aborts; the work then goes on alone. A restart must not wait for these checks. */
async function unlessStopped<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (signal === undefined) return work();
  if (signal.aborted) return undefined;
  let stop = (): void => {};
  const stopped = new Promise<undefined>((resolve) => { stop = () => resolve(undefined); });
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([work(), stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** A hosted run's files as the gate run they record. */
function hostedGateRun(files: HostedGateFiles): GateRun {
  return { exitCode: files.exitCode, gateMode: "light", summary: readGateSummary("/hosted/summary.json", 0, () => files.summary),
    stepLog: readPreflightStepLog("steps.ndjson", () => files.stepLog ?? "") };
}

/** The fast tier's own words for a step whose script the head's package.json does not define (ci-parity.ts runPreflightFast). */
const SCRIPT_MISSING_MARKER = "SCRIPT MISSING";

/**
 * W1-T18857: the failed steps whose script this head's package.json does not have. The hosted harness is main's newest commit, so
 * a head that is minutes behind it can lack a check that main just got. That says nothing about the head.
 */
function stepsNewerThanHead(summary: string): string[] {
  const { steps } = JSON.parse(summary) as { steps?: unknown };
  return (Array.isArray(steps) ? steps as Array<{ name?: unknown; ok?: unknown; detail?: unknown }> : [])
    .filter((step) => step?.ok === false && String(step.detail).includes(SCRIPT_MISSING_MARKER)).map((step) => String(step.name));
}

/** W1-T17962: a hosted run's files, judged by the rules the host's own light gate is judged by. */
export function classifyHostedGate(files: HostedGateFiles): HostedGateVerdict {
  const run = hostedGateRun(files);
  const ran = classifyGateRun(run, 0);
  const newer = ran.kind === "fail" ? stepsNewerThanHead(files.summary) : [];
  if (newer.length > 0) return { result: "unmeasured", failedSteps: [], reason: `this head does not have the script of ${newer.join(", ")}` };
  const verdict = lightGateVerdict(ran, deriveLightGate(run.stepLog!, ran));
  return { result: verdict.kind, failedSteps: verdict.kind === "fail" ? verdict.failedSteps : [], ...(verdict.kind === "unmeasured" ? { reason: verdict.reason } : {}) };
}

async function measurePreopenGate(worktreePath: string, deps: PreopenGateOptions, backstopMs: number, startedAt: number, beside?: HostedBeside, given?: GateRun): Promise<PreopenGateResult> {
  const now = () => (deps.clock ?? systemClock).now();
  // W1-T18857: a hosted answer that decides is judged below exactly as the host's own run is.
  const run = given ?? await (deps.runGate ?? ((cwd) => defaultRunGate(cwd, undefined, deps.log, { backstopMs, clock: deps.clock, signal: deps.signal }, { contain: deps.contain, readFile: deps.readFile })))(worktreePath);
  const endedAt = now();
  // W1-T17962: one look for the hosted answer, beside the checks below. An unfinished run is not waited for.
  void beside?.gate.finish(deps.signal?.aborted);
  const classified = classifyGateRun(run, endedAt - startedAt);
  // W1-T11818: when the child ran the light job set, that run is the gate and the step log decides whether it passed.
  const lightMode = run.gateMode === "light";
  // W1-T11105: the light gate's shadow is judged against the fast gate alone, before procfs or the push gate add steps.
  const derived = run.stepLog === undefined ? undefined : deriveLightGate(run.stepLog, classified, lightMode, run.typecheckRecovered);
  const fast = lightMode ? lightGateVerdict(classified, derived) : classified;
  if (beside && given === undefined) beside.hostResult = fast.kind;
  const light = lightMode ? lightModeShadow(derived) : derived;
  const progress = run.stepLog === undefined ? undefined : gateProgress(run.stepLog, endedAt);
  const lightShadow = <R extends PreopenGateResult>(result: R): R => ({
    ...result, ...(light === undefined ? {} : { light }), ...(lightMode ? { gateMode: "light" as const } : {}),
    ...(progress === undefined ? {} : { progress }), ...(run.typecheckRecovered ? { typecheckRecovered: true } : {}),
  });
  if (fast.kind === "unmeasured") return lightShadow(fast);
  if (beside) {
    beside.suites = beside.gate.suites({ waitMs: beside.suitesWaitMs!, lookEveryMs: deps.hostedLooks?.lookEveryMs,
      signal: AbortSignal.any([beside.over.signal, ...(deps.signal ? [deps.signal] : [])]) });
  }
  // W1-T11257: in shadow, recorded beside the gate's own verdict and never handed to the worker.
  const audited = await shadowProducerAudit(worktreePath, deps);
  const shadow = <R extends PreopenGateResult>(result: R): R => {
    const lit = lightShadow(result);
    return audited === undefined ? lit : { ...lit, producerAudit: audited };
  };
  // W1-T10267: a procfs write in a changed test blocks until timeout-minutes in CI; refuse it here, before a PR opens.
  const procfs = (deps.scanProcfsWrites ?? changedProcfsWriteOffences)(worktreePath);
  if (procfs.length > 0) {
    const steps = [...(fast.kind === "fail" ? fast.failedSteps : []), `procfs-write: a test aims a write-shaped call at /proc (it blocks, use a FILE where a directory must be): ${procfs.join("; ")}`];
    return shadow({ kind: "fail", failedSteps: steps, durationMs: fast.durationMs, ...preopenGateStepDetail(fast), ...(fast.containment ? { containment: fast.containment } : {}), ...(fast.sandboxMetrics ? { sandboxMetrics: fast.sandboxMetrics } : {}) });
  }
  // W1-T9602: the same harness push gate the push leaf runs, asked now on the clean committed tree. A pass is
  // recorded and the push of that identical tree reuses it; a refusal joins the steps handed back, as push-gate.
  // A verdict the hosted run was started beside is about this same head, and is not asked for twice.
  const pushStarted = now();
  const beforehand = beside?.prePush?.asked.kind === "skipped" ? undefined : beside?.prePush;
  const asked = beforehand?.asked ?? await (deps.runPushGate ?? ((cwd) => runPushGate(cwd)))(worktreePath);
  const pushGate: PreopenPushGate = {
    outcome: asked.kind,
    durationMs: beforehand?.durationMs ?? now() - pushStarted,
    ...(asked.kind === "pass" ? { reused: asked.reused } : asked.kind === "skipped" ? { reason: asked.reason } : {}),
    ...(asked.key ? { key: asked.key } : {}),
  };
  if (asked.kind !== "refused") return shadow({ ...fast, pushGate });
  const failedSteps = [...(fast.kind === "fail" ? fast.failedSteps : []), `${PUSH_GATE_STEP_NAME}: ${asked.detail}`];
  return shadow({ kind: "fail", failedSteps, durationMs: fast.durationMs, ...preopenGateStepDetail(fast), ...(fast.containment ? { containment: fast.containment } : {}), ...(fast.sandboxMetrics ? { sandboxMetrics: fast.sandboxMetrics } : {}), pushGate });
}

/**
 * W1-T10920: a result's step detail — each failed step's tail-bounded detail and the steps the gate's own sandbox broke.
 * Carried onto a result the procfs or push gate rebuilt, and recorded on the `implement.preopen_gate` row. Empty for a pass.
 */
export function preopenGateStepDetail(result: PreopenGateResult): GateStepDetail {
  if (result.kind === "skipped") return {};
  const offline = result.offlineSteps ? { offlineSteps: result.offlineSteps } : {};
  if (result.kind === "pass") return offline;
  return { ...offline, ...(result.failedDetail ? { failedDetail: result.failedDetail } : {}), ...(result.environmentSteps ? { environmentSteps: result.environmentSteps } : {}),
    ...(result.environmentLine ? { environmentLine: result.environmentLine } : {}) };
}

/** `rmd check-proof` exit 1: an executed proof failed. The only verdict that blames the worker's tree. */
const FILED_PROOF_FAILED_EXIT = 1;
/** `rmd check-proof` exit 3: no test holds the proof's title. */
const FILED_PROOF_NO_TEST_EXIT = 3;

/**
 * The task's own filed `grep:` proofs, asked at the worker's head after the base gate. A proof that matches nothing
 * there (a criterion label the worker never wrote) is one named failed step in the existing repair round, instead of
 * a terminal `pr_open.refused` branch-gap at open. Only `grep:` proofs run (a suite proof is costly and PR open runs
 * it); a pass or an inconclusive run adds nothing. A gate that measured nothing is returned as it was.
 *
 * W1-T18788: a build that left files out of its commit has every filed proof run here, suite proofs too. One that passed
 * for the worker only beside such a file fails at open, when nobody is left to fix it.
 */
export function withFiledProofCheck(
  baseGate: (worktreePath: string, signal?: AbortSignal) => Promise<PreopenGateResult>,
  criteria: readonly AcceptanceCriterion[],
  runProof: AsyncOpenPullRequestProofRunner,
  target?: SuiteRegistryTarget,
  leftFilesOut: () => boolean = () => false,
): (worktreePath: string, signal?: AbortSignal) => Promise<PreopenGateResult> {
  return async (worktreePath, signal) => {
    const base = await baseGate(worktreePath, signal);
    if (base.kind === "unmeasured" || base.kind === "skipped") return base;
    const misses: string[] = [];
    for (const criterion of criteria) {
      if (criterion.satisfied_by) continue;
      const proof = criterion.proof.trim();
      const kind = parseWhitelistedProof(proof, target)?.kind;
      if (kind !== "grep" && (kind === undefined || !leftFilesOut())) continue;
      const run = await runProof(proof, undefined, worktreePath, target);
      // A suite proof that finds no test here is refused at open too: its test file may be the one left out.
      const missed = run.status === FILED_PROOF_FAILED_EXIT || (kind !== "grep" && run.status === FILED_PROOF_NO_TEST_EXIT);
      if (!missed || run.error || run.signal) continue;
      misses.push(kind !== "grep" ? `filed-proof: \`${proof}\` does not pass on your commit` :
        `filed-proof: \`${proof}\` matches nothing at your head. The task's acceptance requires that text in that file: ` +
          "write it where the criterion is proven (a criterion label goes in the title of the test that proves it)",
      );
    }
    if (misses.length === 0) return base;
    return { ...base, kind: "fail", failedSteps: [...(base.kind === "fail" ? base.failedSteps : []), ...misses] };
  };
}

/**
 * W1-T19391: the filed text proofs {@link withFiledProofCheck} asks for, each as the command it runs, for the worker to ask
 * first. The match is exact, down to the quote marks in a proof such as `test("…"`, and a miss sends the build back for a
 * whole round. `criteria` are the ones the worker may see; a task with no such proof gets no lines.
 */
export function filedTextProofLines(criteria: readonly AcceptanceCriterion[], target?: SuiteRegistryTarget): string[] {
  const commands = criteria.flatMap((criterion) => {
    if (criterion.satisfied_by) return [];
    const proof = parseWhitelistedProof(criterion.proof, target);
    if (proof?.kind !== "grep" || proof.command !== "grep" || proof.authorSelectedArgv || proof.requiredGrep) return [];
    const [flags, end, pattern, path] = proof.args as [string, string, string, string];
    const wanted = proof.absent ? "  # must print nothing" : proof.minMatches ? `  # at least ${proof.minMatches} lines` : "";
    return [`    grep ${flags} ${end} '${pattern.replaceAll("'", "'\\''")}' ${path}${wanted}`];
  });
  return commands.length === 0 ? [] : [
    "- YOUR TASK'S TEXT PROOFS are checked before the pull request opens, and one that fails hands the build back to you.",
    "  When your edits are done, run each command below, or ask the same with Grep if you have no shell. Unless it says",
    "  otherwise, it must print a line. The text must match exactly, quote marks included, on one line of that file:",
    ...commands,
  ];
}

/** The failing step a push-gate refusal is handed back under, with the hook's own words after it. */
export const PUSH_GATE_STEP_NAME = "push-gate";

/** Classify the observed exit, crediting a typecheck recovery only after the separate compiler child exited successfully. */
function classifyGateRun(run: GateRun, durationMs: number): Exclude<PreopenGateResult, { kind: "skipped" }> {
  const containment = { ...(run.containment ? { containment: run.containment } : {}), ...(run.sandboxMetrics ? { sandboxMetrics: run.sandboxMetrics } : {}) };
  if (run.error !== undefined) {
    return { kind: "unmeasured", reason: run.error, durationMs, ...(run.deadlineEnforcedBy ? { deadlineEnforcedBy: run.deadlineEnforcedBy } : {}), ...containment };
  }
  if (run.exitCode === 0) return { kind: "pass", durationMs, ...containment };
  if (run.exitCode !== 1) return { kind: "unmeasured", reason: `the fast gate exited ${run.exitCode}`, durationMs, ...containment };
  const read = run.summary ?? { unreadable: "the gate runner returned no summary" };
  if ("unreadable" in read) return { kind: "unmeasured", reason: read.unreadable, durationMs, ...containment };
  // W1-T10920: a step the gate's own sandbox broke is never handed to the worker; if that is every failed step, the gate
  // measured nothing about the build.
  const environment = read.environmentSteps ?? [];
  // W1-T19005: a step that needs the network is left to hosted CI and named on the row; the other steps decide.
  const offline = read.offlineSteps ?? [];
  const asked = read.failedSteps.filter((step) => !offline.includes(step) && !(run.typecheckRecovered && step === "typecheck"));
  const noNetwork = offline.length > 0 ? { offlineSteps: offline } : {};
  if ((offline.length > 0 || run.typecheckRecovered) && asked.length === 0) return { kind: "pass", durationMs, ...noNetwork, ...containment };
  const failedDetail = run.typecheckRecovered && read.failedDetail
    ? Object.fromEntries(Object.entries(read.failedDetail).filter(([name]) => name !== "typecheck")) : read.failedDetail;
  const detail = { ...noNetwork, ...(failedDetail ? { failedDetail } : {}), ...(environment.length > 0 ? { environmentSteps: environment } : {}),
    ...(environment.length > 0 && read.environmentLine ? { environmentLine: read.environmentLine } : {}) };
  const own = asked.filter((step) => !environment.includes(step));
  if (asked.length > 0 && own.length === 0) return { kind: "unmeasured", reason: `environment: ${environment.join(", ")}`, durationMs, ...detail, ...containment };
  return { kind: "fail", failedSteps: own.length > 0 ? own : [GATE_FAILED_NO_STEP_NAMED], durationMs, ...detail, ...containment };
}

/**
 * W1-T9619: what `implement.preopen_gate` records about how the gate ran: the launcher, the containment and the
 * allowlist's name. W1-T9602: and the early push gate's outcome with the tree, head, base and recipe it keyed, so
 * the reuse rate is read from the ledger.
 */
export function preopenGateLedgerFields(result: PreopenGateResult): Record<string, unknown> {
  const { failedDetail, environmentSteps, environmentLine, offlineSteps } = preopenGateStepDetail(result);
  const containment = result.containment === undefined ? {} : { launcher: "harness", containment: result.containment, env_allowlist: PREOPEN_GATE_ENV_ALLOWLIST_NAME };
  const push = "pushGate" in result && result.pushGate ? result.pushGate : undefined;
  return {
    ...(result.backstopMs === undefined ? {} : { backstop_ms: result.backstopMs, backstop_basis: result.backstopBasis, canary: result.canary }),
    ...(failedDetail ? { failed_detail: failedDetail } : {}),
    ...(environmentSteps ? { environment_steps: environmentSteps } : {}),
    ...(environmentLine ? { environment_line: environmentLine } : {}),
    ...(offlineSteps ? { unmeasured_steps: offlineSteps.map((step) => `${step}: the sandbox has no network`) } : {}),
    ...containment,
    ...(result.sandboxMetrics ?? (result.containment === "sandboxed" ? { sandbox_unmeasured: "the child wrote no sandbox measurement" } : {})),
    ...lightGateLedgerFields(result.light),
    ...gateProgressLedgerFields(result.progress),
    ...(result.gateMode === "light" ? { gate_mode: "light", light_skipped_jobs: [...LIGHT_GATE_SKIPPED_JOBS] } : {}),
    ...hostedGateLedgerFields(result.hosted),
    ...(result.typecheckRecovered ? { typecheck_recovered: true } : {}),
    ...(result.regenerated ? { regenerated_artifacts: result.regenerated } : {}),
    ...(result.reworded ? { reworded_commits: result.reworded } : {}),
    ...(result.producerAudit ? { producer_audit: producerAuditLedgerField(result.producerAudit) } : {}),
    ...(push ? {
      push_gate: push.outcome,
      push_gate_ms: push.durationMs,
      ...(push.reused === undefined ? {} : { push_gate_reused: push.reused }),
      ...(push.reason === undefined ? {} : { push_gate_reason: push.reason }),
      ...(push.key ?? {}),
    } : {}),
  };
}

/**
 * The continuation prompt that hands a worker the fast-gate steps its tree fails, each with what it said (W1-T17726).
 * `failedDetail` is already redacted and bounded ({@link readGateSummary}); it is tool output, so it is fenced as data. Only a
 * step in `failedSteps` is printed: `failedDetail` also holds the steps the gate's own sandbox broke.
 * W1-T18788: `leftOut` names the worker's changes the commit does not hold, while the worker can still act on them.
 * W1-T18884: it asks for `--light`, the check the harness itself repeats, and names any failed step that check leaves out.
 * An older test the build broke ({@link BROKEN_SUITE_STEP}) is listed by itself, with the choice between the change and the test.
 * W1-T19382: a failed count names the command that also counts files the worker has not committed.
 * W1-T19217: `mayAskForTests` says the harness will ask for such a test when the task does not declare it (build-test-scope.ts).
 */
export function renderPreopenGatePrompt(failedSteps: readonly string[], harnessOwnsGit: boolean, failedDetail: Readonly<Record<string, string>> = {}, leftOut: readonly string[] = [], mayAskForTests = false): string {
  const notInLight = failedSteps.filter((step) => LIGHT_GATE_SKIPPED_JOBS.includes(step));
  const broken = failedSteps.filter((step) => step.startsWith(BROKEN_SUITE_STEP));
  const steps = failedSteps.filter((step) => !broken.includes(step));
  const item = (step: string, name: string): string[] => [`  - ${name}`, ...(Object.hasOwn(failedDetail, step) ? [envelope(neutralizeFenceMarkers(failedDetail[step]), "ci-log")] : [])];
  return [
    ...(steps.length === 0 ? [] : [
      "Before your pull request opens, the harness ran `rmd preflight --fast` on your tree and these steps FAILED:",
      ...steps.flatMap((step) => item(step, step)),
    ]),
    ...(broken.length === 0 ? [] : [
      ...(steps.length === 0 ? [] : [""]),
      `${steps.length === 0 ? "Before your pull request opens, the harness ran" : "It also ran"} the older tests that your change is most likely to break. These passed on main and FAIL with your change:`,
      ...broken.flatMap((step) => item(step, step.slice(BROKEN_SUITE_STEP.length))),
      "Decide for each one which of these is true:",
      "  - Your change is wrong: the test protects something that must still hold. Fix your change.",
      "  - Your task really makes the test outdated. Make the smallest edit to it that matches the new behaviour, and keep every assertion that still applies.",
      "Never delete, skip or weaken a test to make it pass.",
      harnessOwnsGit && mayAskForTests
        ? "If your task does not declare that test file and the test really is outdated, edit it all the same: the harness then asks to add it to the task. It asks only when every assertion and expected value that main holds is still there. If one of those must change, leave the test as it is."
        : harnessOwnsGit
        ? "The harness commits only the files your task declares. If it does not declare that test file, make the older test pass with a change inside a declared file."
        : "If your task does not declare that test file, leave it as it is: make the older test pass with a change inside a declared file.",
      "If that is not possible, name the test file and what needs it in your REPORT, so the task's `files:` can be corrected.",
      "The check named below does not run these tests. Run each by itself: `node --test --import tsx --import ./test/setup/tmp-hygiene.ts <test file>`.",
    ]),
    ...(leftOut.length === 0 ? [] : [
      "",
      "You changed these files, but your commit does NOT hold them, so the checks ran without them, as they will on the pull request:",
      ...leftOut.map((path) => `  - ${JSON.stringify(path)}`),
      harnessOwnsGit
        ? "The harness commits only the files your task declares. If a failing step needs one of these, make that change inside a declared file."
        : "If a failing step needs one of these and your task declares it, commit it. If your task does not, make that change inside a declared file.",
      "If that is not possible, name the file and what needs it in your REPORT, so the task's `files:` can be corrected.",
    ]),
    ...(failedSteps.some((step) => Object.hasOwn(failedDetail, step) && failedDetail[step].includes(LEDGER_COLD_READERS_FILE)) ? [
      "",
      `One file is an exception to "only the files your task declares": the harness also commits NEW rows in ${LEDGER_COLD_READERS_FILE}.`,
      "If a step above names an undeclared reader that your change adds, add one whole `{ file, site, cold, reason }` row for it to",
      "LEDGER_COLD_READER_REGISTRY, with plain string values. Read what the reader does with a cold archive and say that truthfully.",
      "Never change an existing row or add a name to a `declare(...)` list: the harness refuses the whole file then.",
    ] : []),
    ...(failedSteps.some((step) => step.startsWith("ci-checks:console-parity") &&
      Object.hasOwn(failedDetail, step) && failedDetail[step].includes("UNMAPPED")) ? [
      "For a new `rmd` verb named by this console-parity failure, the harness also commits",
      "its NEW row in scripts/console-parity-ratchet.mjs, scripts/console-parity-baseline.json.",
      "Add one row for that verb to each file; existing rows and rows for other verbs stay out of scope.",
    ] : []),
    "",
    "Fix each one in your own change (never by lowering a baseline your change did not move). Then run",
    "`rmd preflight --fast --light` until it passes: it is the check the harness runs again after you. Do not run it",
    "without `--light`: the rule suites it would add run on the pull request.",
    ...(steps.includes("census-precheck") ? [`It does not count a file you add now, so run \`${SAVED_EDITS_COUNTS_COMMAND}\` as well.`] : []),
    ...(notInLight.length === 0 ? [] : [
      `\`--light\` leaves out ${notInLight.join(" and ")}, which failed above: re-run what its output names as well, by itself.`,
    ]),
    harnessOwnsGit
      ? "Leave your edits in the worktree; the harness commits them."
      : "Commit the fixes with a proper conventional-commit subject (not a wip checkpoint).",
  ].join("\n");
}
