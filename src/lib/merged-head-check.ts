/**
 * W1-T17930 — a passed, green pull request whose own files main changed is checked as the merge would land it: the merge
 * of its exact head with main's tip, type-checked, then every test either side changed and the suites nearest their sources.
 * Only a pass spares the branch update and the CI round behind it. This is not every suite in reach: for src/lib/sweep.ts
 * that is 4,194 suites and 417 minutes, longer than the round it would replace.
 */
import { rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
// @ts-expect-error a plain .mjs script with no declaration file.
import { DEFAULT_MANIFEST_RELATIVE_PATH, DURATION_STALENESS_FACTOR, loadManifest, weightedDurationMs } from "../../scripts/test-tier-manifest.mjs";
import { loopAvailableDeadline, systemClock } from "./clock.js";
import { coverageNarrowSuites, nearestSuites, SCOPED_COVERAGE_SUITE_CEILING } from "./coverage-narrow.js";
import { acquireDrainLock, DrainLockError, type DrainLockHandle } from "./drain-lock.js";
import { RmdError } from "./errors.js";
import { runStepsAsync, type Steps } from "./git-push.js";
import { originTipsSteps, type OriginTips } from "./merged-ratchet-verdict.js";
import { distanceRefreshCause, onlyOwnFilesRefresh, planSafetyGitAsync, type PlanSafetyGit } from "./plan-pr-merge-safety.js";
import { proofChildEnv, proofSandboxArgv, proofSandboxStatus, type ProofSandboxStatus } from "./review.js";
import { execFileRouted } from "./spawn-helper.js";
import { acquireTestSlotAsync, REVIEWS_FIRST_UNTIL_WAITED_MS, type TestSlotLease } from "./test-slot.js";
import { makeTempDir } from "./tmp.js";
import { linkWorktreeNodeModules } from "./worker.js";

/** `running`: this check, or another pull request's, has not ended, or main outran its pass once, so it is asked again. `cannot-run`: no answer. */
export interface MergedHeadJudgement {
  verdict: "pass" | "refused" | "cannot-run" | "running";
  headSha: string;
  mainSha?: string;
  suites?: number;
  /** The source files either side changed whose importing suites did not all fit in the run. */
  partlyTested?: string[];
  reason?: string;
  elapsedMs?: number;
  /** How the suites shared the host's test slot (W1-T18232): the runs they were split into, the time spent waiting for the
   *  slot, and how often it was given back to a waiting review. Absent when no suite was reached. */
  slot?: SlotUse;
}

export interface SlotUse { batches: number; waitedMs: number; yields: number }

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
  sandbox?: () => ProofSandboxStatus;
  slot?: (label: string, opts: { costMs: number }) => Promise<TestSlotLease>;
}

const REASON_CAP = 600;
const OUTPUT_CAP_BYTES = 64 * 1024 * 1024;
const WORKTREE_KIND = "merged-head";

class NoAnswer extends RmdError {
  constructor(message: string) {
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
function stopWithoutProgress(ended: string, limitMs: number, before: number, total: number): { signal: AbortSignal; stopped: () => string | undefined; cancel: () => void } {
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
    reason = `the suites did not finish: none ended for ${limitMs} ms, and ${before + count} of ${total} had ended`;
    controller.abort();
  };
  const arm = (ms: number): void => { disarm = loopAvailableDeadline(systemClock, ms, () => { void expire(); }); };
  arm(limitMs);
  return { signal: controller.signal, stopped: () => reason, cancel: () => { cancelled = true; disarm(); } };
}

/** How many of the suites left to run go in the next batch: as many, in order, as the slot's concurrency gets through in the
 *  time of the slowest chosen suite, so no batch outlasts the longest piece of work that cannot be split anyway. */
function batchSize(costs: readonly number[], roomMs: number): number {
  let left = roomMs - costs[0]!;
  let size = 1;
  while (size < costs.length && costs[size]! <= left) left -= costs[size++]!;
  return size;
}

/**
 * The suites in the proof sandbox, a batch at a time on one host test slot. Without a sandbox nothing runs: the suites are
 * the pull request's code. W1-T18232: between two batches the slot goes back when a review waits for it. A check that has
 * waited as long as the line itself lets reviews go first keeps its slot, so reviews cannot hold a merge back for good.
 */
async function runSuites(wt: string, suites: string[], ports: MergedHeadPorts, use: SlotUse): Promise<string | undefined> {
  const sandbox = (ports.sandbox ?? proofSandboxStatus)();
  if (sandbox.mode !== "bwrap") throw new NoAnswer(`no sandbox to run the suites in: ${sandbox.reason}`);
  const manifest = loadManifest(join(wt, DEFAULT_MANIFEST_RELATIVE_PATH)) as { thresholdMs: number; files: Record<string, number> };
  const costs = suites.map((f) => weightedDurationMs(f, manifest) as number);
  const limitMs = Math.max(manifest.thresholdMs, Math.ceil(Math.max(...costs) * (DURATION_STALENESS_FACTOR as number)));
  let done = 0;
  const takeSlot = async (): Promise<TestSlotLease> => {
    const costMs = costs.slice(done).reduce((sum, ms) => sum + ms, 0);
    const lease = await (ports.slot ?? acquireTestSlotAsync)("merged-head-check", { costMs });
    use.waitedMs += lease.waitedMs;
    if (lease.outcome === "acquired" && lease.executionAllowed !== false) return lease;
    lease.release();
    throw new NoAnswer(`no test slot: ${lease.note}`);
  };
  let slot = await takeSlot();
  try {
    while (done < suites.length) {
      if (use.batches > 0 && use.waitedMs < REVIEWS_FIRST_UNTIL_WAITED_MS && slot.reviewWaits?.()) {
        slot.release();
        use.yields += 1;
        slot = await takeSlot();
      }
      use.batches += 1;
      const batch = suites.slice(done, done + batchSize(costs.slice(done), Math.max(...costs) * slot.concurrency));
      const red = await runBatch(sandbox.binary, wt, batch, slot, { limitMs, before: done, total: suites.length });
      if (red !== undefined) return red;
      done += batch.length;
    }
    return undefined;
  } finally {
    slot.release();
  }
}

/** One `node --test`, stopped when its suites stop ending. */
async function runBatch(binary: string, wt: string, suites: string[], slot: TestSlotLease,
  limit: { limitMs: number; before: number; total: number }): Promise<string | undefined> {
  const home = makeTempDir("proof-home");
  const ended = join(home, "suites-ended");
  let progress: ReturnType<typeof stopWithoutProgress> | undefined;
  try {
    const argv = [...proofSandboxArgv({ cwd: wt, home }), process.execPath, "--test", "--test-reporter=tap", "--test-reporter-destination=stdout",
      `--test-reporter=${SUITE_ENDED_REPORTER}`, `--test-reporter-destination=${ended}`, `--test-concurrency=${slot.concurrency}`,
      "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", ...suites];
    writeFileSync(ended, "");
    progress = stopWithoutProgress(ended, limit.limitMs, limit.before, limit.total);
    const { stdout } = await execFileRouted(binary, argv, { cwd: wt, encoding: "utf8", maxBuffer: OUTPUT_CAP_BYTES, stop: progress.signal,
      env: { ...proofChildEnv(home), ...slot.childEnvironment, TMPDIR: "/tmp", NODE_V8_COVERAGE: "" } });
    const stopped = progress.stopped();
    if (stopped !== undefined) throw new NoAnswer(stopped);
    const ran = Number(/^# tests (\d+)$/m.exec(stdout)?.[1] ?? 0);
    if (ran === 0 || !/^# fail 0$/m.test(stdout)) throw new NoAnswer("the run ended with no test summary");
    return undefined;
  } catch (error) {
    if (error instanceof NoAnswer) throw error;
    const failed = error as { code?: unknown; stdout?: unknown };
    const stopped = progress?.stopped();
    if (stopped !== undefined) throw new NoAnswer(stopped);
    if (typeof failed.code !== "number") throw new NoAnswer(`the suites did not finish: ${String((error as Error).message)}`);
    const names = [...String(failed.stdout ?? "").matchAll(/^not ok \d+ - (.*)$/gm)].map((m) => m[1]);
    return `the suites failed (exit ${failed.code}): ${names.join("; ") || "no failing test named"}`;
  } finally {
    progress?.cancel();
    rmSync(home, { recursive: true, force: true });
  }
}

/** The merge of `target.headSha` with main's tip, checked in a throwaway worktree of the managed clone. Never throws. */
export async function checkMergedHead(clone: string, target: MergedHeadTarget, ports: MergedHeadPorts = {}): Promise<MergedHeadJudgement> {
  const git = planSafetyGitAsync(clone);
  const started = systemClock.now();
  const { headSha } = target;
  let mainSha: string | undefined;
  let wt: string | undefined;
  const slot: SlotUse = { batches: 0, waitedMs: 0, yields: 0 };
  const answer = (verdict: MergedHeadJudgement["verdict"], extra: Partial<MergedHeadJudgement> = {}): MergedHeadJudgement =>
    ({ verdict, headSha, ...(mainSha === undefined ? {} : { mainSha }), ...extra,
      ...(slot.batches > 0 || slot.waitedMs > 0 ? { slot } : {}), elapsedMs: systemClock.now() - started });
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
    const near = nearestSuites(await coverageNarrowSuites(wt, [...new Set([...prFiles, ...mainFiles])]), SCOPED_COVERAGE_SUITE_CEILING);
    if (near === undefined) throw new NoAnswer(`the changed suites do not fit in a run of ${SCOPED_COVERAGE_SUITE_CEILING}, or there are none`);
    const red = await runSuites(wt, near.suites, ports, slot);
    const ran = { suites: near.suites.length, ...(near.cut.length > 0 ? { partlyTested: near.cut } : {}) };
    if (red !== undefined) return answer("refused", { ...ran, reason: red.slice(0, REASON_CAP) });
    return answer("pass", ran);
  } catch (error) {
    // Reason: whatever stopped the check, it gave no answer, and the caller updates the branch as before.
    return answer("cannot-run", { reason: String((error as Error)?.message ?? error).slice(0, REASON_CAP) });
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
    ...(j.partlyTested ? { partly_tested: j.partlyTested } : {}), ...(j.reason ? { reason: j.reason } : {}),
    ...(j.slot ? { batches: j.slot.batches, slot_waited_ms: j.slot.waitedMs, slot_yields: j.slot.yields } : {}),
    ...(j.elapsedMs !== undefined ? { elapsed_ms: j.elapsedMs } : {}) };
}
