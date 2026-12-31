import { CHECK_PROOF_CHILD_ENTRY, COMMENT_ONLY_DISCRIMINATION_LINE } from "./check-proof.js";
import { childEntryArgv, type ChildEntryStoreOptions } from "./child-entry-argv.js";
import { fileURLToPath } from "node:url";
import { execFile, spawnSync, type ExecFileException } from "node:child_process";
import { boundChildByLoopTime } from "./loop-bounded-child.js";
import { existsSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { tryEscalate, type EscalateDeps, type Escalation } from "./escalate.js";
import { REPEATED_REFUSAL_PHRASE } from "./escalation-triage.js";
import { GIT_FETCH_KILL_GRACE_MS } from "./git-fetch-retry.js";
import { classifyGrepZeroHit } from "./grep-zero-cause.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { ledgerRowsFor } from "./ledger-union.js";
import { openPrsRestArgs, prFilesRestArgs, type RestPullRow } from "./open-prs-rest.js";
import { runnerConfigDigest } from "./dispatch-repair.js";
import { loadPlan, parseTasksFromYaml, readBlobsAtRefAsync, type AcceptanceCriterion, type Task } from "./plan.js";
import { escapeGrepLiteral, renderAcceptanceBlock } from "./plan-pr-emitter.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { SELF_SYNC_GUARD_ENV } from "./self-sync.js";
import { isIdenticalPrOpenRefusal, taskIdFromRunBranch } from "./status.js";
import { FINISHED_BUILD_KEPT_NOTE, STALE_PROOF_AMENDMENT_STEP } from "./refusal-amendment.js";
import {
  acceptanceAuthorTimeCheck,
  acceptanceBlockDiagnostics,
  bodyProofsAgainstRecord,
  extractTaskTrailerId,
  grepProofCanOnlyCertifyComments,
  parseAcceptanceBlock,
  parseWhitelistedProof,
  type SuiteRegistryTarget,
} from "./review.js";

export interface OpenPullRequestProofResult {
  status: number | null;
  signal?: string | null;
  error?: string;
  stdout?: string;
  stderr?: string;
  /** How many times the proof was run to reach this result (W1-T10742); absent means once. */
  attempts?: number;
}

export type OpenPullRequestProofRunner = (
  proof: string,
  /** Undefined runs only at head, for a plan-declared regression guard. */
  mergeBase: string | undefined,
  repoRoot: string,
  target?: SuiteRegistryTarget,
) => OpenPullRequestProofResult;

/** Use the harness runtime and entry even in consumer repositories without tsx or rmd. */
const PROOF_NODE = process.execPath;

/** The harness package root, never the cwd: a consumer repository carries neither the entry nor tsx. */
const HARNESS_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * W1-T9279: the node argv that runs the narrow check-proof entry for `root` (default: this harness). The
 * precompiled bundle runs under plain node when childEntryIsCurrent vouches for it; any other answer takes
 * the tsx source entry, exactly as checkProofChildArgv did. `extra` follows `--base <base>`.
 */
export function checkProofLaunchArgv(
  proof: string, base: string | undefined, root: string = HARNESS_ROOT, extra: readonly string[] = [],
  store: ChildEntryStoreOptions = {},
): string[] {
  const launch = childEntryArgv(root, "check-proof-main", CHECK_PROOF_CHILD_ENTRY, [proof, ...proofBaseArgs(base), ...extra], undefined, store);
  store.log?.("pr_open.check_proof_child", { kind: launch.kind, reason: launch.reason });
  return launch.argv;
}

const TASK_ID_SHAPE = /^(?:W\d+|[A-Z][A-Z0-9_]*)-T\d+$/;

/** The filed task id carried by a worker's session branch, if this is a task branch. */
export function filedTaskIdFromRunBranch(branch: string): string | undefined {
  const taskId = taskIdFromRunBranch(branch);
  return taskId && TASK_ID_SHAPE.test(taskId) ? taskId : undefined;
}

/** The argv, env and buffer every proof run shares, so the sync and async runners cannot drift apart. */
function proofBaseArgs(base: string | undefined): string[] {
  return base === undefined ? [] : ["--base", base];
}

function proofArgs(
  proof: string, mergeBase: string | undefined, target?: SuiteRegistryTarget, bin = PROOF_NODE, harnessRoot: string = HARNESS_ROOT,
  store: ChildEntryStoreOptions = {},
): string[] {
  const repo = target ? ["--repo", `${target.owner}/${target.repo}`] : [];
  // Keep the injected launcher seam's command argv; production invokes the narrow Node entry.
  if (bin !== PROOF_NODE) return ["check-proof", proof, ...proofBaseArgs(mergeBase), ...repo];
  return checkProofLaunchArgv(proof, mergeBase, harnessRoot, repo, store);
}

// A PR proof runs on the branch being published. The child already receives its exact base
// and must inspect that branch, not ask self-sync to fast-forward it to origin/main.
const proofEnv = (): NodeJS.ProcessEnv => ({ ...process.env, [SELF_SYNC_GUARD_ENV]: "1" });
const PROOF_MAX_BUFFER = 16 * 1024 * 1024;

export function defaultProofRunner(
  proof: string,
  mergeBase: string | undefined,
  repoRoot: string,
  target?: SuiteRegistryTarget,
  bin: string = PROOF_NODE,
  /** The tree whose check-proof entry runs; the harness itself unless a test supplies a fixture. */
  harnessRoot: string = HARNESS_ROOT,
  store: ChildEntryStoreOptions = {},
): OpenPullRequestProofResult {
  const result = spawnSync(bin, proofArgs(proof, mergeBase, target, bin, harnessRoot, store), {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: PROOF_MAX_BUFFER,
    env: proofEnv(),
  });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

/** The awaited form of {@link OpenPullRequestProofRunner}: same inputs, same result shape. */
export type AsyncOpenPullRequestProofRunner = (
  proof: string,
  mergeBase: string | undefined,
  repoRoot: string,
  target?: SuiteRegistryTarget,
) => Promise<OpenPullRequestProofResult>;

/** BACKSTOP: a proof run's wall-clock bound; the longest measured on the loop was 248 s (2026-10-06). */
export const PR_OPEN_PROOF_TIMEOUT_MS = 15 * 60_000;

export interface AsyncProofRunOptions {
  bin?: string;
  store?: ChildEntryStoreOptions;
  timeoutMs?: number;
  /** How long a SIGTERMed child may linger before SIGKILL. */
  graceMs?: number;
}

/**
 * {@link defaultProofRunner} OFF THE EVENT LOOP. Measured 2026-10-06: the sync spawn held the daemon
 * loop 1039 s over 36 loop_lag rows, up to 248 s at once. Same argv, cwd, env and buffer, and the
 * same result for an exit: `status` is the exit code, `error` is set only when the child could not
 * run (a spawn or buffer failure) — exactly when spawnSync sets it. A run past `timeoutMs` is
 * SIGTERMed, SIGKILLed after the grace, and returns `status: null` with an `error` naming the timeout.
 */
export function defaultProofRunnerAsync(
  proof: string,
  mergeBase: string | undefined,
  repoRoot: string,
  target?: SuiteRegistryTarget,
  opts: AsyncProofRunOptions = {},
): Promise<OpenPullRequestProofResult> {
  const timeoutMs = opts.timeoutMs ?? PR_OPEN_PROOF_TIMEOUT_MS;
  return new Promise((resolve) => {
    const child = execFile(
      opts.bin ?? PROOF_NODE,
      proofArgs(proof, mergeBase, target, opts.bin, undefined, opts.store),
      { cwd: repoRoot, encoding: "utf8", maxBuffer: PROOF_MAX_BUFFER, env: proofEnv() },
      (err: ExecFileException | null, stdout: string, stderr: string) => {
        bound.cancel();
        const timedOut = bound.timedOut;
        // A numeric code is an exit; a string code (ENOENT, a buffer overflow) is a child that never
        // ran to completion; neither, with a signal, is a kill. Only the second carries `error`.
        // W1-T9651: a child stopped at its bound never reads as a clean exit, even when it exited 0.
        const code = err?.code;
        const status = timedOut ? null : err ? (typeof code === "number" ? code : null) : 0;
        const spawnFailure = typeof code === "string" ? err?.message : undefined;
        resolve({
          status,
          signal: err?.signal ?? null,
          error: timedOut ? `rmd check-proof timed out after ${timeoutMs}ms and was killed` : spawnFailure,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
    const bound = boundChildByLoopTime(child, timeoutMs, { escalateAfterMs: opts.graceMs ?? GIT_FETCH_KILL_GRACE_MS });
  });
}

/** `stale-proof` needs a plan amendment; `branch-gap` can be repaired by a build.
 *  `all-credited` has no remaining proof to execute and grants no new credit.
 *  `proof-collected-nothing` (W1-T10919): the runner loaded no test file although head files hold the proof's title,
 *  so only a change to the runner's scope on main, or to the task, can let a rebuild pass. */
export type PrOpenRefusalClass = "stale-proof" | "branch-gap" | "all-credited" | "proof-collected-nothing";

/** A `branch-gap` refusal whose only defect is a filed proof that ran and failed: the body is otherwise
 *  fully checked, so the opener can still open the finished work with that proof named as its fix target. */
export interface FailingProofAtOpen {
  proof: string;
  detail: string;
  checkedBody: string;
}

/** W1-T10742: a `branch-gap` refusal whose only defect is a filed proof that never reached a verdict (check-proof
 *  exit 4, a signal, a spawn failure) even after one re-run. The body is otherwise fully checked, so the opener
 *  can still open the finished work with the proof named; "could not look" is the harness's, never a worker's miss. */
export interface InconclusiveProofAtOpen {
  proof: string;
  /** The bounded tail of the last run's output. */
  detail: string;
  checkedBody: string;
  attempts: number;
}

/** W1-T10355: the filed proof a refusal ran, with its exit and bounded check-proof output, for the ledger. */
export interface RefusedProofAtOpen {
  proof: string;
  status: number | null;
  /** The bounded tail of the run's output. */
  detail: string;
  /** W1-T17377: the SHA the runner was given as its base; absent for a head-only guard proof. */
  mergeBase?: string;
}

/** BACKSTOP: the longest check-proof output tail a `pr.open_refused` row carries, so one row stays readable. */
export const REFUSED_PROOF_DETAIL_MAX = 1500;

const boundedTail = (detail: string, max: number): string => (detail.length > max ? `…${detail.slice(-max)}` : detail);

export class PrOpenRefusedError extends RmdError {
  constructor(
    readonly refusalClass: PrOpenRefusalClass,
    reason: string,
    readonly failingProof?: FailingProofAtOpen,
    readonly inconclusiveProof?: InconclusiveProofAtOpen,
    /** W1-T10919: for `proof-collected-nothing`, the {@link runnerConfigDigest} of the tree whose runner loaded nothing. */
    readonly runnerConfigDigest?: string,
    /** W1-T10355: the proof that ran and did not pass, whatever its class. */
    readonly refusedProof?: RefusedProofAtOpen,
  ) {
    super("plan", GENERIC_EXIT_CODE, `openPullRequestChecked: ${reason}`, { refusalClass });
    this.name = "PrOpenRefusedError";
  }
}

function reject(
  reason: string,
  refusalClass: PrOpenRefusalClass = "branch-gap",
  failingProof?: FailingProofAtOpen,
  inconclusiveProof?: InconclusiveProofAtOpen,
  runnerDigest?: string,
  refusedProof?: RefusedProofAtOpen,
): never {
  throw new PrOpenRefusedError(refusalClass, reason, failingProof, inconclusiveProof, runnerDigest, refusedProof);
}

/** `note` placed before the task trailer so the trailer stays the body's last paragraph. */
function bodyWithNoteBeforeTrailer(checkedBody: string, note: string): string {
  const body = checkedBody.trimEnd();
  const trailer = /\n\nRemudero-Task: [^\n]+$/.exec(body);
  if (!trailer) return `${body}\n\n${note}`;
  return `${body.slice(0, trailer.index)}\n\n${note}${trailer[0]}`;
}

/** The checked body with the failing proof named as the PR's fix target, placed before the task trailer so the
 *  trailer stays the body's last paragraph. A built branch is opened red rather than stranded with no PR. */
export function bodyWithFailingProofAtOpen(failing: FailingProofAtOpen): string {
  const detail = failing.detail.length > 1500 ? `${failing.detail.slice(0, 1500)}…` : failing.detail;
  const note =
    `## Pre-open proof failure\n\nThe filed proof \`${failing.proof}\` did not pass when this PR was opened. ` +
    "The build is opened rather than stranded, so the fix lane takes this proof as its target.\n\n" +
    (detail ? `\`\`\`\n${detail}\n\`\`\`` : "(no output)");
  return bodyWithNoteBeforeTrailer(failing.checkedBody, note);
}

/** W1-T10742: the checked body with the inconclusive proof named, so review re-executes it. Opened rather than
 *  re-dispatched: a re-dispatch re-runs a whole worker build for a proof that never executed. */
export function bodyWithInconclusiveProofAtOpen(inconclusive: InconclusiveProofAtOpen): string {
  const detail = inconclusive.detail.length > 1500 ? `…${inconclusive.detail.slice(-1500)}` : inconclusive.detail;
  const note =
    `## Pre-open proof inconclusive\n\nThe filed proof \`${inconclusive.proof}\` did not reach a verdict when this PR was ` +
    `opened (${inconclusive.attempts} run${inconclusive.attempts === 1 ? "" : "s"}); that is not evidence the work is wrong. ` +
    "Review re-executes every filed proof.\n\n" +
    (detail ? `\`\`\`\n${detail}\n\`\`\`` : "(no output)");
  return bodyWithNoteBeforeTrailer(inconclusive.checkedBody, note);
}

/** Where a refused open leaves the branch: already pushed, so it is named in the ledger rather than stranded. */
export interface RefusedPrOpenBranch {
  taskId: string;
  branch: string;
  headSha: string;
  /** The files the branch changed since its merge base, or undefined when they could not be read. */
  changedFiles?: readonly string[];
  /** The task's declared `files:`. A guard task declares only tests: the test IS its deliverable. */
  declaredFiles?: readonly string[];
  /** W1-T10355: the harness-derived replacement for a stale proof, from {@link proposeStaleProofReplacement}. */
  proofCorrection?: StaleProofCorrection;
  /** W1-T17685: the contract revision this run was dispatched on, stamped on the refusal row. */
  contractRevision?: string;
  /** W1-T17685: the task's previous `pr.open_refused` row, from {@link previousRefusedOpen}. */
  previousRefusal?: Record<string, unknown>;
  /** W1-T18788: the worker's changes the pushed commit does not hold, and whether the refused proof passes beside them. */
  leftOut?: { fields: Record<string, unknown>; proofPassesWithThem?: boolean };
}

/** W1-T17685: the task's newest `pr.open_refused` row. Repeats land hours apart, so the archives are read too, and only
 *  those that hold such a row of this task. An unreadable ledger answers undefined: the refusal is then recorded as a first one. */
export async function previousRefusedOpen(ledgerPath: string, taskId: string): Promise<Record<string, unknown> | undefined> {
  try {
    const { rows } = await ledgerRowsFor(dirname(ledgerPath), { taskIds: [taskId], steps: ["pr.open_refused"] });
    return rows.filter((row) => row.task_id === taskId && row.step === "pr.open_refused" && typeof row.ts === "string")
      .reduce<Record<string, unknown> | undefined>((newest, row) => newest && String(newest.ts) >= String(row.ts) ? newest : row, undefined);
  } catch (error) { /* recorded as a first refusal, which a merge releases as before */ return undefined; }
}

/** A diff that changes something and only under `test/`: a build that found nothing to change in the code. */
export function isTestOnlyDiff(files: readonly string[] | undefined): boolean {
  return files !== undefined && files.length > 0 && files.every((f) => f.startsWith("test/"));
}

/** The ledger step a stale proof on a test-only build writes instead of an escalation; the backlog
 *  gardener reads it to retire the task as already satisfied by main. */
export const PR_OPEN_SATISFIED_BY_MAIN_STEP = "pr.open_satisfied_by_main";

/** A head-only grep proof that a guard's new test file exists: it matches at the head and the file is
 *  absent at the merge base, so it discriminates where the guard's own test cannot. */
export function guardFileProof(testFile: string): string {
  return `grep: test( in ${testFile}`;
}

/**
 * The branch a refused open leaves behind is RECORDED, never stranded: both push paths land it on origin before the
 * opener runs, so the refusal names the branch and head in `pr.open_refused`. A `stale-proof` refusal also escalates,
 * since only an operator amendment can clear it; a `branch-gap` one is released for re-dispatch by the orphan-branch
 * grace (#8145). Returns the escalation issue url, or null when none was raised or the raise failed.
 */
export function recordRefusedPrOpen(
  err: PrOpenRefusedError,
  at: RefusedPrOpenBranch,
  log: (step: string, extra?: Record<string, unknown>) => void,
  escalation: EscalateDeps,
): string | null {
  const refusal = {
    branch: at.branch,
    head_sha: at.headSha,
    refusal_class: err.refusalClass,
    reason: err.message,
    ...(err.refusedProof
      ? { proof: err.refusedProof.proof, proof_status: err.refusedProof.status, proof_output: boundedTail(err.refusedProof.detail, REFUSED_PROOF_DETAIL_MAX) }
      : {}),
    ...(err.refusedProof?.mergeBase !== undefined ? { merge_base: err.refusedProof.mergeBase } : {}),
    ...(err.runnerConfigDigest !== undefined ? { runner_config_digest: err.runnerConfigDigest } : {}),
    ...(err.inconclusiveProof ? { proof_exec: "exec_error" } : {}),
    ...(at.contractRevision !== undefined ? { pre_dispatch_contract_revision: at.contractRevision } : {}),
    // W1-T20150: the redesign step reads that this build changed only tests.
    ...(isTestOnlyDiff(at.changedFiles) ? { changed_files: [...at.changedFiles!] } : {}),
    ...(at.proofCorrection ? { proof_correction: at.proofCorrection.outcome } : {}),
    ...at.leftOut?.fields,
    ...(at.leftOut?.proofPassesWithThem === undefined ? {} : { passes_with_left_out: at.leftOut.proofPassesWithThem }),
  };
  log("pr.open_refused", refusal);
  const repeated = isIdenticalPrOpenRefusal(refusal, at.previousRefusal);
  if (err.refusalClass !== "stale-proof") return repeated ? escalateRepeatedRefusal(err, at, log, escalation) : null;
  // A test-only build whose proof already passes at the merge base found nothing to change: main
  // already ships the behaviour. That is evidence for retiring the task, not a human decision.
  // A GUARD task declares only tests: its regression test IS the deliverable and passes on a main that
  // has not regressed. Retiring it would throw the guard away, so its proof is amended instead.
  const guardTask = isTestOnlyDiff(at.declaredFiles);
  const newTests = guardTask ? (at.changedFiles ?? []).filter((f) => f.startsWith("test/")) : [];
  if (isTestOnlyDiff(at.changedFiles) && !guardTask) {
    log(PR_OPEN_SATISFIED_BY_MAIN_STEP, {
      task_id: at.taskId,
      branch: at.branch,
      head_sha: at.headSha,
      changed_files: [...(at.changedFiles ?? [])],
      reason: err.message,
    });
    return null;
  }
  const proposed = at.proofCorrection?.proposedProof;
  // W1-T17680: a comment-only stale proof whose replacement the opener verified is written by the refusal-amendment pass
  // from this row (commentOnlyStaleProofCandidates), so nobody is paged for an amendment the harness can make itself.
  // W1-T18389: so is the replacement for a test the branch edited, which is a grep, and the one for a guard task's new test.
  // A proposed title (W1-T10355) still pages.
  const editedTest = at.proofCorrection?.editedTest;
  const editedLine = editedTest !== undefined && proposed?.startsWith("grep:") === true;
  const guardLine = at.proofCorrection?.guardTest !== undefined;
  if ((at.proofCorrection?.commentOnly === true || editedLine || guardLine) && proposed !== undefined && err.refusedProof !== undefined) {
    log(PR_OPEN_STALE_PROOF_AMENDMENT_STEP, {
      task_id: at.taskId,
      branch: at.branch,
      head_sha: at.headSha,
      proof: err.refusedProof.proof,
      proposed_proof: proposed,
      ...(guardLine ? { guard_test: true } : editedLine ? { edited_test: true } : { comment_only: true }),
    });
    return null;
  }
  const commentOnlyNote = at.proofCorrection?.commentOnly !== true ? "" :
    `\n\nEvery line the proof matched at head is a comment, and no non-comment line was found: none of ${at.taskId}'s ` +
    "declared files that this branch changed holds a non-comment line for the same pattern that fails at the merge base " +
    `and passes at head (W1-T17680${at.proofCorrection?.outcome ? `, ${at.proofCorrection.outcome}` : ""}).`;
  const editedTestNote = editedTest === undefined ? "" :
    `\n\nThe proof \`${err.refusedProof?.proof ?? "(the stale proof)"}\` names a test that main already holds in \`${editedTest}\`, ` +
    "and this branch edits it. No line the branch added inside that test fails at the merge base and passes at head (W1-T18389).";
  const amendDetail = proposed === undefined
    ? `amend ${at.taskId}'s proof in a plan-only PR so it fails at the merge base, then open a PR from ${at.branch}.`
    : `amend ${at.taskId}'s proof \`${err.refusedProof?.proof ?? "(the stale proof)"}\` to \`${proposed}\` in a plan-only PR ` +
      `(the one test title at head that passes \`rmd check-proof --base\`), then open a PR from ${at.branch}.`;
  const proposalNote = proposed === undefined
    ? ""
    : `\n\nProposed proof, derived by the harness (W1-T10355): \`${proposed}\`. It is the only literal test title in ` +
      `${at.taskId}'s declared test files that is unique at head, absent at the merge base, and passes \`rmd check-proof --base\`.`;
  const blocked: Escalation = {
    class: "BLOCKED",
    taskId: at.taskId,
    runId: escalation.runId,
    headSha: at.headSha,
    headDedup: "independent",
    summary: `${at.taskId}: a filed proof already passes at the merge base, so branch ${at.branch} cannot open a PR`,
    detail:
      `The run pushed branch \`${at.branch}\` (head ${at.headSha}), then the PR opener refused it:\n\n${err.message}\n\n` +
      "The branch is kept on origin. The worker cannot edit its own task's proof (Rule 15), so a rebuild would be refused the same way. " +
      `Change only the proof: ${FINISHED_BUILD_KEPT_NOTE}.` +
      commentOnlyNote + editedTestNote + proposalNote,
    options: [
      { label: "amend-proof", detail: amendDetail },
      { label: "retire-task", detail: `retire ${at.taskId} if the proof shows the work is already on main.` },
    ],
    recommendation: "amend-proof",
    ...(newTests.length > 0
      ? {
          detail:
            `The run pushed branch \`${at.branch}\` (head ${at.headSha}), then the PR opener refused it:\n\n${err.message}\n\n` +
            `${at.taskId} is a GUARD task: it declares only tests, so its regression test passes on a main that has not ` +
            `regressed. Do not retire it. Amend its proof to a head-only check that the guard exists, then open a PR from ${at.branch}:\n\n` +
            newTests.map((f) => `- \`${guardFileProof(f)}\``).join("\n"),
        }
      : {}),
    consequence: `${at.branch} stays PR-less and ${at.taskId} is refused again on every rebuild.`,
  };
  if (proposed !== undefined) {
    log(PR_OPEN_STALE_PROOF_AMENDMENT_STEP, {
      task_id: at.taskId,
      branch: at.branch,
      head_sha: at.headSha,
      proof: err.refusedProof?.proof,
      proposed_proof: proposed,
    });
  }
  if (newTests.length > 0) {
    log("pr.open_guard_proof_amendment", { task_id: at.taskId, branch: at.branch, head_sha: at.headSha, proposed_proofs: newTests.map(guardFileProof) });
  }
  const issueUrl = tryEscalate(repeated ? { ...blocked, summary: repeatedRefusalSummary(err, at.taskId) } : blocked, escalation);
  log("pr.open_refused.escalated", { branch: at.branch, issue_url: issueUrl });
  return issueUrl;
}

/** Bound kind: display. The part of a proof's output a one-line summary quotes; the detail carries the rest. */
const REPEATED_REFUSAL_OUTPUT_MAX = 160;

function repeatedRefusalSummary(err: PrOpenRefusedError, taskId: string): string {
  const output = (err.refusedProof?.detail ?? "").replace(/\s+/g, " ").trim();
  return `${taskId}: ${REPEATED_REFUSAL_PHRASE} \`${err.refusedProof?.proof ?? ""}\`: ` +
    (output ? boundedTail(output, REPEATED_REFUSAL_OUTPUT_MAX) : `exit ${err.refusedProof?.status ?? "unknown"}`);
}

/** W1-T17685: no merge releases a task refused twice on one proof, so the second refusal asks for the record's amendment. */
function escalateRepeatedRefusal(
  err: PrOpenRefusedError,
  at: RefusedPrOpenBranch,
  log: (step: string, extra?: Record<string, unknown>) => void,
  escalation: EscalateDeps,
): string | null {
  const issueUrl = tryEscalate({
    class: "BLOCKED",
    taskId: at.taskId,
    runId: escalation.runId,
    headSha: at.headSha,
    headDedup: "independent",
    summary: repeatedRefusalSummary(err, at.taskId),
    detail:
      `The run pushed branch \`${at.branch}\` (head ${at.headSha}), then the PR opener refused it for the same reason as ` +
      `the task's previous build (branch \`${String(at.previousRefusal?.branch ?? "unknown")}\`):\n\n${err.message}\n\n` +
      `The branch is kept on origin. ${at.taskId} is not built again until its record changes, because two builds of the same ` +
      `record met the same refusal. Change only the proof if you can: ${FINISHED_BUILD_KEPT_NOTE}.`,
    options: [
      { label: "amend-proof", detail: `amend ${at.taskId}'s proof \`${err.refusedProof?.proof ?? ""}\` in a plan-only PR to one its build can satisfy.` },
      { label: "retire-task", detail: `retire ${at.taskId} if no build can satisfy that criterion.` },
    ],
    recommendation: "amend-proof",
    consequence: `${at.taskId} stays held until its record changes.`,
  }, escalation);
  log("pr.open_refused.escalated", { branch: at.branch, issue_url: issueUrl, repeated: true });
  return issueUrl;
}

/** W1-T10355: the step naming a harness-derived replacement for a stale proof, beside its BLOCKED amend-proof escalation.
 *  W1-T17680: with `comment_only: true` it is the replacement the refusal-amendment pass writes, and no escalation is raised. */
export const PR_OPEN_STALE_PROOF_AMENDMENT_STEP = STALE_PROOF_AMENDMENT_STEP;

/** BACKSTOP: at most this many qualifying titles are re-checked, since each `rmd check-proof --base` runs its test at head and at
 *  base; past it the correction proposes nothing and the escalation stays as it was before W1-T10355. */
export const STALE_PROOF_CANDIDATE_LIMIT = 8;

/** `proposed` only when exactly one qualifying title passed its re-check; every other outcome proposes nothing. */
export type StaleProofCorrectionOutcome = "proposed" | "no-candidate" | "several-candidates" | "too-many-candidates" | "unreadable";

export interface StaleProofCorrection {
  outcome: StaleProofCorrectionOutcome;
  proposedProof?: string;
  /** W1-T17680: the refused proof was a `grep:` whose every head match is a comment, so the candidates are the same
   *  pattern scoped to declared files the branch changed, not test titles. */
  commentOnly?: true;
  /** W1-T18389: the declared test file, edited by the branch, that already held the refused title at the merge base. With
   *  `proposed`, the replacement greps a line the branch added inside that test. */
  editedTest?: string;
  /** The new test file of a guard task (it declares only tests) that holds the refused title. Its test passes at the merge
   *  base too, because the base run copies added test files, so the replacement greps the title in that file. */
  guardTest?: string;
  /** The qualifying titles: literal, unique at head, absent at the merge base. */
  candidates: readonly string[];
}

const TEST_FILE = /^test\/.+\.test\.[cm]?[jt]sx?$/;
const LITERAL_TITLE = /\b(?:test|it)(?:\.only|\.skip|\.todo)?\(\s*(?:"((?:[^"\\\n])+)"|'((?:[^'\\\n])+)')\s*[,)]/g;

/** The literal `test(`/`it(` titles in one test file's text: single- or double-quoted with no escape, never a template. PURE. */
export function literalTestTitles(source: string): string[] {
  const titles: string[] = [];
  for (const match of source.matchAll(LITERAL_TITLE)) titles.push(match[1] ?? match[2]!);
  return titles;
}

/** `git <args>` in the pinned worktree, off the daemon loop: its exit status and stdout, never a throw. */
async function gitAt(repoRoot: string, args: readonly string[]): Promise<{ status: number | null; stdout: string }> {
  try {
    return { status: 0, stdout: await hostWorktreeGitAsync(repoRoot, args, { maxBuffer: PROOF_MAX_BUFFER }) };
  } catch (err) {
    // NOT A SUCCESS: a non-zero exit is returned as that status (git grep exits 1 on no match); a refused pin or a
    // spawn failure is a null status, which every caller reads as "could not tell" and so proposes nothing.
    const code = (err as { code?: unknown }).code;
    return { status: typeof code === "number" ? code : null, stdout: "" };
  }
}

/** Lines under test/ holding `title` at `rev`, or null when git could not answer (exit 1 is a clean zero). */
async function titleLinesAt(repoRoot: string, rev: string, title: string): Promise<number | null> {
  const found = await gitAt(repoRoot, ["grep", "-F", "-n", "-e", title, rev, "--", "test/"]);
  if (found.status === 1) return 0;
  return found.status === 0 ? found.stdout.split("\n").filter(Boolean).length : null;
}

/**
 * W1-T10355: the DETERMINISTIC correction for a `stale-proof` refusal that escalates. A candidate is a literal test
 * title in a `test/` file the task's `files:` declares and that exists at head, held on exactly one line of the head
 * test corpus and on none at the merge base. Exactly one candidate whose `unit test: <title>` passes
 * `rmd check-proof --base <merge-base>` is proposed; zero or several propose nothing. The proposal is returned for the
 * amend-proof escalation only — it never reaches a PR body or the build branch, and no claim is touched.
 * Undefined when the refusal is not one that escalates (another class, a test-only build retired as satisfied by main), so
 * no proof is run for it. A guard task gets {@link proposeGuardTestReplacement}, or undefined where that finds none.
 */
export async function proposeStaleProofReplacement(
  err: PrOpenRefusedError,
  at: Pick<RefusedPrOpenBranch, "changedFiles" | "declaredFiles">,
  repoRoot: string,
  runProofAsync: AsyncOpenPullRequestProofRunner = defaultProofRunnerAsync,
  baseRef = "origin/main",
  target?: SuiteRegistryTarget,
): Promise<StaleProofCorrection | undefined> {
  if (err.refusalClass !== "stale-proof") return undefined;
  if (isTestOnlyDiff(at.declaredFiles)) return proposeGuardTestReplacement(err, at, repoRoot, runProofAsync, baseRef, target);
  if (isTestOnlyDiff(at.changedFiles)) return undefined;
  const headCommentOnly = commentOnlyStaleGrep(err);
  const base = await gitAt(repoRoot, ["merge-base", baseRef, "HEAD"]);
  const mergeBase = base.status === 0 ? base.stdout.trim() : "";
  if (!mergeBase) return { outcome: "unreadable", candidates: [], ...(headCommentOnly ? { commentOnly: true as const } : {}) };
  const baseHolds = headCommentOnly && (await baseMatchKind(headCommentOnly, repoRoot, mergeBase));
  if (baseHolds === "unreadable") return { outcome: "unreadable", candidates: [], commentOnly: true };
  // A code match at the merge base means the proof was stale for a real reason: it escalates like any other stale proof.
  const commentOnly = baseHolds === "code" ? undefined : headCommentOnly;
  if (commentOnly) {
    const scoped = await proposeCommentOnlyReplacement(commentOnly, at, repoRoot, mergeBase, runProofAsync, target);
    if (scoped.outcome !== "no-candidate") return scoped;
    // A marker in a test can be replaced by its title even when this build also changes source.
    // Keep the same declared/changed-file and check-proof discrimination checks as guard tasks.
    return await proposeTitleForComment(commentOnly, new Set(at.changedFiles ?? []), at, repoRoot, mergeBase, runProofAsync, target) ?? scoped;
  }
  const edited = await proposeEditedTestReplacement(err, at, repoRoot, mergeBase, runProofAsync, target);
  if (edited?.outcome === "proposed") return edited;
  const byTitle = await proposeNewTitle(at, repoRoot, mergeBase, runProofAsync, target);
  return edited?.editedTest !== undefined ? { ...byTitle, editedTest: edited.editedTest } : byTitle;
}

/** W1-T10355: the one new test title in the declared `test/` files that passes its re-check at head and not at the merge base. */
async function proposeNewTitle(
  at: Pick<RefusedPrOpenBranch, "declaredFiles">,
  repoRoot: string,
  mergeBase: string,
  runProofAsync: AsyncOpenPullRequestProofRunner,
  target?: SuiteRegistryTarget,
): Promise<StaleProofCorrection> {
  const titles = new Set<string>();
  for (const file of (at.declaredFiles ?? []).filter((f) => TEST_FILE.test(f))) {
    const blob = await gitAt(repoRoot, ["show", `HEAD:${file}`]);
    if (blob.status === 0) for (const title of literalTestTitles(blob.stdout)) titles.add(title);
  }
  const candidates: string[] = [];
  for (const title of titles) {
    if (!runnableProof(`unit test: ${title}`, target)) continue;
    if ((await titleLinesAt(repoRoot, "HEAD", title)) === 1 && (await titleLinesAt(repoRoot, mergeBase, title)) === 0) candidates.push(title);
  }
  if (candidates.length === 0) return { outcome: "no-candidate", candidates };
  if (candidates.length > STALE_PROOF_CANDIDATE_LIMIT) return { outcome: "too-many-candidates", candidates };
  const passing: string[] = [];
  for (const title of candidates) {
    const result = await runProofAsync(`unit test: ${title}`, mergeBase, repoRoot, target);
    if (!proofFailed(result)) passing.push(title);
    if (passing.length > 1) return { outcome: "several-candidates", candidates };
  }
  return passing.length === 1
    ? { outcome: "proposed", proposedProof: `unit test: ${passing[0]}`, candidates }
    : { outcome: "no-candidate", candidates };
}

const ANY_TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_CALL = /^(\s*)(?:test|it|describe)(?:\.\w+)*\s*\(/;
const COMMENT_LINE = /^(?:\/\/|\/\*|\*|\{\/\*)/;
const ASSERTION_LINE = /\b(?:expect|assert)\b/;
/** Bound kind: input shape. A shorter line (`});`, `return x;`) says nothing about the change; a longer one makes an unreadable proof. */
const EDITED_LINE_LENGTH = { min: 12, max: 160 };

/**
 * W1-T18389: the lines `diff` (one file, zero context) added inside the test titled `title` in `head`, that are code and
 * whose text `base` does not hold. Assertions come first, otherwise file order. PURE.
 */
export function linesAddedInsideTest(title: string, head: string, base: string, diff: string): string[] {
  const lines = head.split("\n");
  const titled = lines.findIndex((line) => line.includes(title) && !COMMENT_LINE.test(line.trim()));
  if (titled < 0) return [];
  // A formatter may put the title on the line after `test(`, so the call opens at the nearest one at or above it.
  let open = titled;
  while (open > 0 && !TEST_CALL.test(lines[open]!)) open -= 1;
  const indent = TEST_CALL.exec(lines[open]!)?.[1]?.length ?? 0;
  const next = lines.findIndex((line, i) => i > titled && (TEST_CALL.exec(line)?.[1]?.length ?? Infinity) <= indent);
  const end = next < 0 ? lines.length : next;
  const added: string[] = [];
  for (const [, start, count] of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    for (let i = Number(start) - 1; i < Number(start) - 1 + Number(count ?? 1); i += 1) {
      const text = lines[i]?.trim() ?? "";
      if (i <= titled || i >= end || COMMENT_LINE.test(text) || base.includes(text) || added.includes(text)) continue;
      if (text.length >= EDITED_LINE_LENGTH.min && text.length <= EDITED_LINE_LENGTH.max) added.push(text);
    }
  }
  return [...added.filter((line) => ASSERTION_LINE.test(line)), ...added.filter((line) => !ASSERTION_LINE.test(line))];
}

/**
 * W1-T18389: the replacement for a stale `unit test:` proof whose title main already holds because the design edits that
 * test. A title cannot tell the build from main, but a line the branch added inside the test can. Each candidate runs
 * through the opener's own `rmd check-proof --base`; the first that fails at the merge base and passes at head is proposed.
 * Undefined when no declared file this branch changed holds the title at both commits.
 */
async function proposeEditedTestReplacement(
  err: PrOpenRefusedError,
  at: Pick<RefusedPrOpenBranch, "changedFiles" | "declaredFiles">,
  repoRoot: string,
  mergeBase: string,
  runProofAsync: AsyncOpenPullRequestProofRunner,
  target?: SuiteRegistryTarget,
): Promise<StaleProofCorrection | undefined> {
  const title = refusedTestTitle(err);
  if (title === undefined) return undefined;
  const changed = new Set(at.changedFiles ?? []);
  for (const file of at.declaredFiles ?? []) {
    if (!changed.has(file) || !ANY_TEST_FILE.test(file)) continue;
    const base = await gitAt(repoRoot, ["show", `${mergeBase}:${file}`]);
    const head = await gitAt(repoRoot, ["show", `HEAD:${file}`]);
    if (base.status !== 0 || head.status !== 0 || !base.stdout.includes(title) || !head.stdout.includes(title)) continue;
    const diff = await gitAt(repoRoot, ["diff", "--no-color", "--no-ext-diff", "--unified=0", mergeBase, "HEAD", "--", file]);
    if (diff.status !== 0) return { outcome: "unreadable", candidates: [], editedTest: file };
    const candidates = linesAddedInsideTest(title, head.stdout, base.stdout, diff.stdout)
      .map((line) => scopedGrepProof(line.replace(/[\\.*^$[\]]/g, "\\$&"), file))
      .filter((proof): proof is string => proof !== undefined);
    for (const proof of candidates.slice(0, STALE_PROOF_CANDIDATE_LIMIT)) {
      if (!proofFailed(await runProofAsync(proof, mergeBase, repoRoot, target))) {
        return { outcome: "proposed", proposedProof: proof, candidates, editedTest: file };
      }
    }
    return { outcome: "no-candidate", candidates, editedTest: file };
  }
  return undefined;
}

/**
 * The replacement for a guard task's stale `unit test:` proof. A new test of behaviour main already has passes at the merge
 * base, so its title can never tell the build from main; the file that holds it can. The title is grepped in the declared
 * test file this branch added, and proposed only when `rmd check-proof --base` fails it at the merge base and passes it at
 * head. The test itself still runs in the repository's required checks. Undefined when no such file holds the title.
 * A `grep:` proof that matches only a comment goes to {@link proposeTitleForComment}.
 */
async function proposeGuardTestReplacement(
  err: PrOpenRefusedError,
  at: Pick<RefusedPrOpenBranch, "changedFiles" | "declaredFiles">,
  repoRoot: string,
  runProofAsync: AsyncOpenPullRequestProofRunner,
  baseRef: string,
  target?: SuiteRegistryTarget,
): Promise<StaleProofCorrection | undefined> {
  const title = refusedTestTitle(err);
  const comment = commentOnlyStaleGrep(err);
  if (title === undefined && comment === undefined) return undefined;
  const base = await gitAt(repoRoot, ["merge-base", baseRef, "HEAD"]);
  const mergeBase = base.status === 0 ? base.stdout.trim() : "";
  if (!mergeBase) return undefined;
  const changed = new Set(at.changedFiles ?? []);
  if (title === undefined) return proposeTitleForComment(comment!, changed, at, repoRoot, mergeBase, runProofAsync, target);
  for (const file of at.declaredFiles ?? []) {
    if (!changed.has(file) || !ANY_TEST_FILE.test(file)) continue;
    const head = await gitAt(repoRoot, ["show", `HEAD:${file}`]);
    if (head.status !== 0 || !head.stdout.includes(title)) continue;
    const proof = scopedGrepProof(escapeGrepLiteral(title), file);
    if (proof !== undefined && !proofFailed(await runProofAsync(proof, mergeBase, repoRoot, target))) {
      return { outcome: "proposed", proposedProof: proof, candidates: [proof], guardTest: file };
    }
  }
  return undefined;
}

/**
 * The replacement for a guard task's `grep:` proof that matches only a comment in its own test file, such as a marker the
 * record asked for: a test title in that same file. Each title runs through `rmd check-proof --base` and the first that
 * passes is proposed. Undefined when the file is not a declared test this branch changed, when main already holds the
 * pattern in code (the proof is stale for a real reason) or when no title passes.
 */
async function proposeTitleForComment(
  refused: { pattern: string; path: string },
  changed: ReadonlySet<string>,
  at: Pick<RefusedPrOpenBranch, "declaredFiles">,
  repoRoot: string,
  mergeBase: string,
  runProofAsync: AsyncOpenPullRequestProofRunner,
  target?: SuiteRegistryTarget,
): Promise<StaleProofCorrection | undefined> {
  const { path } = refused;
  if (!changed.has(path) || !(at.declaredFiles ?? []).includes(path) || !ANY_TEST_FILE.test(path)) return undefined;
  if ((await baseMatchKind(refused, repoRoot, mergeBase)) !== "no-code") return undefined;
  const head = await gitAt(repoRoot, ["show", `HEAD:${path}`]);
  const candidates = [...new Set(literalTestTitles(head.stdout))]
    .map((title) => scopedGrepProof(escapeGrepLiteral(title), path))
    .filter((proof): proof is string => proof !== undefined);
  for (const proof of candidates.slice(0, STALE_PROOF_CANDIDATE_LIMIT)) {
    if (!proofFailed(await runProofAsync(proof, mergeBase, repoRoot, target))) {
      return { outcome: "proposed", proposedProof: proof, candidates, commentOnly: true };
    }
  }
  return undefined;
}

/** The title a refused `unit test:` proof names, or undefined for every other proof. PURE. */
function refusedTestTitle(err: PrOpenRefusedError): string | undefined {
  return /^unit test:\s*(\S.*)$/i.exec(err.refusedProof?.proof.trim() ?? "")?.[1]?.trim();
}

/**
 * W1-T17680: the refused proof's `grep:` pattern when the refusal is a stale `grep:` proof whose check-proof output says
 * every matching line is a comment (COMMENT_ONLY_DISCRIMINATION_LINE); undefined for every other refusal. PURE.
 */
export function commentOnlyStaleGrep(err: PrOpenRefusedError): { pattern: string; path: string } | undefined {
  const refused = err.refusedProof;
  if (err.refusalClass !== "stale-proof" || refused === undefined) return undefined;
  if (!refused.detail.split("\n").some((line) => line.trim() === COMMENT_ONLY_DISCRIMINATION_LINE)) return undefined;
  const w = parseWhitelistedProof(refused.proof.trim());
  if (w === null || !isHouseGrep(w)) return undefined;
  return { pattern: w.args[2]!, path: w.args[3]! };
}

/**
 * What the refused `grep:` proof matches at the merge base. `rmd check-proof` reports a comment-only head match before it
 * compares against base, so a build that moved the code and left a pointer comment reads the same as one whose proof only
 * ever matched comments. `code` is the first case. A file or match missing at base is `no-code`; a git failure is `unreadable`.
 */
async function baseMatchKind(
  { pattern, path }: { pattern: string; path: string },
  repoRoot: string,
  mergeBase: string,
): Promise<"code" | "no-code" | "unreadable"> {
  const listed = await gitAt(repoRoot, ["ls-tree", "--name-only", mergeBase, "--", path]);
  if (listed.status !== 0) return "unreadable";
  if (listed.stdout.trim() === "") return "no-code";
  const blob = await gitAt(repoRoot, ["show", `${mergeBase}:${path}`]);
  if (blob.status !== 0) return "unreadable";
  if (classifyGrepZeroHit(pattern, blob.stdout) !== "matched") return "no-code";
  return grepProofCanOnlyCertifyComments(pattern, path, blob.stdout) ? "no-code" : "code";
}

const isHouseGrep = (w: NonNullable<ReturnType<typeof parseWhitelistedProof>>): boolean =>
  w.kind === "grep" && !w.fileState && w.absent !== true && w.authorSelectedArgv !== true &&
  w.args.length === 4 && w.args[0] === "-arn" && w.args[1] === "--";

/** W1-T17680: `grep: <pattern> in <file>` when it parses back to exactly that pattern and file, else undefined. PURE. */
export function scopedGrepProof(pattern: string, file: string): string | undefined {
  const proof = `grep: ${pattern} in ${file}`;
  const w = parseWhitelistedProof(proof);
  return w !== null && isHouseGrep(w) && w.args[2] === pattern && w.args[3] === file ? proof : undefined;
}

/**
 * W1-T17680: the replacement for a comment-only stale `grep:` proof. A candidate is the same pattern scoped to one declared
 * file this branch changed whose head blob matches it. Each candidate runs through the same `rmd check-proof --base
 * <merge-base>` the opener uses, which grades a comment-only head match `executed_stale` and a base match stale, so only
 * a proof that matches a non-comment line at head and fails at the merge base passes. The first passing candidate, in
 * declared order, is proposed. At most {@link STALE_PROOF_CANDIDATE_LIMIT} candidates run, as for unit-test titles.
 */
async function proposeCommentOnlyReplacement(
  { pattern, path: refusedPath }: { pattern: string; path: string },
  at: Pick<RefusedPrOpenBranch, "changedFiles" | "declaredFiles">,
  repoRoot: string,
  mergeBase: string,
  runProofAsync: AsyncOpenPullRequestProofRunner,
  target?: SuiteRegistryTarget,
): Promise<StaleProofCorrection> {
  const changed = new Set(at.changedFiles ?? []);
  const candidates: string[] = [];
  for (const file of at.declaredFiles ?? []) {
    // The refused proof's own file matched only comments: it is the stale proof, never its replacement.
    if (!changed.has(file) || file === refusedPath) continue;
    const proof = scopedGrepProof(pattern, file);
    if (proof === undefined || candidates.includes(proof)) continue;
    // git grep's default is a basic regex, as the house `grep -arn` is; the check-proof run below is the authority.
    const hit = await gitAt(repoRoot, ["grep", "-q", "-e", pattern, "HEAD", "--", file]);
    if (hit.status === 0) candidates.push(proof);
  }
  const commentOnly = true as const;
  if (candidates.length === 0) return { outcome: "no-candidate", candidates, commentOnly };
  if (candidates.length > STALE_PROOF_CANDIDATE_LIMIT) return { outcome: "too-many-candidates", candidates, commentOnly };
  for (const proof of candidates) {
    if (!proofFailed(await runProofAsync(proof, mergeBase, repoRoot, target))) {
      return { outcome: "proposed", proposedProof: proof, candidates, commentOnly };
    }
  }
  return { outcome: "no-candidate", candidates, commentOnly };
}

function sameCriteria(
  actual: readonly AcceptanceCriterion[],
  expected: readonly { claim: string; proof: string }[],
): boolean {
  // W1-T14913: each body proof reads as the author gate reads it, so a legacy-rendered quoted proof matches its record.
  const proofs = bodyProofsAgainstRecord(actual, new Set(expected.map((criterion) => criterion.proof.trim())));
  return (
    actual.length === expected.length &&
    actual.every(
      (criterion, index) =>
        criterion.claim.trim() === expected[index].claim.trim() &&
        proofs[index] === expected[index].proof.trim(),
    )
  );
}

function appendAcceptance(body: string, block: string): string {
  const prefix = body.trimEnd();
  return prefix.length > 0 ? `${prefix}\n\n${block}` : block;
}

function mergeBaseFor(repoRoot: string, baseRef: string): string {
  const result = spawnSync("git", ["-C", repoRoot, "merge-base", baseRef, "HEAD"], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail =
      result.error?.message ||
      String(result.stderr ?? "").trim() ||
      `exit ${result.status ?? result.signal ?? "unknown"}`;
    return reject(`cannot resolve merge base ${baseRef}: ${detail}`);
  }
  const mergeBase = String(result.stdout ?? "").trim();
  return mergeBase
    ? mergeBase
    : reject(`cannot resolve merge base ${baseRef}: git returned no merge-base sha`);
}

/** Host-only canonical criteria from a pinned lookup: the private ops catalog, or (W1-T12936) Core's public plan for a
 *  task that targets another repository. This is never a PR-body authority. */
export interface CanonicalOpsCriteriaAtOpen {
  readonly catalog: "ops" | "core";
  readonly taskId: string;
  readonly title: string;
  readonly targetRepository: string;
  readonly sourceCommit: string;
  readonly criteria: readonly AcceptanceCriterion[];
}

function snapshotOpsCriteria(input?: CanonicalOpsCriteriaAtOpen): CanonicalOpsCriteriaAtOpen | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input.criteria)) return reject("canonical ops criteria are unreadable");
  return Object.freeze({ catalog: input.catalog, taskId: input.taskId, title: input.title,
    targetRepository: input.targetRepository, sourceCommit: input.sourceCommit,
    criteria: Object.freeze(input.criteria.map(criterion => Object.freeze({ ...criterion }))) });
}

/** Copy the two approved fields and their host provenance before any worker or asynchronous proof. */
export function bindCanonicalOpsCriteria(taskId: string, title: string, targetRepository: string,
  sourceCommit: string | undefined, criteria: readonly AcceptanceCriterion[]): CanonicalOpsCriteriaAtOpen {
  if (sourceCommit === undefined || !/^[a-f0-9]{40}$/.test(sourceCommit)) return reject("canonical ops source pin is unreadable");
  return snapshotOpsCriteria({ catalog: "ops", taskId, title, targetRepository, sourceCommit, criteria })!;
}

/** W1-T12936: the same immutable binding for a task read from Core's public plan at one exact commit. It applies only
 *  when the target repository's own plan lacks the task; a task filed there keeps its local criteria. */
export function bindCanonicalCoreCriteria(taskId: string, title: string, targetRepository: string,
  sourceCommit: string | undefined, criteria: readonly AcceptanceCriterion[]): CanonicalOpsCriteriaAtOpen {
  if (sourceCommit === undefined || !/^[a-f0-9]{40}$/.test(sourceCommit)) return reject("canonical core source pin is unreadable");
  return snapshotOpsCriteria({ catalog: "core", taskId, title, targetRepository, sourceCommit, criteria })!;
}

/** One partition for the shared gate and the ops public serializer; credited criteria are context only. */
export function partitionAcceptanceCriteria(criteria: readonly AcceptanceCriterion[]): { executable: AcceptanceCriterion[]; priorCredit: string } {
  const credited = criteria.filter((criterion) => criterion.satisfied_by);
  const executable = criteria.filter((criterion) => !criterion.satisfied_by);
  const priorCredit = credited.length === 0 ? "" : "## Prior acceptance credit\n\n" + credited.map((criterion) =>
    `- ${JSON.stringify(criterion.claim)} (satisfied_by: ${JSON.stringify(criterion.satisfied_by)})`,
  ).join("\n");
  return { executable, priorCredit };
}

const { planDir: PLAN_DIR, planMonolith: PLAN_FILE } = resolveRepoLayout("", () => undefined);
const PLAN_RECORDS_DIR = `${PLAN_DIR}/tasks.d`;
const holdsPlanRecords = (path: string): boolean => path === PLAN_FILE || (dirname(path) === PLAN_RECORDS_DIR && /\.ya?ml$/.test(path));

/**
 * `taskId`'s record in the plan this checkout's commit holds, or undefined when no record has that id. Git finds the files that
 * name the id in one search of the commit, so the thousands of other records are neither opened nor parsed. Whatever this cannot
 * answer alone (no committed plan, a file git cannot read or the schema refuses, one id in two records) goes to the full load,
 * which then answers or refuses in its own words.
 */
export async function filedTaskRecord(taskId: string, repoRoot: string, load: typeof loadPlan = loadPlan): Promise<Task | undefined> {
  try {
    const found = await recordsAtHead(taskId, repoRoot);
    if (found !== undefined && found.length < 2) return found[0];
  } catch (error) { void error; /* the full load reads the same record from the files and names what is wrong with it */ }
  return taskInWholePlan(taskId, repoRoot, load);
}

const taskInWholePlan = (taskId: string, repoRoot: string, load: typeof loadPlan = loadPlan): Task | undefined =>
  load(join(repoRoot, PLAN_FILE)).tasks.find((candidate) => candidate.id === taskId);

/** Answers the task's record as it was read, or throws what that read threw, so each caller refuses in its own order. */
type FiledTaskReader = () => Task | undefined;

/** One awaited read of the record, for every step of an open to share. */
async function readFiledTaskOnce(taskId: string, repoRoot: string): Promise<FiledTaskReader> {
  const [read] = await Promise.allSettled([filedTaskRecord(taskId, repoRoot)]);
  return () => {
    if (read.status === "rejected") throw read.reason;
    return read.value;
  };
}

async function recordsAtHead(taskId: string, repoRoot: string): Promise<Task[] | undefined> {
  const git = (args: readonly string[], input?: string, opts?: { maxBuffer?: number }): Promise<string> =>
    hostWorktreeGitAsync(repoRoot, args, { input, maxBuffer: opts?.maxBuffer ?? PROOF_MAX_BUFFER });
  if ((await git(["ls-tree", "--name-only", "HEAD", "--", PLAN_FILE])).trim() !== PLAN_FILE) return undefined;
  let named: string;
  try {
    named = await git(["grep", "--files-with-matches", "--null", "--text", "--word-regexp", "--fixed-strings", "-e", taskId, "HEAD", "--", PLAN_FILE, PLAN_RECORDS_DIR]);
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw error;
    named = ""; // git grep's own answer for no match
  }
  const paths = named.split("\0").map((name) => name.replace(/^HEAD:/, "")).filter(holdsPlanRecords);
  return (await readBlobsAtRefAsync(git, "HEAD", paths))
    .flatMap((text, at) => parseTasksFromYaml(text, paths[at]!, undefined, {}, "strict", "refuse"))
    .filter((task) => task.id === taskId);
}

/** The review contract's truthy credits are context; only the remaining criteria may execute. */
function filedCriteria(taskId: string, repoRoot: string, target?: SuiteRegistryTarget,
  canonicalOps?: CanonicalOpsCriteriaAtOpen, readTask: FiledTaskReader = () => taskInWholePlan(taskId, repoRoot)): { executable: AcceptanceCriterion[]; priorCredit: string } {
  const task = readTask();
  let criteria = task?.acceptance ?? [];
  if (!task) {
    if (!canonicalOps) return reject(`run branch names ${taskId}, but that task is absent from the filed plan`);
    if ((canonicalOps.catalog !== "ops" && canonicalOps.catalog !== "core") || canonicalOps.taskId !== taskId || !target ||
        canonicalOps.targetRepository !== `${target.owner}/${target.repo}` ||
        !/^[a-f0-9]{40}$/.test(canonicalOps.sourceCommit)) {
      return reject("canonical ops criteria do not bind this run branch and target");
    }
    criteria = canonicalOps.criteria.map(criterion => ({ ...criterion }));
  }
  if (criteria.length === 0) return reject(`${taskId} has no filed acceptance criteria to put in the PR body`);
  const { executable, priorCredit } = partitionAcceptanceCriteria(criteria);
  if (executable.length === 0) {
    return reject(`${taskId} has no executable acceptance criteria; all criteria carry prior credit.\n\n${priorCredit}`, "all-credited");
  }
  return { executable, priorCredit };
}

const runnableProof = (proof: string, target?: SuiteRegistryTarget): boolean =>
  proof.length > 0 && parseWhitelistedProof(proof, target) !== null;

const proofFailed = (result: OpenPullRequestProofResult): boolean => result.status !== 0 || Boolean(result.error);
/** `rmd check-proof` exit 4: the proof could not even be looked at (a timeout, spawn failure, truncated runner). */
const INCONCLUSIVE_PROOF = 4;
/** W1-T10742: a proof result that reached no verdict. Exit 0/1/2/3/5 are conclusive; exit 4, a null status, a
 *  signal and a set `error` (including the sync answer's "not pre-run") are not. */
const proofInconclusive = (result: OpenPullRequestProofResult): boolean =>
  proofFailed(result) && (result.status === null || result.status === INCONCLUSIVE_PROOF || Boolean(result.signal) || Boolean(result.error));
// `rmd check-proof` exits 1 only after an executed proof failed. Exit 2/3/4 is a
// refusal, missing test, or execution error; exit 5 means the proof is stale at base.
const EXECUTED_PROOF_FAILURE = 1;
const STALE_PROOF = 5;
/** `rmd check-proof` exit 3 is a no-match; W1-T10919's `cause: collected-nothing` line marks the no-match the runner's
 *  scope produced (it loaded no file while head files hold the title), as opposed to a test nobody wrote. */
const NO_MATCH_PROOF = 3;
export const COLLECTED_NOTHING_CAUSE = /(?:^|\n)cause:\s+collected-nothing\b/;

/**
 * W1-T18788: a `grep:` proof whose file is not there is an execution error, which on its own is no evidence against the
 * work, so the pull request opens. When the worker WROTE that file and its commit left it out, the cause is known: the
 * pushed tree cannot prove the claim. That one case is answered as a failed proof; every other result is passed through.
 */
export function failingWithoutLeftOutFiles(
  runProof: AsyncOpenPullRequestProofRunner, leftOutPaths: () => readonly string[],
): AsyncOpenPullRequestProofRunner {
  return async (proof, mergeBase, repoRoot, target) => {
    const run = await runProof(proof, mergeBase, repoRoot, target);
    if (run.status !== INCONCLUSIVE_PROOF || run.error || run.signal) return run;
    const parsed = parseWhitelistedProof(proof, target);
    const asked = parsed?.kind === "grep" ? parsed.args.at(-1) : undefined;
    if (asked === undefined || !leftOutPaths().includes(normalize(asked)) || existsSync(join(repoRoot, asked))) return run;
    return { ...run, status: EXECUTED_PROOF_FAILURE, stdout: `${run.stdout ?? ""}\ncause:      left-out - the commit does not hold ${asked}` };
  };
}

/** A build's own passing suite proofs, kept from its self-check for the open that follows (see {@link keepSuiteProofPasses}). */
export interface SuiteProofPasses {
  /** Runs `proof` through `run`, and keeps the result when the open could use it. The caller always gets a fresh run. */
  keeping: (proof: string, mergeBase: string | undefined, repoRoot: string, run: () => Promise<OpenPullRequestProofResult>) => Promise<OpenPullRequestProofResult>;
  /** `runProof`, answered from a kept pass when the committed files, the proof and its merge base are all unchanged. */
  reusing: (runProof: AsyncOpenPullRequestProofRunner) => AsyncOpenPullRequestProofRunner;
}

/** The files a proof reads here, as git's tree id, or undefined when an uncommitted change means no commit names them. */
async function committedTree(repoRoot: string): Promise<string | undefined> {
  try {
    if ((await hostWorktreeGitAsync(repoRoot, ["status", "--porcelain", "--untracked-files=all"])).trim() !== "") return undefined;
    return (await hostWorktreeGitAsync(repoRoot, ["rev-parse", "HEAD^{tree}"])).trim();
  } catch (error) { /* git cannot name the files, so nothing is kept or reused and the proof runs as it always did */ return undefined; }
}

/**
 * The self-check runs every filed proof minutes before the open runs them again, usually on the same files. A suite proof that
 * passed there is not run a second time. Only a pass is kept: a failure is always run again, so a refusal carries its own
 * evidence. The tree id, not the commit id, names the files, because adding the task trailer rewrites only the message.
 */
export function keepSuiteProofPasses(log: (step: string, extra: Record<string, unknown>) => void): SuiteProofPasses {
  const passes = new Map<string, OpenPullRequestProofResult>();
  const passKey = (tree: string, mergeBase: string | undefined, proof: string): string => JSON.stringify([tree, mergeBase ?? null, proof]);
  return {
    keeping: async (proof, mergeBase, repoRoot, run) => {
      const before = await committedTree(repoRoot);
      const result = await run();
      const passed = !proofFailed(result) && !result.signal && /^verdict:\s+pass$/m.test(result.stdout ?? "");
      // Read again: a file changed while the suite ran leaves nobody able to say which files passed.
      if (passed && before !== undefined && await committedTree(repoRoot) === before) passes.set(passKey(before, mergeBase, proof), result);
      return result;
    },
    reusing: (runProof) => async (proof, mergeBase, repoRoot, target) => {
      const tree = passes.size === 0 || parseWhitelistedProof(proof, target)?.kind === "grep" ? undefined : await committedTree(repoRoot);
      const kept = tree === undefined ? undefined : passes.get(passKey(tree, mergeBase, proof));
      if (kept === undefined) return runProof(proof, mergeBase, repoRoot, target);
      log("pr_open.check_proof_child", { kind: "reused", reason: "self-check-pass" });
      return kept;
    },
  };
}

/**
 * Prepare the exact body an existing PR opener will send. Filed task branches resolve their
 * criteria from plan/tasks.yaml, receive their task trailer, and execute every local proof before
 * a REST argv can be built. Only a filed `kind: guard` runs head-only, matching the canonical CI
 * discrimination contract; ordinary product proofs still compare against the branch's merge base.
 * Other opener lanes keep their existing
 * body and are checked with the same author-time parser.
 *
 * The optional proof runner is a narrow positional test seam. Production callers omit it and run
 * the public `rmd check-proof --base` command.
 */
export function openPullRequestChecked(
  body: string,
  branch: string,
  repoRoot: string,
  baseRef = "origin/main",
  runProof: OpenPullRequestProofRunner = defaultProofRunner,
  /** W1-T4590: the repository this PR targets; proofs parse and run against ITS suite roots. */
  target?: SuiteRegistryTarget,
  canonicalOps?: CanonicalOpsCriteriaAtOpen,
  readTask?: FiledTaskReader,
): string {
  const taskId = filedTaskIdFromRunBranch(branch);
  if (!taskId) {
    const checked = acceptanceAuthorTimeCheck(body);
    if (!checked.ok) return reject(checked.message);
    return body;
  }

  const { executable: criteria, priorCredit } = filedCriteria(taskId, repoRoot, target, canonicalOps, readTask);

  const existingTrailer = extractTaskTrailerId(body);
  if (existingTrailer !== undefined && existingTrailer !== taskId) {
    return reject(`run branch names ${taskId}, but the body trailer names ${existingTrailer}`);
  }

  let checkedBody = priorCredit && !body.includes(priorCredit) ? `${priorCredit}\n\n${body}` : body;
  const diagnostics = acceptanceBlockDiagnostics(checkedBody);
  const bodyCriteria = parseAcceptanceBlock(checkedBody);
  if (!diagnostics.headerFound) {
    checkedBody = appendAcceptance(checkedBody, renderAcceptanceBlock(criteria));
  } else if (diagnostics.defective) {
    return reject(`the Acceptance block is malformed (${diagnostics.criteriaParsed}/${diagnostics.bulletsWritten} criteria parse)`);
  } else if (!sameCriteria(bodyCriteria, criteria)) {
    return reject(`the Acceptance block does not match ${taskId}'s filed criteria`);
  }

  if (existingTrailer === undefined) checkedBody = `${checkedBody.trimEnd()}\n\nRemudero-Task: ${taskId}`;
  const authorTime = acceptanceAuthorTimeCheck(checkedBody, { expectedTaskId: taskId });
  if (!authorTime.ok) return reject(authorTime.message);

  const mergeBase = mergeBaseFor(repoRoot, baseRef);
  for (const criterion of criteria) {
    const proof = criterion.proof.trim();
    if (!runnableProof(proof, target)) {
      return reject(`${taskId} has a proof the local check-proof command cannot execute: ${proof || "(empty)"}`);
    }
    const proofBase = (criterion as { kind?: unknown }).kind === "guard" ? undefined : mergeBase;
    const result = runProof(proof, proofBase, repoRoot, target);
    if (proofFailed(result)) {
      const detail = [result.error, result.stderr, result.stdout].filter(Boolean).join("\n").trim();
      const stale = result.status === STALE_PROOF || /\bexecuted_stale\b/.test(detail);
      const inconclusive: InconclusiveProofAtOpen | undefined = !stale && proofInconclusive(result)
        ? { proof, detail: detail.length > 3000 ? detail.slice(-3000) : detail, checkedBody, attempts: result.attempts ?? 1 }
        : undefined;
      const refusedProof: RefusedProofAtOpen = {
        proof, status: result.status, detail: boundedTail(detail, REFUSED_PROOF_DETAIL_MAX), mergeBase: proofBase,
      };
      if (!stale && result.status === NO_MATCH_PROOF && COLLECTED_NOTHING_CAUSE.test(detail)) {
        return reject(
          `${taskId} proof collected no tests (${proof}): the runner's scope does not reach the files holding its title, ` +
            `so a rebuild on this tree is refused the same way: ${detail}`,
          "proof-collected-nothing",
          undefined,
          undefined,
          runnerConfigDigest(repoRoot, "HEAD"),
          refusedProof,
        );
      }
      return reject(
        `${taskId} proof did not pass ${proofBase === undefined ? "at head" : "against merge base"} (${proof})${detail ? `: ${detail}` : `: exit ${result.status ?? result.signal ?? "unknown"}`}`,
        stale ? "stale-proof" : "branch-gap",
        result.status !== EXECUTED_PROOF_FAILURE || result.error || result.signal || stale
          ? undefined
          : { proof, detail, checkedBody },
        inconclusive,
        undefined,
        refusedProof,
      );
    }
  }
  return checkedBody;
}

/**
 * Run a filed run branch's proofs OFF THE EVENT LOOP before the synchronous open checks them, and
 * hand back a sync {@link OpenPullRequestProofRunner} that answers from those results. The daemon
 * opens a task's PR inside `runTask`, so the sync runner's `rmd check-proof` spawns held its loop
 * (1039 s over 36 loop_lag rows, 2026-10-06); `ghPrCreateFillCommand` stays sync and takes this.
 *
 * The SAME derivation and order as {@link openPullRequestChecked}: its criteria, its merge base, run
 * in sequence, stopping at the first proof it would refuse (unrunnable or failing) — so a proof the
 * sync loop never reaches is never run here either.
 *
 * A proof asked for that was not pre-run is REFUSED by name rather than run synchronously: that
 * would put the spawn back on the loop, and a refused open is re-dispatchable (`branch-gap`).
 */
export async function prerunPullRequestProofs(
  branch: string,
  repoRoot: string,
  baseRef = "origin/main",
  target?: SuiteRegistryTarget,
  runProofAsync: AsyncOpenPullRequestProofRunner = defaultProofRunnerAsync,
  canonicalOps?: CanonicalOpsCriteriaAtOpen,
  readTask?: FiledTaskReader,
): Promise<OpenPullRequestProofRunner> {
  const results = new Map<string, OpenPullRequestProofResult>();
  const key = (proof: string, mergeBase: string | undefined): string => `${mergeBase ?? "head-only"}\0${proof}`;
  const answer: OpenPullRequestProofRunner = (proof, mergeBase) =>
    results.get(key(proof, mergeBase)) ?? {
      status: null,
      error: `proof was not pre-run off the daemon loop (${proof}); refusing rather than blocking the loop on it`,
    };
  const taskId = filedTaskIdFromRunBranch(branch);
  if (!taskId) return answer; // not a filed run branch: the open runs no proofs
  let criteria: AcceptanceCriterion[];
  let mergeBase: string;
  try {
    criteria = filedCriteria(taskId, repoRoot, target, canonicalOps, readTask).executable;
    mergeBase = mergeBaseFor(repoRoot, baseRef);
  } catch (err) {
    // NOT A SUCCESS: a refusal here (no such task, no criteria, no merge base) is one the sync open
    // re-derives and throws itself, in its own order after the body checks. Pre-running nothing
    // leaves that refusal, and only it, to decide; any other error propagates unchanged.
    if (err instanceof PrOpenRefusedError) return answer;
    throw err;
  }
  for (const criterion of criteria) {
    const proof = criterion.proof.trim();
    if (!runnableProof(proof, target)) break;
    const proofBase = (criterion as { kind?: unknown }).kind === "guard" ? undefined : mergeBase;
    let result = await runProofAsync(proof, proofBase, repoRoot, target);
    // W1-T10742: a proof that reached no verdict is run once more through the same runner; a conclusive second
    // answer stands as the proof's result, and a second inconclusive one is the last word.
    if (proofInconclusive(result)) result = { ...(await runProofAsync(proof, proofBase, repoRoot, target)), attempts: 2 };
    results.set(key(proof, proofBase), result);
    if (proofFailed(result)) break;
  }
  return answer;
}

/**
 * W1-T6034: {@link openPullRequestChecked} with every proof run AWAITED, for a caller on the daemon
 * loop. The proofs run through `runProofAsync` (an `execFile` child by default) before the same
 * synchronous criteria loop reads their results, so its checks and verdicts are unchanged.
 */
export async function openPullRequestCheckedAsync(
  body: string,
  branch: string,
  repoRoot: string,
  baseRef = "origin/main",
  runProofAsync: AsyncOpenPullRequestProofRunner = defaultProofRunnerAsync,
  target?: SuiteRegistryTarget,
  canonicalOps?: CanonicalOpsCriteriaAtOpen,
): Promise<string> {
  const pinned = snapshotOpsCriteria(canonicalOps);
  const taskId = filedTaskIdFromRunBranch(branch);
  const readTask = taskId ? await readFiledTaskOnce(taskId, repoRoot) : undefined;
  const answer = await prerunPullRequestProofs(branch, repoRoot, baseRef, target, runProofAsync, pinned, readTask);
  return openPullRequestChecked(body, branch, repoRoot, baseRef, answer, target, pinned, readTask);
}

/** W1-T5520: an open PR for this task that is NOT the run's own branch. `trailer` means only the body's
 *  `Remudero-Task:` trailer named the task, the head being a non-run branch. */
export interface OtherOpenPr {
  number: number;
  url: string;
  head_ref: string;
  matched_by: "branch" | "trailer";
}

/** Every open row other than `ownBranch` that belongs to `taskId`, lowest number first. PURE. The `unfiled` sentinel and
 *  a phantom `run-<id>-build-<epoch>` id never reach TASK_ID_SHAPE, so neither can match (W1-T3535, W1-T3042). */
export function otherOpenPrCandidates(rows: readonly RestPullRow[], taskId: string, ownBranch: string): OtherOpenPr[] {
  if (!TASK_ID_SHAPE.test(taskId)) return [];
  const found: OtherOpenPr[] = [];
  for (const row of rows) {
    const headRef = row.head?.ref ?? "";
    if (headRef === ownBranch) continue;
    if (typeof row.number !== "number" || typeof row.html_url !== "string") continue;
    if (row.state !== undefined && row.state !== "open") continue;
    if (filedTaskIdFromRunBranch(headRef) === taskId) {
      found.push({ number: row.number, url: row.html_url, head_ref: headRef, matched_by: "branch" });
    } else if (extractTaskTrailerId(row.body ?? "") === taskId) {
      found.push({ number: row.number, url: row.html_url, head_ref: headRef, matched_by: "trailer" });
    }
  }
  return found.sort((a, b) => a.number - b.number);
}

/** The LOWEST-numbered open PR other than `ownBranch` that belongs to `taskId`, or undefined. PURE. A trailer-only
 *  match is returned here unfiltered; {@link readOtherOpenPrForTask} drops one that changes nothing outside plan/. */
export function findOtherOpenPrForTask(rows: readonly RestPullRow[], taskId: string, ownBranch: string): OtherOpenPr | undefined {
  return otherOpenPrCandidates(rows, taskId, ownBranch)[0];
}

export type OtherOpenPrReading =
  | { state: "none" }
  | ({ state: "found" } & OtherOpenPr)
  | { state: "unreadable"; error: string };

/** One injected async REST JSON read — the daemon passes `ghJsonAsync`, so no sync call lands on its loop. */
export type OpenPrJsonReader = (args: string[]) => Promise<unknown>;

const errorText = (err: unknown): string => String((err as Error)?.message ?? err);

/** One PR's changed paths, or the reason they could not be read — the failure rides in the return shape. */
async function readChangedPaths(
  owner: string,
  repo: string,
  prNumber: number,
  read: OpenPrJsonReader,
): Promise<{ paths: string[] } | { error: string }> {
  try {
    const files = await read(prFilesRestArgs(owner, repo, prNumber));
    if (!Array.isArray(files)) return { error: `pulls/${prNumber}/files was not an array` };
    return { paths: (files as Array<{ filename?: unknown }>).map((file) => String(file?.filename ?? "")) };
  } catch (err) {
    return { error: errorText(err) };
  }
}

/**
 * W1-T5520: is there ANOTHER open PR for this task? ONE list call, plus a `pulls/<n>/files` read only for a
 * trailer-only match, which counts only if it changes a path outside `plan/` — a plan amendment carrying the trailer
 * never blocks the build it describes. Any failed read is `unreadable`, never a guess at `none`.
 */
export async function readOtherOpenPrForTask(
  owner: string,
  repo: string,
  taskId: string,
  ownBranch: string,
  read: OpenPrJsonReader,
): Promise<OtherOpenPrReading> {
  let rows: unknown;
  try {
    rows = await read(openPrsRestArgs(owner, repo));
  } catch (err) {
    return { state: "unreadable", error: errorText(err) };
  }
  if (!Array.isArray(rows)) return { state: "unreadable", error: "the open-PR list was not an array" };
  let filesError: string | undefined;
  for (const candidate of otherOpenPrCandidates(rows as RestPullRow[], taskId, ownBranch)) {
    if (candidate.matched_by === "branch") return { state: "found", ...candidate };
    const changed = await readChangedPaths(owner, repo, candidate.number, read);
    if ("error" in changed) filesError ??= changed.error;
    else if (changed.paths.some((path) => !path.startsWith("plan/"))) return { state: "found", ...candidate };
  }
  return filesError === undefined ? { state: "none" } : { state: "unreadable", error: filesError };
}

/** The owned run-task publication row binds delivery spend to a PR. The same producer can adopt a
 * PR and reads the local head after publication, so this receipt cannot attest the initial head. */
export function repositoryFlowPublication(row: Record<string, unknown>) {
  if (row.step !== "pr.opened" || row.lane !== "run-task" || row.plan_only === true) return undefined;
  const { pr_url: url, task_id: task, run_id: run } = row;
  if (typeof url !== "string" || typeof task !== "string" || typeof run !== "string" ||
      task.length > 160 || !TASK_ID_SHAPE.test(task) || run.length === 0 || run.length > 160) return undefined;
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  if (!match || match[1]!.length > 240) return undefined;
  const prNumber = Number(match[2]);
  if (!Number.isSafeInteger(prNumber)) return undefined;
  return { repository: match[1]!, prNumber, task, run };
}
