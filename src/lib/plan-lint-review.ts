// src/lib/plan-lint-review.ts — W1-T15548. The review-time plan lint, moved out of src/run-task.ts unchanged in behaviour.
// It must never import src/run-task.ts: run-task imports it, and the lint child it launches IS run-task's `lint-plan` verb.
import { spawn, type SpawnSyncReturns } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHILD_ENTRY_SPAWNED_STEP, childEntryArgv, childEntrySpawnedRow } from "./child-entry-argv.js";
import { formatTail } from "./proofExecutor.js";
import type { PlanLintOutcome } from "./review.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { killProcessGroup } from "./worker-containment.js";

/** What the lint child reports back; the same shape as run-task's `CensusChildResult`. */
export type PlanLintChildResult = Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "stderr" | "error">;

/**
 * W1-T4423 — THE LINT A PLAN-ONLY PASS NAMES, RUN BY THE REVIEW ITSELF. A consumer repo's CI has no lint-plan job, so remudero-site #133 merged PORTAL-T27
 * with two violations under a status claiming lint-plan had gated it. This runs `lint-plan:fast`'s selection, the `lint-plan` verb offline over the
 * tasks the PR changed against its merge base, on the TARGET repo's plan at the PR head. Git preparation and the lint child are awaited so the daemon loop
 * stays available. A missing summary reads as "could not run", never as clean.
 */
export async function lintPlanForReview(
  headCheckoutDir: string | undefined,
  git: (cwd: string, args: string[]) => string | Promise<string> = (cwd, args) => hostWorktreeGitAsync(cwd, args, { timeout: 120_000 }),
  run: (argv: string[], options: { cwd: string; signal?: AbortSignal }) => Promise<PlanLintChildResult> = spawnReviewPlanLint,
  options: { signal?: AbortSignal; log?: (step: string, extra?: Record<string, unknown>) => void; codeRoot?: string } = {},
): Promise<PlanLintOutcome> {
  if (!headCheckoutDir) return { ran: false, reason: "no PR-head checkout" };
  try {
    // A stale origin/main moves the merge base back and widens the changed-task scope onto other filings.
    await git(headCheckoutDir, ["fetch", "--quiet", "--no-tags", "origin", "main"]);
  } catch (e) {
    console.error(`### lint-plan for review: origin/main not refreshed (${String((e as Error).message).split("\n")[0]})`);
  }
  let mergeBase: string;
  try {
    mergeBase = (await git(headCheckoutDir, ["merge-base", "origin/main", "HEAD"])).trim();
  } catch (e) {
    return { ran: false, reason: `no merge base: ${String((e as Error).message).split("\n")[0]}` };
  }
  try {
    if (options.signal?.aborted) return { ran: false, reason: "lint-plan aborted", aborted: true };
    // W1-T16975: the child is THIS harness's run-task, never the invoking checkout's. The root is this module's own
    // (src/lib/ → the package root), so from a product checkout (W1-T12517) it never names a missing <product>/src/run-task.ts.
    const harnessRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
    const launch = childEntryArgv(harnessRoot, "run-task", "src/run-task.ts", ["lint-plan", "--plan",
      join(headCheckoutDir, "plan", "tasks.yaml"), "--base", mergeBase, "--offline", "--repo-root", headCheckoutDir,
      ...(options.codeRoot === undefined ? [] : ["--code-root", options.codeRoot])],
      undefined, { log: options.log });
    options.log?.(CHILD_ENTRY_SPAWNED_STEP, childEntrySpawnedRow("run-task", "lint-plan", launch));
    // W1-T20355: a lint that crashed before its summary judged nothing, so it runs once more. One ledger row either way.
    let crashed: PlanLintChildResult | undefined;
    for (;;) {
      const result = await run(launch.argv, { cwd: harnessRoot, signal: options.signal });
      if (options.signal?.aborted) return { ran: false, reason: "lint-plan aborted", aborted: true };
      if (result.error) return { ran: false, reason: `lint-plan could not start: ${result.error.message}` };
      if (result.signal) return { ran: false, reason: `lint-plan killed by ${result.signal}` };
      if (result.status === null) return { ran: false, reason: "lint-plan exited without a status" };
      const lines = `${result.stdout}\n${result.stderr}`.split(/\r?\n/);
      const outcome = planLintOutcomeFromOutput(result.status, lines, mergeBase, existsSync(join(headCheckoutDir, "plan", "tasks.d")));
      if (outcome.ran) {
        if (crashed) logPlanLintUnreadable(crashed, "crashed once, then ran", options.log, { recovered: true });
        return outcome;
      }
      if ("refused" in outcome || crashed) return planLintUnreadable(outcome, result, options.log);
      crashed = result;
    }
  } catch (e) {
    return { ran: false, reason: `lint-plan threw: ${String((e as Error).message).split("\n")[0]}` };
  }
}

function logPlanLintUnreadable(
  result: PlanLintChildResult,
  reason: string,
  log: ((step: string, extra?: Record<string, unknown>) => void) | undefined,
  extra: Record<string, unknown> = {},
): string {
  const tail = formatTail(result.stdout, result.stderr, 20, 2000);
  log?.(PLAN_LINT_UNREADABLE_STEP, { exit_status: result.status, signal: result.signal ?? null, reason, tail, ...extra });
  return tail;
}

/** W1-T11225: the ledger step that keeps what a lint child printed when it finished with no summary. */
const PLAN_LINT_UNREADABLE_STEP = "review.plan_lint_unreadable";
const PLAN_LINT_PRINTED_MAX = 160;

/**
 * W1-T11225 — A "COULD NOT RUN" LINT VERDICT CARRIES ITS OWN CAUSE. The child's output was captured and then discarded,
 * so "lint-plan exited 1 with no summary" (wreckterra#6, remudero-site#359) named no cause anyone could read. Ledger the
 * redacted, bounded tail under its own step, and end the reason with the last line the child printed, even when that line
 * is the `### rmd lint-plan:` line the reason was read from. A child that printed nothing keeps its reason unchanged.
 * W1-T20355: a crash ends in stack frames, which name no cause, so the line above them is the one the reason carries.
 */
function planLintUnreadable(
  outcome: Extract<PlanLintOutcome, { ran: false }>,
  result: PlanLintChildResult,
  log: ((step: string, extra?: Record<string, unknown>) => void) | undefined,
): PlanLintOutcome {
  const tail = logPlanLintUnreadable(result, outcome.reason, log);
  const printedLines = tail.split("\n").filter((line) => line.trim() !== "");
  const last = printedLines.findLast((line) => !/^\s+at /.test(line)) ?? printedLines.at(-1);
  if (last === undefined) return outcome;
  const printed = last.length > PLAN_LINT_PRINTED_MAX ? `${last.slice(0, PLAN_LINT_PRINTED_MAX - 1)}…` : last;
  return { ...outcome, reason: `${outcome.reason}; it printed: ${printed}` };
}

/** The lint leads its own process group, so cancellation reaches its Git descendants too. No new timeout. */
function spawnReviewPlanLint(argv: string[], options: { cwd: string; signal?: AbortSignal }): Promise<PlanLintChildResult> {
  return new Promise((resolveChild) => {
    const child = spawn(process.execPath, argv, { cwd: options.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, RMD_SELF_SYNC_DONE: "1" } });
    let stdout = "", stderr = "";
    let error: Error | undefined;
    child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    child.once("error", (cause: Error) => { error = cause; });
    child.once("close", (status, signal) => {
      options.signal?.removeEventListener("abort", abort);
      resolveChild({ status, signal, stdout, stderr, ...(error ? { error } : {}) });
    });
    const abort = (): void => { if (child.pid !== undefined) killProcessGroup(child.pid); };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
  });
}

/** The shard directory as the skip note has always named it. */
const SHARD_DIR_LABEL = ["plan", "tasks.d"].join("/");

/** W1-T4423: read the `lint-plan` verb's printed report back into violations. `monolith-filing` is dropped for a
 *  repo that keeps no shard directory under its plan dir: the shard convention is core's, and such a repo can only file in the monolith. */
export function planLintOutcomeFromOutput(code: number, lines: string[], mergeBase: string, hasShardDir: boolean): PlanLintOutcome {
  const summary = lines.map((l) => /rmd lint-plan: (\d+) task\(s\) checked/.exec(l)).find((m) => m !== null);
  if (code === 2 || !summary) {
    const named = lines.find((l) => l.startsWith("### rmd lint-plan:"));
    const reason = (named ?? `lint-plan exited ${code} with no summary`).replace(/^### rmd lint-plan: /, "");
    // W1-T15550: `refused` marks a child that ran and turned its input down by name; see run-task's `filedPlanRefusal`.
    const outcome = { ran: false as const, reason, ...(code === 2 && named !== undefined ? { refused: true as const } : {}) };
    return outcome;
  }
  const violations: string[] = [];
  let taskId = "";
  for (const line of lines) {
    const header = /^✗ (\S+): \d+ violation\(s\)/.exec(line);
    const row = /^ {4}\[([^\]]+)\] (.*)$/.exec(line);
    if (header) taskId = header[1];
    else if (line.startsWith("✗ ")) violations.push(line.slice(2)); // plan/policy.yaml, which names no task
    else if (row) violations.push(`${taskId} [${row[1]}] ${row[2]}`);
  }
  const kept = hasShardDir ? violations : violations.filter((v) => !v.includes(" [monolith-filing] "));
  if (code === 1 && violations.length === 0) kept.push("lint-plan exited 1 with no violation it could name");
  const dropped = violations.length - kept.length;
  return {
    ran: true,
    label: `lint-plan changed-task pass (offline) vs merge base ${mergeBase.slice(0, 12)}`,
    checked: Number(summary[1]),
    violations: kept,
    ...(dropped > 0 ? { skipped: `${dropped} monolith-filing skipped, no ${SHARD_DIR_LABEL}` } : {}),
  };
}
