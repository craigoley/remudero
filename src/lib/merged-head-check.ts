/**
 * W1-T17930 — a passed, green pull request whose own files main changed is checked as the merge would land it: its exact
 * head must merge with main's tip without a conflict, and the merged tree must type-check. No suite runs here (W1-T18362, the
 * operator's decision): the 40-suite run never passed one, and main's own CI runs them all right after the merge.
 * Only a pass spares the branch update and the CI round behind it.
 * W1-T19116: the merged tree compiles against an install of its own package files, and the suites of each limits file main changed run on it.
 * A head that passed its review is checked while its own CI still runs, when no other check is in line ({@link checkMergedHeadEarly}).
 * W1-T19764: a whole-code rule either side added since the merge base runs on it too. When that is all there is to judge, nothing else does.
 * W1-T18270: when main changed the write-only ledger step baseline as well, its gate runs on the merged tree too.
 */
import { existsSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "./clock.js";
import { WRITE_ONLY_LEDGER_BASELINE } from "./baseline-self-serve.js";
import { acquireDrainLock, DrainLockError, type DrainLockHandle } from "./drain-lock.js";
import { RmdError } from "./errors.js";
import { runStepsAsync, type Steps } from "./git-push.js";
import { originTipsSteps, type OriginTips } from "./merged-ratchet-verdict.js";
import { distanceRefreshCause, limitsSuitesFor, onlyOwnFilesRefresh, planSafetyGitAsync, WRITE_ONLY_LEDGER_GATE_SCRIPT, type PlanSafetyGit } from "./plan-pr-merge-safety.js";
import { ensureDepsAsync, proofChildEnv, proofSandboxArgv, proofSandboxStatus, registerReviewerCheckout, type ProofSandboxStatus } from "./review.js";
import { execFileRouted } from "./spawn-helper.js";
import { StaticPlace } from "./test-slot.js";
import { makeTempDir } from "./tmp.js";
import { ruleVerdict, unseenRules, type UnseenRules } from "./unseen-rules.js";
import { linkWorktreeNodeModules } from "./worker.js";

/** `running`: this check, or another pull request's, has not ended, or main outran its pass once, so it is asked again. `cannot-run`: no answer. */
export interface MergedHeadJudgement {
  verdict: "pass" | "refused" | "cannot-run" | "running";
  headSha: string;
  mainSha?: string;
  /** The write-only ledger step gate's answer, when main changed its baseline too. */
  ledgerGate?: "pass" | "refused";
  /** The suites run on the merged tree because main changed the limits files they enforce. */
  limitsSuites?: string[];
  /** W1-T19764: the new whole-code rules that ran on the merged tree, and the ones that gave no answer in two tries. */
  rules?: string[];
  rulesUnanswered?: string[];
  /** The rules are all this check had to judge, so an answer it could not give holds nothing back. */
  rulesOnly?: true;
  reason?: string;
  elapsedMs?: number;
  /** W1-T18348: the pull request merged or closed before its check answered, so there is no branch left to update. */
  ended?: true;
  /** The check ran while the head's own CI did ({@link checkMergedHeadEarly}). */
  early?: true;
  /** Main changed nothing this check judges. */
  unneeded?: true;
}

export interface MergedHeadTarget { prNumber: number; baseRef: string; headSha: string }

/** The merged-tree type check this module uses, in the shape `mergedHeadTypechecks` (merge-probe.ts) answers. */
export type MergedTreeTypecheck = (wt: string, ports: { mainRef: string; place?: StaticPlace }) => Promise<
  { outcome: "passes" | "head_fails" } | { outcome: "merged_fails"; text: string } | { outcome: "skipped"; reason: string }>;

let typecheckMergedTree: MergedTreeTypecheck | undefined;

/** cli/commands/sweep.ts hands over the one type check at load. An import here would be a cycle: merge-probe reads the sweep, and the
 *  sweep arms. With none registered the check gives no answer and says so on the row. */
export function registerMergedTreeTypecheck(typecheck: MergedTreeTypecheck): void {
  typecheckMergedTree = typecheck;
}

export interface MergedHeadPorts {
  sandbox?: () => ProofSandboxStatus;
  /** Gives a worktree the install its own package files name; false when there is none. */
  install?: (wt: string) => Promise<boolean>;
  /** W1-T18348: whether the pull request has merged or closed, read from GitHub. Asked when a check's turn comes after a wait, and before any answer but a pass. */
  pullRequestEnded?: () => Promise<boolean>;
  /** The memory place the checks in this line share. */
  place?: StaticPlace;
  sleep?: (ms: number) => Promise<unknown>;
}

const REASON_CAP = 600;
const OUTPUT_CAP_BYTES = 64 * 1024 * 1024;
const WORKTREE_KIND = "merged-head";
/** How often a check in line looks whether another process still holds the lock: one small file read. */
const LOCK_POLL_MS = 2_000;
const sleepMs = (ms: number): Promise<unknown> => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });
/** BACKSTOP: the gate took 37 s on a busy host (#23093); one that never ends must not hold the check's lock. */
const LEDGER_GATE_TIMEOUT_MS = 10 * 60_000;
/** BACKSTOP: a rule suite takes 1 to 15 s; past this its answer is not worth the merge it holds. */
const RULES_TIMEOUT_MS = 2 * 60_000;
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
/** W1-T19461: how to put a head back in line, for each head a pass that does not wait has asked about. */
const askAgain = new Map<string, () => void>();
const headKey = (clone: string, target: MergedHeadTarget): string => `${clone}\u0000${target.prNumber}\u0000${target.headSha}`;

/**
 * Why a pass made from `target.headSha` and `mainSha` no longer counts; undefined when it does. W1-T18112: it outlives a
 * main that only moved forward over files which would not refresh this pull request, the merge step's own rule for one
 * main did not touch. Any other move of main, or one that cannot be read, asks the check again once. W1-T19461: for a caller
 * that does not wait, that is done here. From 12-24 to 12-27 such a head had no place in line until a later pass, 2.6 min p50.
 */
export async function mergedHeadMoved(clone: string, target: MergedHeadTarget, mainSha: string | undefined): Promise<MergedHeadMove | undefined> {
  return movedSince(clone, target, mainSha, (reason) => {
    const key = headKey(clone, target);
    const again = !outrunOnce.delete(key);
    if (again) outrunOnce.add(key);
    const ask = askAgain.get(key);
    askAgain.delete(key);
    if (again) ask?.();
    return { reason, again };
  });
}

async function movedSince(clone: string, target: MergedHeadTarget, mainSha: string | undefined,
  outrun: (reason: string) => MergedHeadMove): Promise<MergedHeadMove | undefined> {
  const git = planSafetyGitAsync(clone);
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
    const prFiles = await changedFiles(git, base, target.headSha), mainFiles = await changedFiles(git, mainSha, now.mainSha);
    const cause = distanceRefreshCause(0, prFiles, { files: mainFiles, truncated: false }, Infinity);
    if (cause.reason !== undefined) return outrun(`${moved}, changing ${cause.files.join(",")}`);
    // Only main's own new rules: a pull request that adds one would otherwise be outrun by every merge that touches source.
    const { main: rules } = await unseenRules(git, { base: mainSha, mainSha: now.mainSha, headSha: mainSha }, { prFiles, mainFiles: [] });
    return rules.length === 0 ? undefined : outrun(`${moved}, adding the rule ${rules.join(",")}`);
  } catch (error) {
    // Reason: main's new commits were not read, so they may touch this pull request's files and the pass does not count.
    return outrun(`${moved}, and its new commits were not read: ${String((error as Error)?.message ?? error)}`);
  }
}

/** W1-T19764: the new whole-code rules a merge of this head has not been checked under. Fetches both tips first. */
export async function rulesUnseenByCi(clone: string, target: MergedHeadTarget): Promise<string[]> {
  const git = planSafetyGitAsync(clone);
  const now = await tips(git, target);
  if ("error" in now) throw new NoAnswer(now.error);
  await read(git, ["fetch", "--no-tags", "--quiet", "--no-write-fetch-head", "origin", `refs/heads/${target.baseRef}`, `refs/pull/${target.prNumber}/head`]);
  const base = (await read(git, ["merge-base", now.mainSha, target.headSha])).trim();
  const rules = await unseenRules(git, { base, mainSha: now.mainSha, headSha: target.headSha },
    { prFiles: await changedFiles(git, base, target.headSha), mainFiles: await changedFiles(git, base, now.mainSha) });
  return [...rules.main, ...rules.head];
}

const INSTALL_INPUTS = ["package.json", "package-lock.json"];

/** The install reviews give a checkout: the stored one for its lockfile, else a new one with no package script run. */
export async function lockfileInstall(wt: string): Promise<boolean> {
  registerReviewerCheckout(wt);
  return await ensureDepsAsync(wt, undefined, { proofTree: true }) && existsSync(join(wt, "node_modules"));
}

/** Gives `wt` the install of the merged tree's package files. The clone's own install lags main's: after main took #24230 on
 *  2026-12-26, every check for over two hours had no answer because of it. */
async function installMergedPackages(clone: string, wt: string, headSha: string, tree: string, ports: MergedHeadPorts): Promise<void> {
  const git = planSafetyGitAsync(wt);
  const changed = (await read(git, ["diff", "--name-only", "--no-renames", "--diff-filter=M", headSha, tree, "--", ...INSTALL_INPUTS])).split("\n").filter(Boolean);
  if (changed.length > 0) await read(git, ["checkout", "--quiet", tree, "--", ...changed]);
  const linked = linkWorktreeNodeModules(clone, wt, { warn: () => {} });
  if (linked === "linked") return;
  const why = `the clone's node_modules is not this head's install: ${linked}`;
  if (linked !== "linked-lockfile-mismatch") throw new NoAnswer(why);
  unlinkSync(join(wt, "node_modules"));
  if (!await (ports.install ?? lockfileInstall)(wt)) throw new NoAnswer(`${why}, and no matching install could be made`);
}

/** Runs one of the merged tree's own checks in the proof sandbox. What it printed when it refuses, undefined when it passes. */
async function runOnMergedTree(wt: string, name: string, args: readonly string[], ports: MergedHeadPorts, ran: (stdout: string) => boolean = () => true,
  timeout = LEDGER_GATE_TIMEOUT_MS): Promise<string | undefined> {
  const sandbox = (ports.sandbox ?? proofSandboxStatus)();
  if (sandbox.mode !== "bwrap") throw new NoAnswer(`no sandbox to run ${name} in: ${sandbox.reason}`);
  const home = makeTempDir("proof-home");
  try {
    const out = await execFileRouted(sandbox.binary, [...proofSandboxArgv({ cwd: wt, home }), process.execPath, ...args],
      { cwd: wt, encoding: "utf8", maxBuffer: OUTPUT_CAP_BYTES, timeout, env: { ...proofChildEnv(home), TMPDIR: "/tmp", NODE_V8_COVERAGE: "" } });
    if (!ran(out.stdout)) throw new NoAnswer(`${name} ran no test`);
    return undefined;
  } catch (error) {
    if (error instanceof NoAnswer) throw error;
    const { code, stdout } = error as { code?: unknown; stdout?: unknown };
    if (code === 1) return String(stdout ?? "").trim();
    throw new NoAnswer(`${name} gave no answer (exit ${String(code)}): ${String(stdout ?? "").trim() || String((error as Error)?.message)}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The write-only ledger step gate as CI runs it, against main's own baseline. */
const runLedgerGate = (wt: string, mainSha: string, ports: MergedHeadPorts): Promise<string | undefined> =>
  runOnMergedTree(wt, WRITE_ONLY_LEDGER_GATE_SCRIPT, [WRITE_ONLY_LEDGER_GATE_SCRIPT, "--base", mainSha], ports);

const SUITE_ARGS = ["--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", "--test", "--test-reporter=tap"];

/** W1-T19764: the failed tests of one rule suite on the tree checked out in `wt`; undefined when two tries gave no answer. */
async function runRule(wt: string, suite: string, ports: MergedHeadPorts): Promise<Map<string, string> | undefined> {
  for (let tries = 0; tries < 2; tries++) {
    try {
      const said = await runOnMergedTree(wt, suite, [...SUITE_ARGS, suite], ports, (stdout) => ruleVerdict(stdout) !== undefined, RULES_TIMEOUT_MS);
      const failed = said === undefined ? new Map<string, string>() : ruleVerdict(said);
      if (failed !== undefined && (said === undefined || failed.size > 0)) return failed;
    } catch (error) {
      console.error(`(merged head check: rule ${suite}, try ${tries + 1}: ${String((error as Error)?.message ?? error).slice(0, REASON_CAP)})`);
    }
  }
  return undefined;
}

/** Runs each new rule on the merged tree. A rule refuses the merge only for a test that passes on the tree of the side that added it. */
async function judgeRules(wt: string, commit: string, sides: { rules: UnseenRules; mainSha: string; headSha: string }, ports: MergedHeadPorts):
  Promise<Pick<MergedHeadJudgement, "rules" | "rulesUnanswered"> & { refusal?: string }> {
  const ran: string[] = [], unanswered: string[] = [];
  const fields = () => ({ ...(ran.length > 0 ? { rules: ran } : {}), ...(unanswered.length > 0 ? { rulesUnanswered: unanswered } : {}) });
  const checkout = (sha: string) => read(planSafetyGitAsync(wt), ["checkout", "--quiet", "--detach", sha]);
  for (const [suite, side] of [...sides.rules.main.map((s) => [s, sides.mainSha] as const), ...sides.rules.head.map((s) => [s, sides.headSha] as const)]) {
    const merged = await runRule(wt, suite, ports);
    if (merged === undefined) { unanswered.push(suite); continue; }
    if (merged.size > 0) {
      await checkout(side);
      const alone = await runRule(wt, suite, ports);
      await checkout(commit);
      if (alone === undefined) { unanswered.push(suite); continue; }
      const broken = [...merged].filter(([name]) => !alone.has(name));
      ran.push(suite);
      if (broken.length > 0) return { ...fields(), refusal: `the merge with main breaks the rule ${suite}: ${broken.map(([name, said]) => `${name}: ${said}`).join("; ")}` };
      continue;
    }
    ran.push(suite);
  }
  return fields();
}

/** One limits file's suite as CI runs it. Its failed tests by name when it refuses. */
async function runLimitsSuite(wt: string, suite: string, ports: MergedHeadPorts): Promise<string | undefined> {
  const said = await runOnMergedTree(wt, suite, [...SUITE_ARGS, suite], ports,
    (stdout) => /^# pass [1-9]/m.test(stdout));
  return said === undefined ? undefined : said.split("\n").filter((line) => /^\s*not ok /.test(line)).join("; ") || said;
}

/** W1-T18348: true only when the pull request was read and has merged or closed. */
async function hasEnded(ports: MergedHeadPorts): Promise<boolean> {
  try {
    return (await ports.pullRequestEnded?.()) === true;
  } catch (error) {
    void error; // Reason: an unread pull request may still be open, so its check goes on and its answer stands.
    return false;
  }
}
const endedJudgement = (headSha: string): MergedHeadJudgement =>
  ({ verdict: "cannot-run", headSha, ended: true, reason: "the pull request has ended, so its merge needs no check" });

/** The merge of `target.headSha` with main's tip, checked in a throwaway worktree of the managed clone. Never throws. */
export async function checkMergedHead(clone: string, target: MergedHeadTarget, ports: MergedHeadPorts = {}): Promise<MergedHeadJudgement> {
  const git = planSafetyGitAsync(clone);
  const started = systemClock.now();
  const { headSha } = target;
  let mainSha: string | undefined;
  let wt: string | undefined;
  let rulesOnly = false;
  const answer = (verdict: MergedHeadJudgement["verdict"], extra: Partial<MergedHeadJudgement> = {}): MergedHeadJudgement =>
    ({ verdict, headSha, ...(mainSha === undefined ? {} : { mainSha }), ...(rulesOnly ? { rulesOnly } : {}), ...extra, elapsedMs: systemClock.now() - started });
  try {
    const now = await tips(git, target);
    if ("error" in now) throw new NoAnswer(now.error);
    if (now.headSha !== headSha) throw new NoAnswer(`the head moved from ${headSha} to ${now.headSha}`);
    mainSha = now.mainSha;
    await read(git, ["fetch", "--no-tags", "--quiet", "--no-write-fetch-head", "origin", `refs/heads/${target.baseRef}`, `refs/pull/${target.prNumber}/head`]);
    const base = (await read(git, ["merge-base", mainSha, headSha])).trim();
    const [prFiles, mainFiles] = [await changedFiles(git, base, headSha), await changedFiles(git, base, mainSha)];
    const main = { files: mainFiles, truncated: false };
    const rules = await unseenRules(git, { base, mainSha, headSha }, { prFiles, mainFiles });
    const newRules = rules.main.length + rules.head.length > 0;
    rulesOnly = newRules && distanceRefreshCause(0, prFiles, main, Infinity).reason === undefined;
    if (!rulesOnly && !onlyOwnFilesRefresh(prFiles, main)) {
      return answer("cannot-run", { unneeded: true, reason: `main ${mainSha} changed more than the PR's own files, the CI workflows, the packages and the limits files it can judge` });
    }
    const merged = await git(["merge-tree", "--write-tree", "--no-messages", mainSha, headSha]);
    if (merged.status === 1) return answer("refused", { reason: "the merge with main conflicts" });
    const tree = merged.stdout.split("\n")[0]!.trim();
    if (merged.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) throw new NoAnswer(`git merge-tree exited ${merged.status} without a tree`);
    wt = makeTempDir(WORKTREE_KIND);
    await read(git, ["worktree", "add", "--quiet", "--force", "--detach", wt, headSha]);
    await installMergedPackages(clone, wt, headSha, tree, ports);
    if (!rulesOnly) {
      if (typecheckMergedTree === undefined) throw new NoAnswer("no type check: none is registered in this process");
      const types = await typecheckMergedTree(wt, { mainRef: mainSha, ...(ports.place ? { place: ports.place } : {}) });
      if (types.outcome === "merged_fails") return answer("refused", { reason: `the merge with main does not type-check: ${types.text}`.slice(0, REASON_CAP) });
      if (types.outcome !== "passes") throw new NoAnswer(`no type check: ${types.outcome === "skipped" ? types.reason : types.outcome}`);
    }
    const limitsSuites = limitsSuitesFor(mainFiles);
    const gated = mainFiles.includes(WRITE_ONLY_LEDGER_BASELINE);
    if (!gated && limitsSuites.length === 0 && !newRules) return answer("pass");
    // An unreferenced commit of the merged tree, so the worktree's git answers for the tree under test.
    const commit = (await read(git, ["-c", "user.name=rmd", "-c", "user.email=rmd@localhost", "commit-tree", tree, "-p", mainSha, "-p", headSha, "-m", "merged head check"])).trim();
    await read(planSafetyGitAsync(wt), ["checkout", "--quiet", "--detach", commit]);
    let ranSuites: Partial<MergedHeadJudgement> = limitsSuites.length > 0 ? { limitsSuites } : {};
    for (const suite of limitsSuites) {
      const said = await runLimitsSuite(wt, suite, ports);
      if (said !== undefined) return answer("refused", { ...ranSuites, reason: `the merge with main fails ${suite}: ${said}`.slice(0, REASON_CAP) });
    }
    if (newRules) {
      const { refusal, ...ruled } = await judgeRules(wt, commit, { rules, mainSha, headSha }, ports);
      ranSuites = { ...ranSuites, ...ruled };
      if (refusal !== undefined) return answer("refused", { ...ranSuites, reason: refusal.slice(0, REASON_CAP) });
    }
    if (!gated) return answer("pass", ranSuites);
    const refused = await runLedgerGate(wt, mainSha, ports);
    return refused === undefined ? answer("pass", { ...ranSuites, ledgerGate: "pass" })
      : answer("refused", { ...ranSuites, ledgerGate: "refused", reason: `the merge with main fails ${WRITE_ONLY_LEDGER_GATE_SCRIPT}: ${refused}`.slice(0, REASON_CAP) });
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

const passListeners = new Set<(headSha: string) => void>();

/** W1-T18721: calls `onPass` with each head whose check passes in this process, so its merge need not wait for the next sweep. */
export function watchMergedHeadPasses(onPass: (headSha: string) => void): () => void {
  passListeners.add(onPass);
  return () => { passListeners.delete(onPass); };
}

interface HeadCheck { done: Promise<MergedHeadJudgement>; settled?: MergedHeadJudgement; early?: true; asked?: true }
const checks = new Map<string, HeadCheck>();

/** The newest check in line for each lock file. A check asked for while another runs here starts when that one ends (W1-T18362):
 *  the sweep asks for every passed pull request in one pass, and one start a pass made each wait for a pass of its own.
 *  W1-T18591: they share one memory place, given back when the line is empty, so the line waits for memory once. */
const lines = new Map<string, { last: Promise<unknown>; place: StaticPlace }>();

function takeLock(lockPath: string, headSha: string): DrainLockHandle | MergedHeadJudgement {
  try {
    return acquireDrainLock(lockPath);
  } catch (error) {
    if (!(error instanceof DrainLockError)) return { verdict: "cannot-run", headSha, reason: `the check's lock could not be taken: ${String((error as Error)?.message ?? error)}` };
    return { verdict: "running", headSha, reason: "another pull request's merge is being checked" };
  }
}

async function checkUnderLock(lock: DrainLockHandle, clone: string, target: MergedHeadTarget, ports: MergedHeadPorts): Promise<MergedHeadJudgement> {
  try {
    let judged = await checkMergedHead(clone, target, ports);
    // W1-T19764: the caller merges without this answer, so it gets a second chance first.
    if (judged.verdict === "cannot-run" && judged.rulesOnly) judged = await checkMergedHead(clone, target, ports);
    return judged.verdict !== "pass" && await hasEnded(ports) ? { ...judged, ...endedJudgement(target.headSha) } : judged;
  } finally {
    lock.release();
  }
}

/** W1-T18721: a check in line also waits while another process holds the lock. From 12-23 11:09Z to 12-24 18:20Z, 62 merge tries
 *  were turned away by that, and each head then had no place in any line until a later sweep asked again. */
async function checkInTurn(before: Promise<unknown>, clone: string, target: MergedHeadTarget, lockPath: string, ports: MergedHeadPorts): Promise<MergedHeadJudgement> {
  await before;
  for (;;) {
    if (await hasEnded(ports)) return endedJudgement(target.headSha);
    const lock = takeLock(lockPath, target.headSha);
    if (!("verdict" in lock)) return checkUnderLock(lock, clone, target, ports);
    if (lock.verdict !== "running") return lock;
    await (ports.sleep ?? sleepMs)(LOCK_POLL_MS);
  }
}

/** Puts a check in line and in {@link checks}, and says what it is; an answer instead when it can't be put there. */
function putInLine(clone: string, target: MergedHeadTarget, lockPath: string, wait: boolean, ports: MergedHeadPorts, early?: true): HeadCheck | MergedHeadJudgement {
  const key = headKey(clone, target);
  const line = lines.get(lockPath), place = line?.place ?? new StaticPlace();
  const inLine = { ...ports, place };
  let done: Promise<MergedHeadJudgement>;
  if (line === undefined) {
    const lock = takeLock(lockPath, target.headSha);
    if (!("verdict" in lock)) done = checkUnderLock(lock, clone, target, inLine);
    else if (wait || early || lock.verdict !== "running") return lock;
    else done = checkInTurn((ports.sleep ?? sleepMs)(LOCK_POLL_MS), clone, target, lockPath, inLine);
  } else done = checkInTurn(line.last, clone, target, lockPath, inLine);
  const started: HeadCheck = { done, ...(early ? { early } : {}) };
  lines.set(lockPath, { last: done, place });
  void done.then((judgement) => {
    started.settled = judgement;
    const kept = judgement.verdict === "pass";
    // An early check that did not pass answers nobody: main may have changed since, so the merge step's own check decides.
    if (early && !kept) checks.delete(key);
    if (kept && (!early || started.asked)) for (const listener of passListeners) listener(target.headSha);
    if (lines.get(lockPath)?.last === done) {
      lines.delete(lockPath);
      place.release();
    }
    if (early && !kept && started.asked && !judgement.ended) putInLine(clone, target, lockPath, false, ports);
  });
  checks.set(key, started);
  return started;
}

/** The head commits an early check has judged in this process, and the main at which a head's last one had nothing to judge. */
const judgedEarly = new Map<string, string | undefined>();
const JUDGED = "judged";
const earlyKey = (headSha: string, lockPath: string): string => `${lockPath}\u0000${headSha}`;

/** Whether an early check of `headSha` would start now. Reads nothing, so a pass can ask it for every head that waits. */
export function earlyCheckDue(headSha: string, lockPath: string, mainSha: string | undefined): boolean {
  const key = earlyKey(headSha, lockPath), last = judgedEarly.get(key);
  return !lines.has(lockPath) && !(judgedEarly.has(key) && (last === JUDGED || last === mainSha));
}

/**
 * Checks a head that passed its review while its own CI still runs, so the answer is there when CI ends. Asked for only at
 * green, it added its own run to the wait of 84 of 300 direct merges on 2026-12-27: 103 s at the median, 208 s at the 90th percentile.
 * It starts only when no other check runs or waits, and it takes a turn in line, so checks still run one at a time. Only a
 * pass is kept, and {@link judgeMergedHead} uses it only while main has changed nothing it would have to judge again. A head gets
 * one early check, and until main changes something of its own, one look at each `mainSha`.
 */
export async function checkMergedHeadEarly(clone: string, target: MergedHeadTarget, lockPath: string, mainSha: string | undefined, ports: MergedHeadPorts = {}): Promise<void> {
  if (!earlyCheckDue(target.headSha, lockPath, mainSha) || checks.has(headKey(clone, target))) return;
  const check = putInLine(clone, target, lockPath, false, ports, true);
  if ("verdict" in check) return;
  const judged = await check.done;
  judgedEarly.set(earlyKey(target.headSha, lockPath), judged.unneeded ? mainSha : JUDGED);
}

/**
 * The check for one head, one at a time across every process that shares `lockPath`, and in the order asked within this
 * one. With `wait` false the caller gets `running` and asks again on a later pass, so a sweep pass is never held; its
 * check keeps a place in line even while another process holds the lock. The answer is handed over once. A pass is given only while {@link mergedHeadMoved} lets it count; the first time main
 * outruns one, the caller asks again.
 */
export async function judgeMergedHead(clone: string, target: MergedHeadTarget, lockPath: string, wait: boolean, ports: MergedHeadPorts = {}): Promise<MergedHeadJudgement> {
  const key = headKey(clone, target);
  if (!wait) askAgain.set(key, () => { void judgeMergedHead(clone, target, lockPath, false, ports); });
  let check = checks.get(key);
  if (check === undefined) {
    const started = putInLine(clone, target, lockPath, wait, ports);
    if ("verdict" in started) return started;
    check = started;
  }
  check.asked = true;
  if (!wait && check.settled === undefined) return { verdict: "running", headSha: target.headSha, reason: "the merge with main is being checked" };
  const judged = await check.done;
  if (check.early) {
    // Main outrunning an early pass is no outrun of the merge step's own check: that one is asked for now, as if this never ran.
    const counts = judged.verdict === "pass" && await movedSince(clone, target, judged.mainSha, (reason) => ({ reason, again: true })) === undefined;
    if (checks.get(key) === check) checks.delete(key);
    if (judged.ended) askAgain.delete(key);
    return counts || judged.ended ? { ...judged, early: true } : judgeMergedHead(clone, target, lockPath, wait, ports);
  }
  checks.delete(key);
  if (judged.verdict !== "pass") {
    askAgain.delete(key);
    return judged;
  }
  const moved = await mergedHeadMoved(clone, target, judged.mainSha);
  return moved === undefined ? judged : outranJudgement(judged, moved);
}

/** The answer a pass becomes once `moved` says it no longer counts. */
export function outranJudgement(judged: MergedHeadJudgement, moved: MergedHeadMove): MergedHeadJudgement {
  return { ...judged, verdict: moved.again ? "running" : "cannot-run", reason: moved.reason.slice(0, REASON_CAP) };
}

/** What one judgement adds to the arm's own ledger row. */
export function mergedHeadLedgerFields(j: MergedHeadJudgement): Record<string, unknown> {
  return { verdict: j.verdict, head_sha: j.headSha, ...(j.mainSha ? { main_sha: j.mainSha } : {}),
    ...(j.ledgerGate ? { ledger_gate: j.ledgerGate } : {}), ...(j.limitsSuites ? { limits_suites: j.limitsSuites } : {}),
    ...(j.rules ? { rules: j.rules } : {}), ...(j.rulesUnanswered ? { rules_unanswered: j.rulesUnanswered } : {}), ...(j.reason ? { reason: j.reason } : {}),
    ...(j.elapsedMs !== undefined ? { elapsed_ms: j.elapsedMs } : {}), ...(j.early ? { early: true } : {}) };
}
