/**
 * W1-T17930 — a passed, green pull request whose own files main changed is checked as the merge would land it: the merge
 * of its exact head with main's tip, type-checked, then every test either side changed and the suites nearest their sources.
 * Only a pass spares the branch update and the CI round behind it. This is not every suite in reach: for src/lib/sweep.ts
 * that is 4,194 suites and 417 minutes, longer than the round it would replace.
 * W1-T18270: when main changed the write-only ledger step baseline as well, its gate runs on the merged tree first.
 */
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
// @ts-expect-error a plain .mjs script with no declaration file.
import { DEFAULT_MANIFEST_RELATIVE_PATH, DURATION_STALENESS_FACTOR, loadManifest, weightedDurationMs } from "../../scripts/test-tier-manifest.mjs";
import { loopAvailableDeadline, systemClock } from "./clock.js";
import { topLevelTapFailures } from "./base-reproduction.js";
import { WRITE_ONLY_LEDGER_BASELINE } from "./baseline-self-serve.js";
import { coverageNarrowSuites, nearestSuites, SCOPED_COVERAGE_SUITE_CEILING } from "./coverage-narrow.js";
import { acquireDrainLock, DrainLockError, type DrainLockHandle } from "./drain-lock.js";
import { RmdError } from "./errors.js";
import { runStepsAsync, type Steps } from "./git-push.js";
import { originTipsSteps, type OriginTips } from "./merged-ratchet-verdict.js";
import { distanceRefreshCause, onlyOwnFilesRefresh, planSafetyGitAsync, WRITE_ONLY_LEDGER_GATE_SCRIPT, type PlanSafetyGit } from "./plan-pr-merge-safety.js";
import { proofChildEnv, proofSandboxArgv, proofSandboxStatus, type ProofSandboxStatus } from "./review.js";
import { execFileRouted } from "./spawn-helper.js";
import { acquireTestSlotAsync, type TestSlotLease } from "./test-slot.js";
import { makeTempDir } from "./tmp.js";
import { linkWorktreeNodeModules } from "./worker.js";

/** `running`: this check, or another pull request's, has not ended, or main outran its pass once, so it is asked again. `cannot-run`: no answer. */
export interface MergedHeadJudgement {
  verdict: "pass" | "refused" | "cannot-run" | "running";
  headSha: string;
  mainSha?: string;
  suites?: number;
  /** W1-T18286: the suites that failed the first run and were run once more, whatever the verdict. */
  rerunSuites?: string[];
  /** The write-only ledger step gate's answer, when main changed its baseline too. */
  ledgerGate?: "pass" | "refused";
  /** The source files either side changed whose importing suites did not all fit in the run. */
  partlyTested?: string[];
  reason?: string;
  elapsedMs?: number;
  /** W1-T18348: the pull request merged or closed while its suites ran, so there is no branch left to update. */
  ended?: true;
}

export interface MergedHeadTarget { prNumber: number; baseRef: string; headSha: string }

/** The merged-tree type check this module uses, in the shape `mergedHeadTypechecks` (merge-probe.ts) answers. */
export type MergedTreeTypecheck = (wt: string, ports: { mainRef: string }) => Promise<
  { outcome: "passes" | "head_fails" } | { outcome: "merged_fails"; text: string } | { outcome: "skipped"; reason: string }>;

let typecheckMergedTree: MergedTreeTypecheck | undefined;

/** cli/commands/sweep.ts hands over the one type check at load. An import here would be a cycle: merge-probe reads the sweep, and the
 *  sweep arms. With none registered the check gives no answer and says so on the row. */
export function registerMergedTreeTypecheck(typecheck: MergedTreeTypecheck): void {
  typecheckMergedTree = typecheck;
}

export interface MergedHeadPorts {
  /** Told which suites are about to run a second time. */
  onRerun?: (suites: string[]) => void;
  sandbox?: () => ProofSandboxStatus;
  slot?: (label: string, opts: { costMs: number }) => Promise<TestSlotLease>;
  /** W1-T18348: whether the pull request has merged or closed, read from GitHub. Asked once for each new main head. */
  pullRequestEnded?: () => Promise<boolean>;
  /** How often main's head is read while the suites run. */
  mainReadMs?: number;
}

const REASON_CAP = 600;
const OUTPUT_CAP_BYTES = 64 * 1024 * 1024;
const WORKTREE_KIND = "merged-head";
/** BACKSTOP: the gate took 37 s on a busy host (#23093); one that never ends must not hold the check's lock. */
const LEDGER_GATE_TIMEOUT_MS = 10 * 60_000;
/** One `git ls-remote` a minute, against a check that others wait on for up to 50 minutes (#23396). */
const MAIN_READ_MS = 60_000;

class NoAnswer extends RmdError {
  constructor(message: string, readonly ended = false) {
    super("github", 1, message);
  }
}

async function read(git: PlanSafetyGit, args: string[]): Promise<string> {
  const res = await git(args);
  if (res.status !== 0) throw new NoAnswer(`git ${args[0]} exited ${res.status}: ${res.stderr ?? ""}`);
  return res.stdout;
}

const tips = (git: PlanSafetyGit, target: MergedHeadTarget): Promise<OriginTips> =>
  runStepsAsync(originTipsSteps(git, target.baseRef, target.prNumber) as Steps<OriginTips>);

/** What each side changed since `base`, as plain paths. */
const changedFiles = async (git: PlanSafetyGit, base: string, tip: string): Promise<string[]> =>
  (await read(git, ["diff", "--name-only", "--no-renames", "-z", base, tip])).split("\0").filter(Boolean);

/** Why a pass no longer counts. `again`: main outran it, so the check is worth asking once more before the branch is updated. */
export interface MergedHeadMove { reason: string; again: boolean }

/** The heads main has already outrun once in this process (W1-T18112). The second time, the branch is updated. */
const outrunOnce = new Set<string>();
const headKey = (clone: string, target: MergedHeadTarget): string => `${clone}\u0000${target.prNumber}\u0000${target.headSha}`;

/**
 * Why a pass made from `target.headSha` and `mainSha` no longer counts; undefined when it does. W1-T18112: it outlives a
 * main that only moved forward over files which would not refresh this pull request, the merge step's own rule for one
 * main did not touch. Any other move of main, or one that cannot be read, asks the check again once.
 */
export async function mergedHeadMoved(clone: string, target: MergedHeadTarget, mainSha: string | undefined): Promise<MergedHeadMove | undefined> {
  const git = planSafetyGitAsync(clone);
  const outrun = (reason: string): MergedHeadMove => {
    const key = headKey(clone, target);
    const again = !outrunOnce.delete(key);
    if (again) outrunOnce.add(key);
    return { reason, again };
  };
  const now = await tips(git, target);
  if ("error" in now) return outrun(now.error);
  if (now.headSha !== target.headSha) return { reason: `the head moved from ${target.headSha} to ${now.headSha}`, again: false };
  if (now.mainSha === mainSha) return undefined;
  const moved = `main moved from ${mainSha} to ${now.mainSha}`;
  if (mainSha === undefined) return outrun(moved);
  try {
    await read(git, ["fetch", "--no-tags", "--quiet", "--no-write-fetch-head", "origin", `refs/heads/${target.baseRef}`]);
    await read(git, ["merge-base", "--is-ancestor", mainSha, now.mainSha]);
    const base = (await read(git, ["merge-base", mainSha, target.headSha])).trim();
    const cause = distanceRefreshCause(0, await changedFiles(git, base, target.headSha),
      { files: await changedFiles(git, mainSha, now.mainSha), truncated: false }, Infinity);
    return cause.reason === undefined ? undefined : outrun(`${moved}, changing ${cause.files.join(",")}`);
  } catch (error) {
    // Reason: main's new commits were not read, so they may touch this pull request's files and the pass does not count.
    return outrun(`${moved}, and its new commits were not read: ${String((error as Error)?.message ?? error)}`);
  }
}

/** A node test reporter that writes one line as each suite ends. The TAP report holds a finished suite back until every
 *  suite named before it has ended, so it cannot show progress. */
const SUITE_ENDED_REPORTER = `data:text/javascript,${encodeURIComponent(
  "export default async function* (events) { for await (const { type, data } of events) " +
  "if (type === 'test:complete' && data.nesting === 0 && data.file?.endsWith(data.name)) yield data.name + '\\n'; }")}`;

/**
 * W1-T18112 — stops a run in which no suite ends for `limitMs`. The suites' recorded costs come from CI runners, and a
 * full host runs a healthy suite several times slower, so the run as a whole has no limit. `ended` is the file the
 * reporter writes: its last write is the last suite's end.
 */
function stopWithoutProgress(ended: string, limitMs: number, total: number): { signal: AbortSignal; stopped: () => string | undefined; stop: (why: string) => void; cancel: () => void } {
  const controller = new AbortController();
  let cancelled = false;
  let reason: string | undefined;
  let disarm = (): void => {};
  const expire = async (): Promise<void> => {
    let count = 0;
    let quietMs = limitMs;
    try {
      count = (await readFile(ended, "utf8")).split("\n").length - 1;
      if (count > 0) quietMs = systemClock.now() - (await stat(ended)).mtimeMs;
    } catch (error) {
      void error; // Reason: progress that cannot be read is no progress, so the run is stopped at this limit.
    }
    if (cancelled) return;
    if (quietMs < limitMs) return arm(limitMs - quietMs);
    reason = `the suites did not finish: none ended for ${limitMs} ms, and ${count} of ${total} had ended`;
    controller.abort();
  };
  const arm = (ms: number): void => { disarm = loopAvailableDeadline(systemClock, ms, () => { void expire(); }); };
  arm(limitMs);
  const cancel = (): void => { cancelled = true; disarm(); };
  return { signal: controller.signal, stopped: () => reason, cancel, stop: (why) => { cancel(); reason ??= why; controller.abort(); } };
}

/** W1-T18348 — calls `ended` once the pull request has merged or closed. A merge moves main, so main's head is read by git and
 *  GitHub is asked only when it is new. Whatever cannot be read leaves the check running. */
function watchForEnd(git: PlanSafetyGit, target: MergedHeadTarget, mainSha: string, ports: MergedHeadPorts, ended: () => void): () => void {
  const { pullRequestEnded } = ports;
  if (pullRequestEnded === undefined) return () => {};
  let seen = mainSha;
  let cancelled = false;
  let disarm = (): void => {};
  const look = async (): Promise<void> => {
    try {
      const now = await tips(git, target);
      if (cancelled) return;
      if (!("error" in now) && now.mainSha !== seen) {
        seen = now.mainSha;
        if (await pullRequestEnded()) {
          if (!cancelled) ended();
          return;
        }
      }
    } catch (error) {
      void error; // Reason: an unread pull request may still be open, so its check goes on to its end.
    }
    if (!cancelled) disarm = loopAvailableDeadline(systemClock, ports.mainReadMs ?? MAIN_READ_MS, () => { void look(); });
  };
  void look();
  return () => { cancelled = true; disarm(); };
}

/** The write-only ledger step gate as CI runs it, in the proof sandbox on the merged tree, against main's own baseline. What it
 *  printed when it refuses, undefined when it passes. */
async function runLedgerGate(wt: string, mainSha: string, ports: MergedHeadPorts): Promise<string | undefined> {
  const sandbox = (ports.sandbox ?? proofSandboxStatus)();
  if (sandbox.mode !== "bwrap") throw new NoAnswer(`no sandbox to run ${WRITE_ONLY_LEDGER_GATE_SCRIPT} in: ${sandbox.reason}`);
  const home = makeTempDir("proof-home");
  try {
    await execFileRouted(sandbox.binary, [...proofSandboxArgv({ cwd: wt, home }), process.execPath, WRITE_ONLY_LEDGER_GATE_SCRIPT, "--base", mainSha],
      { cwd: wt, encoding: "utf8", maxBuffer: OUTPUT_CAP_BYTES, timeout: LEDGER_GATE_TIMEOUT_MS, env: { ...proofChildEnv(home), TMPDIR: "/tmp", NODE_V8_COVERAGE: "" } });
    return undefined;
  } catch (error) {
    const { code, stdout } = error as { code?: unknown; stdout?: unknown };
    if (code === 1) return String(stdout ?? "").trim();
    throw new NoAnswer(`${WRITE_ONLY_LEDGER_GATE_SCRIPT} gave no answer (exit ${String(code)}): ${String(stdout ?? "").trim() || String((error as Error)?.message)}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The suite files a failed run names. Undefined, so there is no second run, when the run did not reach its end or a
 *  failure names no suite of the run: what else failed is then unknown. */
function failedSuites(error: unknown, wt: string, suites: string[]): string[] | undefined {
  const { code, stdout } = error as { code?: unknown; stdout?: unknown };
  const tap = String(stdout ?? "");
  const root = realpathSync(wt);
  const files = [...new Set(topLevelTapFailures(tap).map((failure) => relative(root, failure.location ?? root)))];
  return code === 1 && /^# tests \d+$/m.test(tap) && files.length > 0 && files.every((file) => suites.includes(file)) ? files : undefined;
}

/** One `node --test` in the proof sandbox, stopped when its suites stop ending. Without a sandbox nothing runs: the suites are the pull request's code. */
async function runSuites(wt: string, suites: string[], ports: MergedHeadPorts, watch: (ended: () => void) => () => void): Promise<string | undefined> {
  const sandbox = (ports.sandbox ?? proofSandboxStatus)();
  if (sandbox.mode !== "bwrap") throw new NoAnswer(`no sandbox to run the suites in: ${sandbox.reason}`);
  const manifest = loadManifest(join(wt, DEFAULT_MANIFEST_RELATIVE_PATH)) as { thresholdMs: number; files: Record<string, number> };
  const costs = suites.map((f) => weightedDurationMs(f, manifest) as number);
  const costMs = costs.reduce((sum, ms) => sum + ms, 0);
  const slot = await (ports.slot ?? acquireTestSlotAsync)("merged-head-check", { costMs });
  const home = makeTempDir("proof-home");
  const ended = join(home, "suites-ended");
  let progress: ReturnType<typeof stopWithoutProgress> | undefined;
  let unwatch = (): void => {};
  let prEnded = false;
  try {
    if (slot.outcome !== "acquired" || slot.executionAllowed === false) throw new NoAnswer(`no test slot: ${slot.note}`);
    const argvFor = (files: string[], endedFile: string): string[] => [...proofSandboxArgv({ cwd: wt, home }), process.execPath, "--test", "--test-reporter=tap", "--test-reporter-destination=stdout",
      `--test-reporter=${SUITE_ENDED_REPORTER}`, `--test-reporter-destination=${endedFile}`, `--test-concurrency=${slot.concurrency}`,
      "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", ...files];
    const argv = argvFor(suites, ended);
    writeFileSync(ended, "");
    progress = stopWithoutProgress(ended, Math.max(manifest.thresholdMs, Math.ceil(Math.max(...costs) * (DURATION_STALENESS_FACTOR as number))), suites.length);
    const running = progress;
    unwatch = watch(() => { prEnded = true; running.stop("the pull request has ended, so its merge needs no check"); });
    const { stdout } = await execFileRouted(sandbox.binary, argv, { cwd: wt, encoding: "utf8", maxBuffer: OUTPUT_CAP_BYTES, stop: progress.signal,
      env: { ...proofChildEnv(home), ...slot.childEnvironment, TMPDIR: "/tmp", NODE_V8_COVERAGE: "" } }).catch(async (error: unknown) => {
      // W1-T18286: the failed suites alone, once more, as CI does before it reports red. The second run's answer is the answer.
      const first = progress!;
      const failed = first.stopped() === undefined ? failedSuites(error, wt, suites) : undefined;
      if (failed === undefined) throw error;
      first.cancel();
      ports.onRerun?.(failed);
      const endedAgain = join(home, "suites-ended-again");
      writeFileSync(endedAgain, "");
      const again = stopWithoutProgress(endedAgain, Math.max(manifest.thresholdMs, Math.ceil(Math.max(...failed.map((f) => costs[suites.indexOf(f)]!)) * (DURATION_STALENESS_FACTOR as number))), failed.length);
      const second = await execFileRouted(sandbox.binary, argvFor(failed, endedAgain), { cwd: wt, encoding: "utf8", maxBuffer: OUTPUT_CAP_BYTES,
        stop: AbortSignal.any([first.signal, again.signal]), env: { ...proofChildEnv(home), ...slot.childEnvironment, TMPDIR: "/tmp", NODE_V8_COVERAGE: "" } }).finally(() => {
        again.cancel();
        const quiet = again.stopped();
        if (quiet !== undefined) throw new NoAnswer(quiet);
      });
      // Node reports a file that ran no test as one passed test with the file's own name.
      const empty = failed.filter((f) => second.stdout.includes(` - ${f}\n`));
      if (empty.length > 0) throw new NoAnswer(`the second run ran no test of ${empty.join(", ")}`);
      return second;
    });
    const stopped = progress.stopped();
    if (stopped !== undefined) throw new NoAnswer(stopped, prEnded);
    const ran = Number(/^# tests (\d+)$/m.exec(stdout)?.[1] ?? 0);
    if (ran === 0 || !/^# fail 0$/m.test(stdout)) throw new NoAnswer("the run ended with no test summary");
    return undefined;
  } catch (error) {
    if (error instanceof NoAnswer) throw error;
    const failed = error as { code?: unknown; stdout?: unknown };
    const stopped = progress?.stopped();
    if (stopped !== undefined) throw new NoAnswer(stopped, prEnded);
    if (typeof failed.code !== "number") throw new NoAnswer(`the suites did not finish: ${String((error as Error).message)}`);
    const names = [...String(failed.stdout ?? "").matchAll(/^not ok \d+ - (.*)$/gm)].map((m) => m[1]);
    return `the suites failed (exit ${failed.code}): ${names.join("; ") || "no failing test named"}`;
  } finally {
    unwatch();
    progress?.cancel();
    slot.release();
    rmSync(home, { recursive: true, force: true });
  }
}

/** The merge of `target.headSha` with main's tip, checked in a throwaway worktree of the managed clone. Never throws. */
export async function checkMergedHead(clone: string, target: MergedHeadTarget, given: MergedHeadPorts = {}): Promise<MergedHeadJudgement> {
  const git = planSafetyGitAsync(clone);
  const started = systemClock.now();
  const { headSha } = target;
  let mainSha: string | undefined;
  let wt: string | undefined;
  let rerunSuites: string[] | undefined;
  const ports: MergedHeadPorts = { ...given, onRerun: (suites) => { rerunSuites = suites; } };
  const answer = (verdict: MergedHeadJudgement["verdict"], extra: Partial<MergedHeadJudgement> = {}): MergedHeadJudgement =>
    ({ verdict, headSha, ...(mainSha === undefined ? {} : { mainSha }), ...(rerunSuites === undefined ? {} : { rerunSuites }), ...extra, elapsedMs: systemClock.now() - started });
  try {
    const now = await tips(git, target);
    if ("error" in now) throw new NoAnswer(now.error);
    if (now.headSha !== headSha) throw new NoAnswer(`the head moved from ${headSha} to ${now.headSha}`);
    mainSha = now.mainSha;
    await read(git, ["fetch", "--no-tags", "--quiet", "--no-write-fetch-head", "origin", `refs/heads/${target.baseRef}`, `refs/pull/${target.prNumber}/head`]);
    const base = (await read(git, ["merge-base", mainSha, headSha])).trim();
    const [prFiles, mainFiles] = [await changedFiles(git, base, headSha), await changedFiles(git, base, mainSha)];
    if (!onlyOwnFilesRefresh(prFiles, { files: mainFiles, truncated: false })) throw new NoAnswer(`the PR's own files are not the only refresh cause at main ${mainSha}`);
    const merged = await git(["merge-tree", "--write-tree", "--no-messages", mainSha, headSha]);
    if (merged.status === 1) return answer("refused", { reason: "the merge with main conflicts" });
    const tree = merged.stdout.split("\n")[0]!.trim();
    if (merged.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) throw new NoAnswer(`git merge-tree exited ${merged.status} without a tree`);
    wt = makeTempDir(WORKTREE_KIND);
    await read(git, ["worktree", "add", "--quiet", "--force", "--detach", wt, headSha]);
    const linked = linkWorktreeNodeModules(clone, wt, { warn: () => {} });
    if (linked !== "linked") throw new NoAnswer(`the clone's node_modules is not this head's install: ${linked}`);
    if (typecheckMergedTree === undefined) throw new NoAnswer("no type check: none is registered in this process");
    const types = await typecheckMergedTree(wt, { mainRef: mainSha });
    if (types.outcome === "merged_fails") return answer("refused", { reason: `the merge with main does not type-check: ${types.text}`.slice(0, REASON_CAP) });
    if (types.outcome !== "passes") throw new NoAnswer(`no type check: ${types.outcome === "skipped" ? types.reason : types.outcome}`);
    // An unreferenced commit of the merged tree, so the worktree's git answers for the tree under test.
    const commit = (await read(git, ["-c", "user.name=rmd", "-c", "user.email=rmd@localhost", "commit-tree", tree, "-p", mainSha, "-p", headSha, "-m", "merged head check"])).trim();
    await read(planSafetyGitAsync(wt), ["checkout", "--quiet", "--detach", commit]);
    let ledgerGate: Pick<MergedHeadJudgement, "ledgerGate"> = {};
    if (mainFiles.includes(WRITE_ONLY_LEDGER_BASELINE)) {
      const refused = await runLedgerGate(wt, mainSha, ports);
      if (refused !== undefined) return answer("refused", { ledgerGate: "refused", reason: `the merge with main fails ${WRITE_ONLY_LEDGER_GATE_SCRIPT}: ${refused}`.slice(0, REASON_CAP) });
      ledgerGate = { ledgerGate: "pass" };
    }
    const near = nearestSuites(await coverageNarrowSuites(wt, [...new Set([...prFiles, ...mainFiles])]), SCOPED_COVERAGE_SUITE_CEILING);
    if (near === undefined) throw new NoAnswer(`the changed suites do not fit in a run of ${SCOPED_COVERAGE_SUITE_CEILING}, or there are none`);
    const from = mainSha;
    const red = await runSuites(wt, near.suites, ports, (ended) => watchForEnd(git, target, from, ports, ended));
    const ran = { ...ledgerGate, suites: near.suites.length, ...(near.cut.length > 0 ? { partlyTested: near.cut } : {}) };
    if (red !== undefined) return answer("refused", { ...ran, reason: red.slice(0, REASON_CAP) });
    return answer("pass", ran);
  } catch (error) {
    // Reason: whatever stopped the check, it gave no answer, and the caller updates the branch as before.
    return answer("cannot-run", { reason: String((error as Error)?.message ?? error).slice(0, REASON_CAP),
      ...(error instanceof NoAnswer && error.ended ? { ended: true as const } : {}) });
  } finally {
    if (wt !== undefined) {
      const removed = await git(["worktree", "remove", "--force", wt]);
      if (removed.status !== 0) console.error(`(merged head check: ${wt} was not removed: ${removed.stderr ?? ""})`);
      rmSync(wt, { recursive: true, force: true });
    }
  }
}

const checks = new Map<string, { done: Promise<MergedHeadJudgement>; settled?: MergedHeadJudgement }>();

/**
 * The check for one head, one at a time across every process that shares `lockPath`. With `wait` false the caller gets
 * `running` and asks again on a later pass, so a sweep pass is never held; the answer is handed over once. A pass is
 * given only while {@link mergedHeadMoved} lets it count; the first time main outruns one, the caller asks again.
 */
export async function judgeMergedHead(clone: string, target: MergedHeadTarget, lockPath: string, wait: boolean, ports: MergedHeadPorts = {}): Promise<MergedHeadJudgement> {
  const key = headKey(clone, target);
  let check = checks.get(key);
  if (check === undefined) {
    let lock: DrainLockHandle;
    try {
      lock = acquireDrainLock(lockPath);
    } catch (error) {
      if (!(error instanceof DrainLockError)) return { verdict: "cannot-run", headSha: target.headSha, reason: `the check's lock could not be taken: ${String((error as Error)?.message ?? error)}` };
      return { verdict: "running", headSha: target.headSha, reason: "another pull request's merge is being checked" };
    }
    const started: { done: Promise<MergedHeadJudgement>; settled?: MergedHeadJudgement } = {
      done: checkMergedHead(clone, target, ports).finally(() => lock.release()) };
    void started.done.then((judgement) => { started.settled = judgement; });
    checks.set(key, started);
    check = started;
  }
  if (!wait && check.settled === undefined) return { verdict: "running", headSha: target.headSha, reason: "the merge with main is being checked" };
  const judged = await check.done;
  checks.delete(key);
  if (judged.verdict !== "pass") return judged;
  const moved = await mergedHeadMoved(clone, target, judged.mainSha);
  return moved === undefined ? judged : outranJudgement(judged, moved);
}

/** The answer a pass becomes once `moved` says it no longer counts. */
export function outranJudgement(judged: MergedHeadJudgement, moved: MergedHeadMove): MergedHeadJudgement {
  return { ...judged, verdict: moved.again ? "running" : "cannot-run", reason: moved.reason.slice(0, REASON_CAP) };
}

/** What one judgement adds to the arm's own ledger row. */
export function mergedHeadLedgerFields(j: MergedHeadJudgement): Record<string, unknown> {
  return { verdict: j.verdict, head_sha: j.headSha, ...(j.mainSha ? { main_sha: j.mainSha } : {}), ...(j.suites !== undefined ? { suites: j.suites } : {}),
    ...(j.rerunSuites ? { rerun_suites: j.rerunSuites } : {}), ...(j.ledgerGate ? { ledger_gate: j.ledgerGate } : {}),
    ...(j.partlyTested ? { partly_tested: j.partlyTested } : {}), ...(j.reason ? { reason: j.reason } : {}),
    ...(j.elapsedMs !== undefined ? { elapsed_ms: j.elapsedMs } : {}) };
}
