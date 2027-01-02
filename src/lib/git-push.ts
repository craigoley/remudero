import { execFile, execFileSync, spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { systemClock, type Clock } from "./clock.js";
import { childEntryArgv } from "./child-entry-argv.js";
import { configPath, loadConfig, type Config } from "./config.js";
import { auditThisReuse, dropPushGatePass, gateVerdictsDir, harnessRecipe, pushGateKeyDigest, recordPushGatePass, reusablePushGatePass, type PushGateKey } from "./gate-verdict-record.js";
import { refreshInstallationToken } from "./github-app.js";
import { PUSH_AUTH_REFUSAL_RE } from "./non-worker-verdict.js";
import { appendLedger, deriveLedgerActor } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { daemonOwnedProcess, openLearnedReservation } from "./host-memory-learning.js";
import { recordValidationShadow } from "./validation-memory-shadow.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { assertLiveWriteAllowed } from "./live-write-guard.js";
import { decideHeadWrite, headWriteHeldByReview, headWriteHoldMessage, liveHeadHolds, type HeadWriteHold } from "./branch-update.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { execFileRouted } from "./spawn-helper.js";
import { dropGateHome, RMD_TMP_PREFIX } from "./tmp.js";
import {
  probeProofSandbox, PROOF_SANDBOX_BINARY, proofChildEnv, proofSandboxArgv, ProofSandboxUnavailableError, type ProofSandboxStatus,
} from "./review.js";
import {
  HOST_GIT_CONFIG,
  HOST_HOOKS_DIR,
  harnessHooksDir,
  hostWorktreeGit,
  hostWorktreeGitAsync,
  pinnedConfigValue,
  pinnedConfigValueAsync,
  pinWorktreeGit,
  type PinnedWorktreeGit,
} from "./worktree-git.js";

/**
 * THE git-push LEAF — the single place this codebase pushes a branch to origin.
 *
 * WHY IT EXISTS. The other three outward operations already had a shared leaf that the
 * live-write guard could sit in: `ghPrCreateFillCommand` for `gh pr create`,
 * `ghIssueGateway().create` for `gh issue create`, and `ghPrMergeSquash`/`realArmDeps()`
 * for `gh pr merge`. `git push` had none — it was written out longhand at NINE call sites
 * across SEVEN top-level functions in two files, so the guard had to be repeated at each
 * one and six of those repetitions sat after a `spawnWorker` call inside commands that
 * take no injectable deps, making them unreachable from any offline test. A guard that
 * cannot be tested is a guard nobody has shown works.
 *
 * Routing every push through here means the boundary is guarded BY CONSTRUCTION: a new
 * call site cannot forget, because there is nothing to forget — it just calls this.
 * `test/live-write-guard.test.ts`'s structural test fails the build if a raw inlined git
 * push reappears anywhere in src/ outside this function. (That sentence deliberately does
 * NOT spell out the argv: the structural test matches on argv substrings, so quoting the
 * shape in a comment would recruit this comment into its own unguarded-call list.)
 *
 * The `exec` seam is the whole point of the extraction: a test drives the real guard and
 * the real argv construction with an injected recorder, no worker and no remote.
 */
export class PushFailedError extends RmdError {
  /** The child's stderr, verbatim. The whole point: a caller deciding how to REACT to a failed push
   *  needs the reason, and `execFileSync`'s own message carries only the argv. */
  readonly stderrText: string;
  constructor(message: string, stderrText: string, readonly cause: unknown) {
    // GENERIC_EXIT_CODE, which is what a plain `extends Error` already resolved to through
    // exitCodeFor — so adopting the envelope changes the discriminant and NOT the exit status.
    super("git", GENERIC_EXIT_CODE, message, { stderrText });
    this.name = "PushFailedError";
    this.stderrText = stderrText;
  }
}

/**
 * W1-T15389 — the push would replace a head a live review holds (W1-T15111's record), so nothing was pushed. A
 * {@link PushFailedError}, so every caller that already treats a failed push as "not this time" stays correct; the
 * `head_write.deferred_review_in_flight` row names the holder. `RMD_OVER_LIVE_REVIEW=<reason>` lets an operator push.
 */
export class HeadHeldByReviewError extends PushFailedError {
  constructor(readonly hold: HeadWriteHold, ref: string) {
    const message = `refusing to push ${ref}: ${headWriteHoldMessage(hold)}; nothing was pushed`;
    super(message, message, undefined);
    this.name = "HeadHeldByReviewError";
  }
}

/**
 * W1-T3310 — CAPTURE THE PUSH'S STDERR, AND RE-EMIT IT.
 *
 * MEASURED: with `stdio: "inherit"` the child's stderr goes straight to the terminal and
 * `execFileSync`'s thrown error keeps NONE of it —
 *
 *     execFileSync("bash", ["-c", "echo TEXT >&2; exit 1"], { stdio: "inherit" })
 *       e.message -> "Command failed: bash -c echo TEXT >&2; exit 1"
 *       e.stderr  -> null
 *
 * so the daemon saw `Command failed: git -C <worktree> push origin HEAD` and could not tell this
 * repo's own pre-push gate refusing from a dead credential or a non-fast-forward. It therefore
 * classified every push failure as a crash and spent three of docker's five restarts on gate
 * refusals in one day, while dispatching normally in between.
 *
 * THE TRADE, STATED. stderr is now PIPED rather than inherited, which means git's progress output is
 * buffered for the duration of the push instead of streaming. It is re-emitted immediately
 * afterwards, on success and on failure alike, so nothing is hidden — only delayed, by the length of
 * one push. That is the right side of the trade: a push takes seconds, and a failure whose reason
 * was invisible to the process that had to react to it took the fleet down three times.
 * `stdio: "ignore"` is untouched — those two fix-rung call sites asked for silence deliberately.
 */
export function defaultPushExec(file: string, args: string[], opts: { stdio: "inherit" | "ignore" }): void {
  if (opts.stdio === "ignore") {
    execFileSync(file, args, opts);
    return;
  }
  try {
    const out = execFileSync(file, args, { stdio: ["inherit", "inherit", "pipe"] });
    void out;
  } catch (err) {
    const captured = (err as { stderr?: Buffer | string } | null)?.stderr;
    const text = captured === undefined || captured === null ? "" : String(captured);
    // RE-EMITTED BEFORE THROWING, so the operator's terminal shows exactly what it showed before
    // this change — the refusal, verbatim — and the caller additionally gets it as data.
    if (text.length > 0) process.stderr.write(text);
    throw new PushFailedError(`${String((err as Error)?.message ?? err)}\n${text}`.trimEnd(), text, err);
  }
}

const execFilePromise = promisify(execFile);

/** W1-T5284 — {@link defaultPushExec} off the event loop: the run-branch push held the daemon loop
 *  14.7 s in one profile window. The child's stdout is written through as `inherit` would; a failed
 *  push re-emits its stderr and throws the same {@link PushFailedError}. */
export async function defaultPushExecAsync(file: string, args: string[], opts: { stdio: "inherit" | "ignore" }): Promise<void> {
  if (opts.stdio === "ignore") {
    await execFilePromise(file, args, { encoding: "utf8" });
    return;
  }
  try {
    const { stdout } = await execFilePromise(file, args, { encoding: "utf8" });
    if (stdout) process.stdout.write(stdout);
  } catch (err) {
    const failed = err as { stdout?: string; stderr?: string } | null;
    if (failed?.stdout) process.stdout.write(failed.stdout);
    const text = failed?.stderr ?? "";
    if (text.length > 0) process.stderr.write(text);
    throw new PushFailedError(`${String((err as Error)?.message ?? err)}\n${text}`.trimEnd(), text, err);
  }
}

/** Injected by tests to observe the argv without running git. */
export type PushExec = (file: string, args: string[], opts: { stdio: "inherit" | "ignore" }) => void;

/** {@link PushExec} for {@link gitPushRunBranchAsync}: awaited when it returns a promise. */
export type PushExecAsync = (file: string, args: string[], opts: { stdio: "inherit" | "ignore" }) => void | Promise<void>;

/** Options per call site — every divergence between the nine sites is a parameter here,
 *  never a second implementation. `stdio` is "ignore" only at the two best-effort fix-rung
 *  sites; `setUpstream` is true only at spike.ts's push-fallback, which used `push -u`.
 *  `force` (W1-T1012) is true only at the two call sites that just amended the worktree's
 *  own last commit (appending the `Remudero-Task:` trailer, `appendTaskTrailerToCommit`,
 *  run-task.ts) AFTER that commit was already on origin — the amend rewrites the tip sha,
 *  so a plain push is a non-fast-forward rejection.
 *
 *  THAT LAST SENTENCE USED TO READ "owned exclusively by this one run, so nobody else's work
 *  is ever discarded". W1-T3221 measured it false — an operator now works lane-owned PRs by
 *  hand, so the branch is SHARED — and `force` therefore carries a lease; see
 *  {@link leasedForcePushSteps}. */
export interface PushRunBranchOpts {
  stdio?: "inherit" | "ignore";
  setUpstream?: boolean;
  force?: boolean;
  exec?: PushExec;
  /**
   * W1-T2610 — THE POST-CONDITION. The sha the CALLER believes it is landing (a fix rung
   * passes the sha it just committed). OPTIONAL and additive: omitted, this function is
   * byte-identical to its pre-W1-T2610 self — the seven non-fix call sites that never pass
   * this stay untouched.
   *
   * WHY THIS CATCHES THE ZERO-REFS-PUSHED CASE A NON-FAST-FORWARD CHECK CANNOT (the incident
   * behind DAEMON-1788016810368 / PR #3261): when a fix round's own worktree gets rewound
   * back to origin's tip BETWEEN the commit and this push, the ref this push actually sends
   * is already on the remote — `git push` sees a legal, zero-ref fast-forward and exits 0
   * with nothing to report, especially with `stdio: "ignore"` (the two fix-rung sites this
   * option exists for). A fast-forward check never fires there; it isn't a disagreement, it's
   * an agreement on the WRONG sha. So this never inspects git's push output at all — it reads
   * the worktree's OWN head with `capture` (the same seam {@link gitPushEmptyCommit} uses,
   * never `stdio`, which the fix-rung sites throw away) right before the push runs, and
   * compares that reading against `expectedHeadSha`. A mismatch means the local ref already
   * drifted off the sha the caller believes it is landing — pushing it would just move the
   * WRONG commit (or move nothing), so this raises instead of pushing.
   */
  expectedHeadSha?: string;
  /** Injected by tests to observe the pre-push reads without a real repo. Defaults to
   *  {@link defaultGitCapture}. Consulted when `expectedHeadSha` is supplied, and by
   *  {@link leasedForcePushSteps} to derive the lease when `force` is set. */
  capture?: GitCapture;
  destination?: string; // W1-T9161: HEAD lands on refs/heads/<destination> as a plain fast-forward, never forced
}

export function isNonFastForwardRejection(err: unknown): boolean { // W1-T9161: another writer moved the branch first
  return err instanceof PushFailedError && /\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)/.test(err.stderrText);
}

export function gitPushRunBranch(worktreePath: string, opts: PushRunBranchOpts = {}): void {
  runStepsSync(
    pushRunBranchSteps(worktreePath, opts, {
      capture: opts.capture ?? worktreeGitCapture(worktreePath),
      exec: opts.exec ?? worktreePushExec(worktreePath),
    }),
  );
}

/** W1-T5284 — {@link gitPushRunBranch}'s options with an awaited `capture`/`exec`. */
export interface PushRunBranchAsyncOpts extends Omit<PushRunBranchOpts, "capture" | "exec"> {
  exec?: PushExecAsync;
  capture?: GitCaptureAsync;
  prGates?: boolean;
}

/**
 * W1-T5284 — {@link gitPushRunBranch} for the daemon's lanes, with every git child awaited. It is
 * the SAME steps under an async driver ({@link pushRunBranchSteps}), so the guard, the head
 * post-condition, the lease, the discard and foreign-head refusals and their messages cannot drift
 * from the sync form that CLI callers keep.
 */
export async function gitPushRunBranchAsync(worktreePath: string, opts: PushRunBranchAsyncOpts = {}): Promise<void> {
  await runStepsAsync(
    pushRunBranchSteps(worktreePath, opts, {
      capture: opts.capture ?? worktreeGitCaptureAsync(worktreePath),
      exec: opts.exec ?? worktreePushExecAsync(worktreePath, { prGates: opts.prGates }),
    }),
  );
}

/** The two git effects a push makes; each driver supplies its own (sync, or awaited). */
interface PushIo {
  capture: GitCaptureAsync;
  exec: PushExecAsync;
}

function* pushRunBranchSteps(
  worktreePath: string,
  opts: Pick<PushRunBranchOpts, "expectedHeadSha" | "stdio" | "setUpstream" | "force" | "destination">,
  io: PushIo,
): Steps<void> {
  // THE GUARD, at the leaf. Every one of the nine former call sites is covered by this
  // single line, and it fires wherever the helper is called from — including before a
  // worker spawn, which none of the old per-site guards could do.
  assertLiveWriteAllowed("git-push", "pushing the run branch to origin");
  if (opts.expectedHeadSha !== undefined) {
    // THE POST-CONDITION READ (W1-T2610) — see `PushRunBranchOpts.expectedHeadSha`'s own doc
    // for why this is a pre-push local read rather than trusting the push's own exit code or
    // output. `capture`, never `stdio`: the two fix-rung call sites this guards run with
    // `stdio: "ignore"`, so this must hold with the push's own output thrown away.
    const observedHeadSha = (yield* step(() => io.capture("git", ["-C", worktreePath, "rev-parse", "HEAD"]))).trim();
    if (observedHeadSha !== opts.expectedHeadSha) {
      throw new LanePushForeignHeadError(
        `refusing to push the run branch at ${worktreePath}: it was asked to land ` +
          `${opts.expectedHeadSha} but the worktree's HEAD now reads ${observedHeadSha} — the local ` +
          `ref moved between the commit and this push, so pushing now would either transfer zero refs ` +
          `(a legal, silent fast-forward no-op if HEAD was rewound back to the remote tip) or push the ` +
          `wrong commit entirely; nothing was pushed`,
        worktreePath,
        opts.expectedHeadSha,
      );
    }
  }
  const stdio = opts.stdio ?? "inherit";
  if (opts.force && opts.destination !== undefined) {
    throw new TypeError(`gitPushRunBranch: a destination push (${opts.destination}) is a plain fast-forward and is never forced (W1-T9161)`);
  }
  yield* refuseHeadHeldByReview(worktreePath, opts.destination, io);
  if (opts.force) {
    yield* leasedForcePushSteps(worktreePath, { ...io, stdio, setUpstream: opts.setUpstream === true });
    return;
  }
  const args = ["-C", worktreePath, "push"];
  if (opts.setUpstream) args.push("-u");
  args.push("origin", opts.destination === undefined ? "HEAD" : `HEAD:refs/heads/${opts.destination}`);
  yield* step(() => io.exec("git", args, { stdio }));
}

/** One trimmed `git -C <worktree>` read through the push's injected capture port, shared by every step below. */
function* readInWorktree(worktreePath: string, io: PushIo, args: string[]): Steps<string> {
  return (yield* step(() => io.capture("git", ["-C", worktreePath, ...args]))).trim();
}

/**
 * W1-T15389 — THE PUSH LEAF WAITS WHILE A LIVE REVIEW HOLDS THE TIP IT WOULD REPLACE. The live holds are listed first, a
 * local directory read; only when one is live is the destination's remote tip read and compared (no-hold-no-wait: a
 * head no live review holds is pushed exactly as today, with no extra remote read). A hold on another head never
 * blocks: a review of an older head is already void (contract T4). A detached push names no branch, so nothing to match.
 */
function* refuseHeadHeldByReview(worktreePath: string, destination: string | undefined, io: PushIo): Steps<void> {
  const listed = liveHeadHolds();
  if ("holds" in listed && listed.holds.length === 0) return;
  const read = (args: string[]) => readInWorktree(worktreePath, io, args);
  let branch = destination;
  if (branch === undefined) {
    try {
      branch = yield* read(["rev-parse", "--abbrev-ref", "HEAD"]);
    } catch {
      // Deliberate: no readable branch means a detached push, which names no branch head a review could hold.
      return;
    }
  }
  if (branch === "" || branch === "HEAD") return;
  const ref = `refs/heads/${branch}`;
  const via = "git-push";
  let tip: string;
  if ("unreadable" in listed) tip = "";
  else {
    try {
      tip = (yield* read(["ls-remote", "origin", ref])).split(/\s+/)[0] ?? "";
    } catch (error) {
      // An unreadable remote tip is not "replaces nothing": with a live hold present, the push waits a pass.
      const hold = decideHeadWrite({ ledgerPath: listed.ledgerPath, unreadable: `remote tip of ${ref} unreadable: ${String((error as Error)?.message ?? error).split("\n")[0]}` },
        { headSha: "" }, { via, fields: { ref } });
      if (hold) throw new HeadHeldByReviewError(hold, ref);
      return;
    }
    if (tip === "") return; // a new branch replaces no head
  }
  const hold = decideHeadWrite(listed, { headSha: tip }, { via, fields: { ref } });
  if (hold) throw new HeadHeldByReviewError(hold, ref);
}

/**
 * THE FORCE PATH, LEASED (W1-T3221). The `force: true` sites amend the tip to append the
 * `Remudero-Task:` trailer (W1-T1012) after that commit is already on origin, so the push must
 * rewrite history. What it must NOT do is rewrite history it never saw: a bare `--force` cannot
 * tell "my own amended commit" from "my own commit plus someone else's on top".
 *
 * THE LEASE IS DERIVED, NOT PASSED, so no call site changes. `refs/remotes/origin/<branch>` is
 * updated by this lane's OWN push moments earlier and by nothing else in between, so a foreign
 * commit landing after that leaves the tracking ref behind the real remote — the disagreement.
 *
 * NO LEASE ⇒ NO PUSH. A detached HEAD or a missing tracking ref cannot state the precondition,
 * and a push that cannot state it is the bare `--force` this removes. Refusing costs a bounded,
 * known thing — the trailer — and `findMergedByHeadBranch` credits a merged `run-<id>-<digits>`
 * head without one (MEASURED on #1657). Pushing costs someone else's commit, with an exit 0.
 *
 * A REFUSAL IS REPORTED AND RETURNS, never throws: the work is already on origin, and aborting
 * before the PR is opened would trade an invisible loss for a louder one.
 *
 * THE ELISION CHECK IS NOT OPTIONAL — `task-id-reservation.ts`'s header records the trap and
 * {@link gitPushEmptyCommit} already answers it: a lease git ELIDES still exits 0, so the remote
 * ref is re-read afterwards and must equal what was pushed.
 */
function* leasedForcePushSteps(
  worktreePath: string,
  io: PushIo & { stdio: "inherit" | "ignore"; setUpstream: boolean },
): Steps<void> {
  const read = function* (args: string[]): Steps<string | undefined> {
    try {
      const out = yield* readInWorktree(worktreePath, io, args);
      return out.length > 0 ? out : undefined;
    } catch {
      // An absent ref, not a fault -- every caller below names its own reason for `undefined`.
      return undefined;
    }
  };
  const branch = yield* read(["rev-parse", "--abbrev-ref", "HEAD"]);
  // "HEAD" is what a DETACHED worktree reports, which names no ref to lease against.
  if (branch === undefined || branch === "HEAD") {
    reportLeaselessRefusal(`the worktree at ${worktreePath} is not on a named branch`);
    return;
  }
  const ref = `refs/heads/${branch}`;
  const lastPublished = yield* read(["rev-parse", `refs/remotes/origin/${branch}`]);
  if (lastPublished === undefined) {
    reportLeaselessRefusal(`no refs/remotes/origin/${branch} to lease against — this lane has published nothing there`);
    return;
  }
  const newSha = yield* read(["rev-parse", "HEAD"]);
  if (newSha === undefined) {
    reportLeaselessRefusal(`the worktree at ${worktreePath} has no readable HEAD`);
    return;
  }
  // THE DISCARD CHECK, AND IT IS THE ONE THE LEASE CANNOT MAKE. A lease answers "did the ref move
  // since I last looked" — it compares the local tracking ref against the remote. That is a
  // different question from "would this push destroy work", and the gap is not theoretical:
  // MEASURED 2026-09-09 against a real local remote, once the lane FETCHES (a rebuild, a
  // re-dispatch, any refresh at all) its tracking ref already contains the foreign commit, the
  // lease is satisfied, and the force-push discards that commit anyway. The probe ended with the
  // lane's amend as the remote head and the operator's commit unreachable.
  //
  // "REACHABLE FROM THE REMOTE BUT NOT FROM MY HEAD" IS THE WRONG SET, and getting that wrong is
  // how a guard fires on the healthy path: an amend REPLACES the tip, so the pre-amend commit is a
  // sibling of the new one and lands in that set every single time. MEASURED while writing this —
  // the first version refused every ordinary trailer amend, which is the bound-fires-on-healthy
  // defect this repo keeps re-earning.
  //
  // What separates the two is PARENTAGE. `appendTaskTrailerToCommit` amends, so the replacement
  // carries exactly the parents the pushed commit carries; a commit someone else added sits ON TOP
  // of the old tip and therefore has different parents. So walk the commits the remote holds and
  // this head does not, and count only those whose parents differ from this head's. The tip being
  // replaced is excused by construction, and nothing else is.
  //
  // UNREADABLE IS NOT ZERO. If the remote ref cannot be read, or the walk cannot be computed, that
  // is not evidence there is nothing to lose — it is the absence of evidence, and it refuses.
  const remoteHead = (yield* read(["ls-remote", "origin", ref]))?.split(/\s+/)[0];
  if (remoteHead !== undefined && remoteHead !== newSha) {
    // `fetch` first, or the remote sha may not be an object this worktree holds and the walk
    // cannot start. Best-effort: a failed fetch leaves the walk unreadable, which refuses.
    yield* read(["fetch", "--no-tags", "--quiet", "origin", ref]);
    const mine = yield* read(["rev-list", "--parents", "-1", newSha]);
    const theirs = yield* read(["rev-list", "--parents", remoteHead, `^${newSha}`]);
    if (mine === undefined || theirs === undefined) {
      reportLeaselessRefusal(
        `could not determine whether pushing ${newSha} over ${remoteHead} on ${branch} would discard ` +
          "commits — an unreadable walk is not a count of zero",
      );
      return;
    }
    const myParents = mine.trim().split(/\s+/).slice(1).join(" ");
    const foreign = theirs
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => l.split(/\s+/).slice(1).join(" ") !== myParents);
    if (foreign.length > 0) {
      reportDiscard(branch, remoteHead, newSha, foreign.length);
      return;
    }
  }
  // `setUpstream` still composes rather than being silently dropped — a flag that quietly stops
  // applying when another is set is a worse contract than one that costs a line here.
  const args = ["-C", worktreePath, "push"];
  if (io.setUpstream) args.push("-u");
  args.push(`--force-with-lease=${ref}:${lastPublished}`, "origin", `HEAD:${ref}`);
  try {
    yield* step(() => io.exec("git", args, { stdio: io.stdio }));
  } catch {
    // Rejected lease, non-fast-forward, or the ref moved — one meaning here: someone else holds
    // it. Name BOTH shas, or the reader cannot tell what was preserved from what was not.
    reportForeignHead(branch, lastPublished, newSha, (yield* read(["ls-remote", "origin", ref]))?.split(/\s+/)[0]);
    return;
  }
  const observed = (yield* read(["ls-remote", "origin", ref]))?.split(/\s+/)[0];
  if (observed !== newSha) {
    reportForeignHead(branch, lastPublished, newSha, observed);
  }
}

/** Both refusals go to stderr, never a throw — see {@link leasedForcePushSteps}. Exported so the
 *  suite can assert the wording carries the shas rather than a bare "refused". */
export function leaselessRefusalMessage(reason: string): string {
  return (
    `git-push: refusing to force-push the run branch without a lease — ${reason}. ` +
    `The commit is already on origin; only the Remudero-Task: trailer amend is skipped, and a ` +
    `merged run-<id>-<epochMs> head is credited without one (W1-T3221).`
  );
}

/** The refusal for a push that WOULD have destroyed work, as distinct from one whose ref moved.
 *  Exported so the suite can assert it names the count and both shas. */
export function discardRefusalMessage(
  branch: string,
  remoteHead: string,
  newSha: string,
  count: number,
): string {
  return (
    `git-push: refusing to force-push ${branch} — origin is at ${remoteHead}, and pushing ${newSha} ` +
    `over it would discard ${count} commit(s) reachable from the remote and not from this head. ` +
    "The lease held (this lane had already fetched them), so only this check could see it; nothing " +
    "was pushed and nothing was discarded (W1-T3221)."
  );
}

export function foreignHeadRefusalMessage(
  branch: string,
  lastPublished: string,
  newSha: string,
  observed: string | undefined,
): string {
  return (
    `git-push: refusing to force-push ${branch} — this lane last published ${lastPublished} and ` +
    `would have replaced the remote with ${newSha}, but origin now reads ` +
    `${observed ?? "an unreadable ref"}. Someone else's commit is on that branch; nothing was ` +
    `pushed and nothing was discarded (W1-T3221).`
  );
}

function reportLeaselessRefusal(reason: string): void {
  console.error(leaselessRefusalMessage(reason));
}

function reportDiscard(branch: string, remoteHead: string, newSha: string, count: number): void {
  console.error(discardRefusalMessage(branch, remoteHead, newSha, count));
}

function reportForeignHead(
  branch: string,
  lastPublished: string,
  newSha: string,
  observed: string | undefined,
): void {
  console.error(foreignHeadRefusalMessage(branch, lastPublished, newSha, observed));
}

/** W1-T6106 — the run-branch push's default git: the steps' `["-C", <worktree>, …]` argv, minus that
 *  prefix, through {@link hostWorktreeGit}, which pins the repository and runs no worktree hook. */
function leafArgs(worktreePath: string, args: string[]): string[] {
  if (args[0] !== "-C" || args[1] !== worktreePath) {
    throw new Error(`git-push: a worktree push step must address ${worktreePath} with -C; got ${args.slice(0, 2).join(" ")}`);
  }
  return args.slice(2);
}

export function worktreeGitCapture(worktreePath: string): GitCapture {
  return (_file, args) => hostWorktreeGit(worktreePath, leafArgs(worktreePath, args));
}

export function worktreeGitCaptureAsync(worktreePath: string): GitCaptureAsync {
  return (_file, args) => hostWorktreeGitAsync(worktreePath, leafArgs(worktreePath, args));
}

const ZERO_SHA = "0000000000000000000000000000000000000000";

/** The gate a push runs: the harness's hook, its argv, the stdin line git would have given it, its env. */
interface PrePushGate {
  hook: string;
  args: string[];
  input: string;
  env: NodeJS.ProcessEnv;
  inventoryRefusal?: string;
}

const COMMAND_REGISTRY_PATH = "src/run-task.ts";
const COMMAND_INVENTORY_PATH = "test/help-renders-a-summary-not-a-paragraph.test.ts";

function missingReviewedCommands(registry: string, inventory: string): string[] {
  const { parseSync } = createRequire(import.meta.url)("@swc/core") as typeof import("@swc/core");
  const initializer = (source: string, name: string) => parseSync(source, { syntax: "typescript" }).body
    .flatMap(statement => statement.type === "VariableDeclaration" ? statement.declarations : [])
    .find(declaration => declaration.id.type === "Identifier" && declaration.id.value === name)?.init;
  const commands = initializer(registry, "COMMANDS");
  const baseline = initializer(inventory, "BASELINE_COMMAND_NAMES");
  const entries = commands?.type === "TsConstAssertion" ? commands.expression : commands;
  if (entries?.type !== "ArrayExpression" || baseline?.type !== "CallExpression" ||
      baseline.callee.type !== "MemberExpression" || baseline.callee.property.type !== "Identifier" ||
      baseline.callee.property.value !== "sort" || baseline.arguments.length !== 0 ||
      baseline.callee.object.type !== "ArrayExpression") return [];
  const literal = (node: import("@swc/core").Expression | undefined) => {
    if (node?.type === "StringLiteral") return node.value;
    if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.cooked;
    return undefined;
  };
  const reviewed = baseline.callee.object.elements.map(entry => entry?.spread ? undefined : literal(entry?.expression));
  if (reviewed.includes(undefined)) return [];
  const names: string[] = [];
  for (const entry of entries.elements) {
    if (entry?.spread || entry?.expression.type !== "ObjectExpression") return [];
    let name: string | undefined;
    for (const prop of entry.expression.properties) {
      if (prop.type !== "KeyValueProperty" || (prop.key.type !== "Identifier" && prop.key.type !== "StringLiteral")) return [];
      if (prop.key.value === "name") name = literal(prop.value);
    }
    if (!name || !/^[a-z0-9-]+$/.test(name)) return [];
    names.push(name);
  }
  return [...new Set(names.filter(name => !reviewed.includes(name)))].sort();
}

// The hosted shard checks the reviewed CLI inventory at runtime. Read the exact push candidate as
// data so a forgotten entry goes back to its builder before CI, without executing candidate code.
function* commandInventoryRefusalSteps(
  sha: string, read: (args: string[]) => string | Promise<string>,
): Steps<string | undefined> {
  if (process.env.RMD_PREPUSH_GATES === "0" || sha === ZERO_SHA) return undefined;
  try {
    const changed = yield* step(() => read(["--no-replace-objects", "diff", "--name-only", `origin/main...${sha}`, "--",
      COMMAND_REGISTRY_PATH, COMMAND_INVENTORY_PATH]));
    if (!changed.trim()) return undefined;
    const registry = yield* step(() => read(["--no-replace-objects", "show", `${sha}:${COMMAND_REGISTRY_PATH}`]));
    const inventory = yield* step(() => read(["--no-replace-objects", "show", `${sha}:${COMMAND_INVENTORY_PATH}`]));
    const missing = missingReviewedCommands(registry, inventory);
    if (missing.length > 0) return `pre-push: add ${missing.join(", ")} to BASELINE_COMMAND_NAMES in ${COMMAND_INVENTORY_PATH}`;
  } catch (error) {
    // An unreadable ref, input or parser leaves the existing gate and hosted test in charge.
    const detail = String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 160);
    process.stderr.write(`pre-push: command inventory check could not read the candidate (${detail})\n`);
  }
  return undefined;
}

/**
 * THE PRE-PUSH GATE, FROM THE HARNESS'S COPY. git runs no hook on a host push now, so the push leaf runs
 * the gate itself, first: the HARNESS's `hooks/pre-push` ({@link harnessHooksDir}), never the worktree's
 * tracked copy, fed the stdin line git would have given it. Only for a worktree whose pinned
 * (daemon-owned) config enables hooks, so a worktree that ran no hook before still runs none.
 */
function* prePushGateSteps(
  worktreePath: string,
  pushArgs: string[],
  read: (args: string[]) => string | Promise<string>,
  readConfig: (pin: PinnedWorktreeGit, key: string) => string | undefined | Promise<string | undefined>,
): Steps<PrePushGate | undefined> {
  const pin = pinWorktreeGit(worktreePath);
  const configured = yield* step(() => readConfig(pin, "core.hooksPath"));
  if (configured === undefined || configured === "" || configured === "/dev/null") return undefined;
  const hook = join(harnessHooksDir(), "pre-push");
  if (!existsSync(hook)) return undefined;
  const tryRead = function* (args: string[]): Steps<string | undefined> {
    try {
      const out = String(yield* step(() => read(args))).trim();
      return out.length > 0 ? out : undefined;
    } catch {
      // An absent ref or an unreachable remote; each read below names the placeholder git itself uses.
      return undefined;
    }
  };
  const positional = pushArgs.slice(1).filter((a) => !a.startsWith("-"));
  const remote = positional[0] ?? "origin";
  const refspec = positional[1] ?? "HEAD";
  const [src, dst] = refspec.includes(":") ? (refspec.split(":", 2) as [string, string]) : [refspec, undefined];
  const headRef = yield* tryRead(["symbolic-ref", "-q", "HEAD"]);
  const localRef = src === "HEAD" ? (headRef ?? "HEAD") : src.startsWith("refs/") || /^[0-9a-f]{40,64}$/.test(src) ? src : `refs/heads/${src}`;
  const localSha = (yield* tryRead(["rev-parse", src])) ?? ZERO_SHA;
  const remoteRef = dst ?? localRef;
  // Unreadable reads as a new ref: the hook's only reader (identity-transition) abstains on it, and the
  // push that follows reports the transport failure itself.
  const remoteSha = (yield* tryRead(["ls-remote", remote, remoteRef]))?.split(/\s+/)[0] ?? ZERO_SHA;
  if (remoteSha === localSha) return undefined; // up to date: git sends nothing and runs no pre-push
  const url = (yield* tryRead(["remote", "get-url", remote])) ?? remote;
  const inventoryRefusal = yield* commandInventoryRefusalSteps(localSha, read);
  return { hook, args: [remote, url], input: `${localRef} ${localSha} ${remoteRef} ${remoteSha}\n`, env: gateEnvWithStateRoot(), inventoryRefusal };
}

const GATE_ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "RMD_PREPUSH_GATES"] as const;

/** W1-T6120 — the gate's env is an ALLOWLIST: GH_TOKEN, GH_APP_* and provider keys stay with the push. Its git calls
 *  carry {@link HOST_GIT_CONFIG}, and {@link withGateHome} gives it a throwaway HOME. */
export function prePushGateEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of GATE_ENV_ALLOWLIST) if (typeof base[key] === "string") env[key] = base[key];
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_COUNT = String(HOST_GIT_CONFIG.length);
  HOST_GIT_CONFIG.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/** The gate's env plus the state root its ledger rows belong in: a path, never a credential. */
function gateEnvWithStateRoot(): NodeJS.ProcessEnv {
  const root = gateStateRoot();
  return { ...prePushGateEnv(), ...(root === undefined ? {} : { [GATE_STATE_ROOT_ENV]: root }) };
}

export function prePushEphemeralBind(from: string | undefined, to: string | undefined, home: string): boolean {
  return (from === home && to === home) || (from === join(home, ".rmd-private-tmp") && to === "/tmp");
}

/** W1-T6138: branch-owned checks get the proof sandbox with every persistent bind read-only. */
export function createPrePushSandboxRunner(cwd: string, {
  probe = probeProofSandbox,
  run = (file, args, options) => spawnSync(file, args, options),
}: {
  probe?: typeof probeProofSandbox;
  run?: (file: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;
} = {}) {
  const status = probe();
  return (file: string, args: string[], options: { timeout?: number; maxBuffer?: number } = {}): SpawnSyncReturns<string> => {
    if (status.mode !== "bwrap") throw new ProofSandboxUnavailableError(status.reason);
    const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}prepush-sandbox-home-`));
    try {
      const env = { ...prePushGateEnv(proofChildEnv(home, prePushGateEnv())), HOME: home, TMPDIR: "/tmp" };
      const sandbox = proofSandboxArgv({ cwd, home, env: { HOME: home, GH_APP_PRIVATE_KEY_PATH: process.env.GH_APP_PRIVATE_KEY_PATH } });
      const realHome = realpathSync(home);
      for (let i = 0; i < sandbox.length; i++) {
        if (sandbox[i] === "--bind" && !prePushEphemeralBind(sandbox[i + 1], sandbox[i + 2], realHome)) sandbox[i] = "--ro-bind";
      }
      const spawnOptions: SpawnSyncOptionsWithStringEncoding = {
        cwd, env, encoding: "utf8", timeout: options.timeout ?? 60_000, maxBuffer: options.maxBuffer ?? GATE_MAX_BUFFER,
      };
      const started = run(status.binary, [...sandbox, process.execPath, "-e", ""], { ...spawnOptions, timeout: 10_000 });
      if (started.error || started.status !== 0) {
        throw new ProofSandboxUnavailableError(started.error?.message || started.stderr.trim() || `sandbox probe exited ${started.status}, signal ${started.signal}`);
      }
      return run(status.binary, [...sandbox, file, ...args], spawnOptions);
    } finally {
      dropGateHome(home);
    }
  };
}

/** Runs `run` with a fresh empty `gate.env.HOME` (and, in the daemon, a push-gate memory reservation) until it settles. */
function withGateHome<T>(gate: PrePushGate, run: (env: NodeJS.ProcessEnv) => T): T {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}prepush-home-`));
  const reservation = daemonOwnedProcess() ? openLearnedReservation({ workerClass: "push-gate" }) : undefined;
  recordValidationShadow("push-gate", reservation);
  const cleanup = () => {
    reservation?.releaseOccupancy();
    dropGateHome(home);
  };
  let settlesLater = false;
  try {
    const result = run({ ...gate.env, HOME: home });
    settlesLater = result instanceof Promise;
    return settlesLater ? ((result as Promise<unknown>).finally(cleanup) as T) : result;
  } finally {
    if (!settlesLater) cleanup();
  }
}

export function gateHookRefused(res: { error?: Error; status: number | null }): boolean {
  if (res.error !== undefined && (res.error as NodeJS.ErrnoException).code !== "EPIPE") return true;
  return res.status !== 0;
}

function gateFailureDetail(err: unknown): string {
  const failed = err as { status?: unknown; signal?: unknown; code?: unknown; error?: { code?: unknown } } | null;
  const spawned = failed?.error?.code ?? (typeof failed?.code === "string" ? failed.code : undefined);
  if (spawned !== undefined && spawned !== "EPIPE") return `spawn ${String(spawned)}`;
  return typeof failed?.signal === "string" ? `signal ${failed.signal}` : `exit ${String(failed?.status ?? failed?.code)}`;
}

/** A refused gate, in the shape a refused `git push` had: `runErrorCause` and `censusPushRefusal` read it. */
function gateRefusal(worktreePath: string, pushArgs: string[], err: unknown): PushFailedError {
  const text = String((err as { stderr?: unknown } | null)?.stderr ?? "");
  return new PushFailedError(
    `Command failed: git -C ${worktreePath} ${pushArgs.join(" ")}\n` +
      `the harness's pre-push gate (${harnessHooksDir()}/pre-push) refused this push (${gateFailureDetail(err)}); nothing was pushed\n${text}`.trimEnd(),
    text,
    err,
  );
}

function writeThrough(err: unknown): void {
  const failed = err as { stdout?: unknown; stderr?: unknown } | null;
  if (failed?.stdout) process.stdout.write(String(failed.stdout));
  if (failed?.stderr) process.stderr.write(String(failed.stderr));
}

function pushFailure(err: unknown): PushFailedError {
  const text = String((err as { stderr?: unknown } | null)?.stderr ?? "");
  return new PushFailedError(`${String((err as Error)?.message ?? err)}\n${text}`.trimEnd(), text, err);
}

/** W1-T18479: the push was refused by hooks/host/pre-push, so nothing was published and the commits are on this host only. */
export function pushRefusedForSecret(err: unknown): boolean {
  return /^pre-push: secret-scan REFUSED this push/m.test(String((err as Error | null)?.message ?? err));
}

export const PUSH_AUTH_REFUSED_STEP = "push.auth_refused";
export const CREDENTIAL_CONSUMER_ENV = "RMD_CREDENTIAL_CONSUMER";
export const CREDENTIAL_RECEIPT_ENV = "RMD_CREDENTIAL_RECEIPT";

export class PushAuthRefusedError extends PushFailedError {
  readonly authRefused = true;
  constructor(failure: PushFailedError) {
    super(failure.message, failure.stderrText, failure.cause);
    this.name = "PushAuthRefusedError";
  }
}

export interface PushCredentialUse { credential_path: "socket" | "ambient"; scope: string; expires_at: string | null; age_ms: number | null }

export function readCredentialReceipt(path: string, nowMs: number): PushCredentialUse {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const fields = new Map(text.split("\n").filter((line) => line.startsWith("rmd_")).map((line) => {
    const eq = line.indexOf("=");
    return [line.slice(4, eq), line.slice(eq + 1)] as const;
  }));
  if (!fields.has("scoped_repo")) return { credential_path: "ambient", scope: "installation", expires_at: null, age_ms: null };
  const minted = Date.parse(fields.get("minted_at") ?? "");
  return { credential_path: "socket", scope: fields.get("scoped_repo")!, expires_at: fields.get("expires_at") ?? null,
    age_ms: Number.isFinite(minted) ? Math.max(0, nowMs - minted) : null };
}

export async function pushWithAuthRetry(push: (env: NodeJS.ProcessEnv) => Promise<void>, consumer: string,
  verdicts?: Pick<PushGateVerdicts, "log" | "clock">, refreshAmbient: () => Promise<unknown> = () => refreshInstallationToken()): Promise<void> {
  const clock = verdicts?.clock ?? systemClock;
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}push-credential-`));
  const receipt = join(dir, "receipt");
  const attempt = async (): Promise<{ failure?: PushFailedError; use: PushCredentialUse }> => {
    rmSync(receipt, { force: true });
    try {
      await push({ [CREDENTIAL_CONSUMER_ENV]: consumer, [CREDENTIAL_RECEIPT_ENV]: receipt });
      return { use: readCredentialReceipt(receipt, clock.now()) };
    } catch (error) {
      return { failure: error instanceof PushFailedError ? error : pushFailure(error), use: readCredentialReceipt(receipt, clock.now()) };
    }
  };
  try {
    const first = await attempt();
    if (!first.failure) return;
    if (!PUSH_AUTH_REFUSAL_RE.test(first.failure.message)) throw first.failure;
    verdicts?.log(PUSH_AUTH_REFUSED_STEP, { attempt: 1, ...first.use, consumer: consumer, outcome: "retrying" });
    if (first.use.credential_path === "ambient") await refreshAmbient();
    const second = await attempt();
    verdicts?.log(PUSH_AUTH_REFUSED_STEP, { attempt: 2, ...second.use, consumer: consumer, outcome: second.failure ? "refused" : "pushed" });
    if (!second.failure) return;
    throw PUSH_AUTH_REFUSAL_RE.test(second.failure.message) ? new PushAuthRefusedError(second.failure) : second.failure;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GATE_MAX_BUFFER = 64 * 1024 * 1024;

export const PUSH_GATE_RAN_STEP = "push_gate.ran";
export const PUSH_GATE_REUSED_STEP = "push_gate.reused";
export const PUSH_GATE_AUDITED_STEP = "push_gate.audited";
export const PUSH_GATE_UNRECORDED_STEP = "push_gate.unrecorded";

export type PushGateLog = (step: string, extra: Record<string, unknown>) => void;

export interface PushGateVerdicts {
  dir: string;
  log: PushGateLog;
  recipe: () => string | undefined;
  audit?: () => boolean;
  clock?: Clock;
}

/** W1-T18531: a build in a run child of its own has dropped the daemon marker (markRunChildProcessActor) and is the fleet's too. */
export function defaultPushGateVerdicts(
  { daemon = daemonOwnedProcess() || deriveLedgerActor() === "run_child", config: readConfig = loadConfig }: { daemon?: boolean; config?: () => Pick<Config, "root"> } = {},
): PushGateVerdicts | undefined {
  if (!daemon) return undefined;
  try {
    const config = readConfig();
    const ledger = ledgerPathFor(config as Config);
    return {
      dir: gateVerdictsDir(join(config.root, "state")),
      log: (step, extra) => {
        try {
          appendLedger(ledger, { run_id: `PUSH-GATE-${process.pid}`, task_id: "HARNESS", step, lane: "harness", ...extra });
        } catch (error) {
          process.stderr.write(`push gate: could not ledger ${step}: ${String((error as Error)?.message ?? error).slice(0, 120)}\n`);
        }
      },
      recipe: () => harnessRecipe(dirname(harnessHooksDir())),
    };
  } catch (error) {
    process.stderr.write(`push gate: no verdict store (${String((error as Error)?.message ?? error).slice(0, 120)}); the gate runs\n`);
    return undefined;
  }
}

type PushGateKeyRead = { key: PushGateKey } | { unkeyed: string };

function* pushGateKeySteps(gate: PrePushGate, read: (args: string[]) => string | Promise<string>, recipe: string | undefined): Steps<PushGateKeyRead> {
  if (recipe === undefined) return { unkeyed: "the harness recipe is unreadable" };
  const [localRef = "", localSha = "", remoteRef = "", remoteSha = ""] = gate.input.trim().split(" ");
  try {
    if (String(yield* step(() => read(["status", "--porcelain", "--untracked-files=all"]))).trim() !== "") return { unkeyed: "the worktree is dirty" };
    const [tree = "", head = ""] = String(yield* step(() => read(["rev-parse", "HEAD^{tree}", "HEAD"]))).trim().split("\n");
    // W1-T18858: every check compares with the merge base, never with main's tip, so main moving on alone voids no pass.
    const base = String(yield* step(() => read(["merge-base", "origin/main", "HEAD"]))).trim();
    return { key: { tree, head, base, localRef, localSha, remoteRef, remoteSha, recipe } };
  } catch (error) {
    return { unkeyed: `the key is unreadable: ${String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 120)}` };
  }
}

function* liveTreesSteps(read: (args: string[]) => string | Promise<string>): Steps<Set<string> | undefined> {
  try {
    const heads = String(yield* step(() => read(["worktree", "list", "--porcelain"]))).split("\n")
      .filter((l) => l.startsWith("HEAD ")).map((l) => `${l.slice(5).trim()}^{tree}`);
    if (heads.length === 0) return undefined;
    return new Set(String(yield* step(() => read(["rev-parse", ...heads]))).trim().split("\n"));
  } catch {
    return undefined; // an unreadable list drops nothing this time
  }
}

type HookOutcome = { refused: false; out: { stdout?: unknown; stderr?: unknown } } | { refused: true; err: unknown };

const keyFields = (key: PushGateKey) => ({ tree: key.tree, head: key.head, base: key.base, recipe: key.recipe, remote_sha: key.remoteSha });

function* pushGateSteps(
  worktreePath: string, gate: PrePushGate, read: (args: string[]) => string | Promise<string>,
  runHook: () => HookOutcome | Promise<HookOutcome>, verdicts: PushGateVerdicts | undefined, observedBy: string,
): Steps<HookOutcome | undefined> {
  if (gate.inventoryRefusal) return { refused: true, err: { status: 1, stderr: gate.inventoryRefusal } };
  if (verdicts === undefined) return yield* step(runHook);
  const clock = verdicts.clock ?? systemClock;
  const keyed = yield* pushGateKeySteps(gate, read, verdicts.recipe());
  const key = "key" in keyed ? keyed.key : undefined;
  const fields = { worktree: basename(worktreePath), ...(key ? keyFields(key) : { unkeyed: (keyed as { unkeyed: string }).unkeyed }) };
  const record = key ? reusablePushGatePass(verdicts.dir, key, worktreePath) : undefined;
  const audited = record !== undefined && (verdicts.audit ?? (() => auditThisReuse()))();
  if (record !== undefined && !audited) {
    verdicts.log(PUSH_GATE_REUSED_STEP, { ...fields, saved_ms: record.duration_ms, record_ts: record.ts, observed_by: record.observed_by, record_digest: pushGateKeyDigest(key!) });
    return undefined;
  }
  const started = clock.now();
  const outcome = yield* step(runHook);
  const durationMs = clock.now() - started;
  verdicts.log(PUSH_GATE_RAN_STEP, { ...fields, result: outcome.refused ? "refused" : "pass", duration_ms: durationMs, observed_by: observedBy });
  if (audited) {
    verdicts.log(PUSH_GATE_AUDITED_STEP, { ...fields, agreement: outcome.refused ? "disagree" : "agree", record_ts: record!.ts, duration_ms: durationMs });
    if (outcome.refused) dropPushGatePass(verdicts.dir, key!);
  }
  if (outcome.refused || key === undefined) return outcome;
  const liveTrees = yield* liveTreesSteps(read);
  try {
    recordPushGatePass(verdicts.dir, key, worktreePath, { durationMs, observedBy, liveTrees, ts: clock.iso() });
  } catch (error) {
    verdicts.log(PUSH_GATE_UNRECORDED_STEP, { ...fields, reason: String((error as Error)?.message ?? error).slice(0, 160) });
  }
  return outcome;
}

/** The default exec for a run-branch push: the harness's gate, then the push through the leaf. */
export function worktreePushExec(worktreePath: string, { verdicts = defaultPushGateVerdicts() }: { verdicts?: PushGateVerdicts } = {}): PushExec {
  return (_file, args, opts) => {
    const pushArgs = leafArgs(worktreePath, args);
    const read = (a: string[]) => hostWorktreeGit(worktreePath, a);
    const gate = runStepsSync(prePushGateSteps(worktreePath, pushArgs, read, pinnedConfigValue));
    if (gate) {
      const outcome = runStepsSync(pushGateSteps(worktreePath, gate, read, (): HookOutcome => {
        const res = withGateHome(gate, (env) => spawnSync(gate.hook, gate.args, {
          cwd: worktreePath, input: gate.input, env, encoding: "utf8", maxBuffer: GATE_MAX_BUFFER,
        }));
        return gateHookRefused(res) ? { refused: true, err: res } : { refused: false, out: res };
      }, verdicts, "worktreePushExec"));
      if (outcome !== undefined && opts.stdio !== "ignore") writeThrough(outcome.refused ? outcome.err : outcome.out); // on a pass too: a skipped check says so on stderr
      if (outcome?.refused) throw gateRefusal(worktreePath, pushArgs, outcome.err);
    }
    try {
      hostWorktreeGit(worktreePath, pushArgs, { stdio: opts.stdio === "ignore" ? "ignore" : "inherit-stdout" });
    } catch (err) {
      if (opts.stdio !== "ignore") writeThrough({ stderr: (err as { stderr?: unknown } | null)?.stderr });
      throw pushFailure(err);
    }
  };
}

function runHookAsync(worktreePath: string, gate: PrePushGate): Promise<HookOutcome> {
  return withGateHome(gate, (env) => new Promise<HookOutcome>((resolveGate) => {
    const child = execFile(gate.hook, gate.args, { cwd: worktreePath, env, encoding: "utf8", maxBuffer: GATE_MAX_BUFFER },
      (err, stdout, stderr) => resolveGate(err ? { refused: true, err: Object.assign(err, { stdout, stderr }) } : { refused: false, out: { stdout, stderr } }));
    child.stdin?.on("error", (err: NodeJS.ErrnoException) => { if (err.code !== "EPIPE") resolveGate({ refused: true, err }); });
    child.stdin?.end(gate.input);
  }));
}

/** {@link worktreePushExec} off the event loop; `prGates: false` (a restart checkpoint, which opens no PR) skips the PR gate. */
export function worktreePushExecAsync(worktreePath: string, options: WorktreePushOptions = {}): PushExecAsync {
  const read = (args: string[]) => hostWorktreeGitAsync(worktreePath, args);
  const push = worktreePushArgsAsync(worktreePath, read, options);
  return async (_file, args, opts) => push(leafArgs(worktreePath, args), opts);
}

interface WorktreePushOptions {
  prGates?: boolean;
  verdicts?: PushGateVerdicts;
  push?: typeof hostWorktreeGitAsync;
  refreshAmbient?: () => Promise<unknown>;
}

function worktreePushArgsAsync(
  worktreePath: string, read: (args: string[]) => Promise<string>,
  { prGates = true, verdicts = defaultPushGateVerdicts(), push, refreshAmbient }: WorktreePushOptions,
) {
  return async (pushArgs: string[], opts: { stdio: "inherit" | "ignore" }) => {
    const gate = prGates
      ? await runStepsAsync(prePushGateSteps(worktreePath, pushArgs, read, pinnedConfigValueAsync))
      : undefined;
    if (gate) {
      const outcome = await runStepsAsync(pushGateSteps(worktreePath, gate, read, () => runHookAsync(worktreePath, gate), verdicts, "worktreePushExecAsync"));
      if (outcome !== undefined && opts.stdio !== "ignore") writeThrough(outcome.refused ? outcome.err : outcome.out);
      if (outcome?.refused) throw gateRefusal(worktreePath, pushArgs, outcome.err);
    }
    await pushWithAuthRetry(async (env) => {
      try {
        await (push ?? hostWorktreeGitAsync)(worktreePath, pushArgs, { stdio: opts.stdio === "ignore" ? "ignore" : "inherit-stdout", env });
      } catch (err) {
        if (opts.stdio !== "ignore") writeThrough(err);
        throw pushFailure(err);
      }
    }, basename(worktreePath), verdicts, refreshAmbient);
  };
}

export async function pushHandShipCommit(worktree: string, branch: string, sha: string, expected: string | null, signal?: AbortSignal): Promise<void> {
  assertLiveWriteAllowed("git-push", `publishing hand build ${branch}`);
  const ref = `refs/heads/${branch}`;
  if (!/^run-[A-Za-z0-9-]+-[0-9]+$/.test(branch) || !/^[a-f0-9]{40}$/.test(sha) ||
      (expected !== null && !/^[a-f0-9]{40}$/.test(expected))) {
    throw new Error("hand-ship requires a run branch and exact commit SHAs");
  }
  const read = (args: string[]) => hostWorktreeGitAsync(worktree, args, { signal });
  // W1-T15389: `expected` is the remote tip this push replaces, so the hold check needs no remote read of its own.
  const hold = expected === null ? undefined : headWriteHeldByReview({ headSha: expected }, { via: "hand-ship", fields: { ref } });
  if (hold) throw new HeadHeldByReviewError(hold, ref);
  if (expected !== null && expected !== sha) {
    await read(["fetch", "--no-tags", "origin", expected]);
    await read(["merge-base", "--is-ancestor", expected, sha]);
  }
  // Git's explicit lease is a compare-and-swap. The ancestry check above forbids history rewrites.
  const args = ["push", "--porcelain", "--no-follow-tags", `--force-with-lease=${ref}:${expected ?? ""}`, "origin", `${sha}:${ref}`];
  await worktreePushArgsAsync(worktree, read, {
    push: async (cwd, argv, opts) => {
      signal?.throwIfAborted();
      const output = await hostWorktreeGitAsync(cwd, argv, { ...opts, stdio: "pipe", signal }).catch((error: { stdout?: string }) => {
        if (/^!\t.*\t\[rejected\] \(stale info\)$/m.test(error.stdout ?? "")) {
          throw new Error(`stale lease: origin/${branch} no longer matches ${expected ?? "an absent branch"}`, { cause: error });
        }
        throw error;
      });
      // Git elides the lease when the destination already equals the source.
      if (expected !== sha && /^=\t/m.test(output)) throw new Error(`stale lease: origin/${branch} moved to ${sha}`);
      return output;
    },
  })(args, { stdio: "inherit" });
}

export type PushGateKeyFields = { tree: string; head: string; base: string; recipe: string };

export type PushGateOutcome =
  | { kind: "pass"; reused: boolean; key?: PushGateKeyFields }
  | { kind: "refused"; detail: string; key?: PushGateKeyFields }
  | { kind: "skipped"; reason: string; key?: PushGateKeyFields };

const refusalDetail = (err: unknown): string =>
  `${gateFailureDetail(err)}: ${String((err as { stderr?: unknown } | null)?.stderr ?? "").trim().split("\n").slice(-20).join("\n")}`.slice(0, 4000);

/** W1-T20718: what the host's own push scan finds in the commits of `sha` that origin does not have: "<kind> in <file>" rows,
 *  never a value. A scan that could not be made whole throws, so that no caller takes it for a clean one. */
export async function scanUnpublishedCommits(worktreePath: string, sha: string): Promise<string[]> {
  const scan = await runHookAsync(worktreePath, { hook: join(HOST_HOOKS_DIR, "pre-push"), args: [], env: prePushGateEnv(),
    input: `refs/heads/scan ${sha} refs/heads/scan ${ZERO_SHA}\n` });
  if (!scan.refused) return [];
  const rows = String((scan.err as { stderr?: unknown }).stderr ?? "").split("\n").filter((row) => /^ {2}\S.* in /.test(row)).map((row) => row.trim());
  if (rows.length === 0) throw new Error(`the scan of the unpublished commits failed: ${refusalDetail(scan.err)}`);
  return rows;
}

/** `onScanned` releases the head for hosted checks after its secret scan and command inventory check. */
export async function runPushGate(
  worktreePath: string, { verdicts = defaultPushGateVerdicts(), onScanned }: { verdicts?: PushGateVerdicts; onScanned?: (key: PushGateKeyFields) => void } = {},
): Promise<PushGateOutcome> {
  if (verdicts === undefined) return { kind: "skipped", reason: "no verdict store outside the daemon" };
  const read = (a: string[]) => hostWorktreeGitAsync(worktreePath, a);
  try {
    const gate = await runStepsAsync(prePushGateSteps(worktreePath, ["push", "origin", "HEAD"], read, pinnedConfigValueAsync));
    if (gate === undefined) return { kind: "skipped", reason: "this push runs no gate (hooks off, or the remote already has the head)" };
    const keyed = await runStepsAsync(pushGateKeySteps(gate, read, verdicts.recipe()));
    if ("unkeyed" in keyed) return { kind: "skipped", reason: keyed.unkeyed };
    const key = { tree: keyed.key.tree, head: keyed.key.head, base: keyed.key.base, recipe: keyed.key.recipe };
    // W1-T18479: the scan git runs on the push itself, asked here so that its refusal goes back to the builder.
    const scan = await runHookAsync(worktreePath, { ...gate, hook: join(HOST_HOOKS_DIR, "pre-push") });
    if (scan.refused) return { kind: "refused", detail: refusalDetail(scan.err), key };
    if (gate.inventoryRefusal) return { kind: "refused", detail: gate.inventoryRefusal, key };
    onScanned?.(key);
    const outcome = await runStepsAsync(pushGateSteps(worktreePath, gate, read, () => runHookAsync(worktreePath, gate), verdicts, "runPushGate"));
    if (outcome === undefined) return { kind: "pass", reused: true, key };
    if (!outcome.refused) return { kind: "pass", reused: false, key };
    return { kind: "refused", detail: refusalDetail(outcome.err), key };
  } catch (error) { // an unpinnable worktree or unreadable config: skipped here, and the push still runs its own gate
    return { kind: "skipped", reason: `the push gate could not be asked: ${String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 160)}` };
  }
}

/** Captures stdout from a git plumbing read/write. Injected by tests so the argv and the
 *  sequencing are observable without a repo or a remote. */
export type GitCapture = (file: string, args: string[]) => string;

export function defaultGitCapture(file: string, args: string[]): string {
  return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** {@link GitCapture} for {@link gitPushRunBranchAsync}: awaited when it returns a promise. */
export type GitCaptureAsync = (file: string, args: string[]) => string | Promise<string>;

/** {@link defaultGitCapture} off the event loop. */
export async function defaultGitCaptureAsync(file: string, args: string[]): Promise<string> {
  return (await execFilePromise(file, args, { encoding: "utf8" })).stdout;
}

/**
 * W1-T5284 — ONE SET OF STEPS, TWO DRIVERS. A leaf the CLI calls synchronously and the daemon must
 * await is written once, as a generator that yields each child-process effect; {@link runStepsSync}
 * calls each effect and {@link runStepsAsync} awaits it, and either resumes the generator with the
 * value or throws the failure into it at the same `yield`, so its own try/catch arms see exactly
 * what the sync form saw. The same shape as feedback-landing.ts's `driveLanding`/`driveLandingAsync`.
 */
export type StepEffect = () => unknown;
export type Steps<R> = Generator<StepEffect, R, unknown>;

/** Yield one effect; resumes with its value (awaited, under {@link runStepsAsync}). */
export function* step<T>(effect: () => T | Promise<T>): Generator<StepEffect, T, unknown> {
  return (yield effect) as T;
}

export function runStepsSync<R>(steps: Steps<R>): R {
  let next = steps.next();
  while (!next.done) {
    let value: unknown;
    try {
      value = next.value();
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

export async function runStepsAsync<R>(steps: Steps<R>): Promise<R> {
  let next = steps.next();
  while (!next.done) {
    let value: unknown;
    try {
      value = await next.value();
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

export interface PushEmptyCommitOpts {
  capture?: GitCapture;
  exec?: PushExec;
}

/**
 * Raised when a lane's push is refused because the branch is not where the lane believed it
 * was (W1-T1288). `expectedHeadSha` is the head the lane carried a lease for — the value it
 * read before minting `newSha` — never the value observed on the remote, because a refused
 * push must never have to know what actually happened out there; that is an operator's read,
 * not this leaf's. See the module header on {@link gitPushEmptyCommit} for the two shapes
 * this covers: a lease git itself rejects, and a lease git elided.
 */
export class LanePushForeignHeadError extends Error {
  override name = "LanePushForeignHeadError";
  constructor(
    message: string,
    public readonly branch: string,
    public readonly expectedHeadSha: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/**
 * Push an EMPTY commit onto `branch`, minting a fresh head sha — the ABSENT-check-suite
 * remedy (W1-T186 follow-up). Returns the new sha.
 *
 * WHY IT LIVES HERE. This is a `git push`, so it belongs at THE leaf for the same reason
 * every other push does: the guard above is the boundary, and
 * `test/live-write-guard.test.ts`'s structural test fails the build on a raw inlined push
 * anywhere else in src/. It is not a new outward path — it is the existing one, called with
 * a different ref.
 *
 * WHY PLUMBING RATHER THAN `commit --allow-empty`. The caller (the sweep's post-fix
 * re-verification rung) runs inside the DAEMON'S OWN CHECKOUT. A `git commit` there would move
 * that checkout's HEAD and dirty the very tree `checkCliFreshness` gates on — the exact class
 * of defect W1-T191 exists to remove. `commit-tree` against the head's OWN tree writes a commit
 * object to the object database and touches no working tree, no index, and no local branch (the
 * same discipline `feedback-landing.ts` already uses).
 *
 * W1-T1288 — THE LEASE, AND WHY A FAST-FORWARD PARENT IS NOT ENOUGH ON ITS OWN. The new
 * commit's parent is `headSha`, so the push IS a fast-forward from the head this call was
 * TOLD about — but `branch` is the PR's OWN branch (`sweepPostFixReverification`'s `redrive`
 * passes `pr.headRefName`), a ref other lanes push too, and `headSha` can go stale between the
 * caller's read and this push. A plain `newSha:refs/heads/branch` push has no way to express
 * that staleness: git's non-fast-forward check only fires when the ref EXISTS and disagrees:
 * the incident this task is filed against (oper#lane-push-clobbered-a-shared-branch-2026-08-23,
 * PR #2668) hit the window where the ref was momentarily ABSENT, so the plain push reported
 * `[new branch]` and silently replaced a concurrent lane's work rather than rejecting. So this
 * pushes with `--force-with-lease=refs/heads/<branch>:<headSha>` — a PRECONDITION, not a
 * permission: it requires the remote ref to be exactly at `headSha` right now, and refuses
 * (never creates, never replaces) the moment that stops being true, including while the ref is
 * absent (an absent ref never equals a non-empty `headSha`).
 *
 * THE MEASURED ELISION TRAP (`task-id-reservation.ts`'s header, reused here rather than
 * re-derived): a lease git can ELIDE still exits 0 without ever checking it, so a caller that
 * trusts the exit code alone can read a lease-skipped push as a lease-honoured one. This
 * function does not: after the push returns, it re-reads the remote ref
 * (`git ls-remote origin refs/heads/<branch>`) and throws {@link LanePushForeignHeadError}
 * unless it now reads exactly `newSha` — so an elided or otherwise-wrong result is never
 * mistaken for success.
 *
 * A REFUSAL RESTORES NOTHING. Whether the lease is rejected by git or the post-push read
 * disagrees, this function only throws — it never retries, never re-reads a "current" head to
 * push again, and never force-pushes a second time. The remote ref is left exactly as it was
 * found; deciding which lane's work survives a real clobber stays an operator judgement
 * (design note iv), not something this leaf attempts.
 */
export function gitPushEmptyCommit(
  repoDir: string,
  branch: string,
  headSha: string,
  message: string,
  opts: PushEmptyCommitOpts = {},
): string {
  assertLiveWriteAllowed("git-push", `pushing an empty commit to ${branch} to mint a fresh head sha`);
  const capture = opts.capture ?? defaultGitCapture;
  const exec = opts.exec ?? defaultPushExec;
  const ref = `refs/heads/${branch}`;
  // The head's OWN tree — so the commit is empty by construction, not by a flag.
  const treeSha = capture("git", ["-C", repoDir, "rev-parse", `${headSha}^{tree}`]).trim();
  const newSha = capture("git", ["-C", repoDir, "commit-tree", treeSha, "-p", headSha, "-m", message]).trim();
  try {
    exec("git", ["-C", repoDir, "push", `--force-with-lease=${ref}:${headSha}`, "origin", `${newSha}:${ref}`], {
      stdio: "ignore",
    });
  } catch (err) {
    // Rejected non-fast-forward, rejected lease, or the ref moved/vanished under the lease —
    // git's exit code is the whole signal here, and every one of those cases means the same
    // thing to this caller: refuse, touch nothing else, let the caller decide what's next.
    throw new LanePushForeignHeadError(
      `refused to push ${branch}: the branch is no longer at the believed head ${headSha} ` +
        `(a concurrent writer moved or removed it) — nothing was pushed`,
      branch,
      headSha,
      { cause: err },
    );
  }
  // THE ELISION CHECK (see the doc comment above): trust the ref's ACTUAL resulting value,
  // never the exit code alone.
  const observed = capture("git", ["-C", repoDir, "ls-remote", "origin", ref]).trim().split(/\s+/)[0];
  if (observed !== newSha) {
    throw new LanePushForeignHeadError(
      `push to ${branch} reported success but the remote ref reads ${observed ? observed : "<absent>"}, ` +
        `not the pushed ${newSha} — a lease git elided rather than checked; treating this as a refusal`,
      branch,
      headSha,
    );
  }
  return newSha;
}

// ── The trusted plan lint (W1-T11763) ─────────────────────────────────────────────────────────

/** How a plan lint verdict was reached. `routed` is a verdict another host gave; no lane here produces one yet. */
export type PlanLintRoute = "sandbox" | "trusted" | "routed" | "held";
/** The trees one lint verdict is about. It answers for this candidate against this base only, and is never reused. */
export interface PlanLintEvidence {
  route: PlanLintRoute;
  outcome: "pass" | "finding" | "held";
  base_sha: string | null;
  candidate_sha: string | null;
  candidate_tree: string | null;
  gate_root_sha: string | null;
  reason?: string;
  wake?: string;
}
export type TrustedPlanLint =
  | { kind: "sandbox" } // bwrap starts here: the caller's own route runs the lint
  | { kind: "no_lint" } // neither the merge base nor the candidate carries a plan lint: CI has none to run, nor has any host
  | { kind: "not_needed" } // no plan/ path in the diff: scripts/lint-plan-precheck.mjs skips it too
  | { kind: "timed_out"; timedOutMs: number }
  | { kind: "pass" | "finding" | "held"; evidence: PlanLintEvidence; lines: string[] };

/** One finished lint child, in the shape plan-pr-emitter's in-tree runners already answer. */
export interface PlanLintChild { status: number | null; output: string; timedOutMs?: number }
export type PlanLintRun = (argv: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => PlanLintChild | Promise<PlanLintChild>;
export interface TrustedPlanLintInput { tree: string; candidate?: string; gateRoot: string; probe?: () => ProofSandboxStatus }

export const PLAN_LINT_WAKE = "the proof sandbox probe reads bwrap on this host, or the gate root's plan lint matches the candidate's merge base";
const LINTER_PATH = "src/lib/task-linter.ts";
const LINT_ENTRY = "src/run-task.ts";
const isLintScript = (path: string): boolean => path.startsWith("scripts/lint-plan-") && path.endsWith(".mjs");
/** A lint can only exist in one of these tracked files. Used as a data-only presence check on both trees. */
async function treeHasPlanLint(ref: string, git: (args: string[]) => Promise<string>): Promise<boolean> {
  return (await git(["ls-tree", "-r", "--name-only", ref, "--", LINTER_PATH, "scripts/"]))
    .split("\n").some((path) => path === LINTER_PATH || isLintScript(path));
}
function hasPlanLintOnDisk(tree: string): boolean {
  if (existsSync(join(tree, LINTER_PATH))) return true;
  try {
    return readdirSync(join(tree, "scripts")).some((name) => isLintScript(`scripts/${name}`));
  } catch (error) {
    // Only a missing scripts/ folder proves there is no lint. One that cannot be read may hold one, so the push is held.
    return !["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code));
  }
}
/** The line the lint prints when it has judged the tasks; an exit code without it is no verdict. */
const LINT_SUMMARY = "task(s) checked";
const PLAN_LINT_GIT = { maxBuffer: 1 << 28 };
const PLAN_LINT_CLONE_MS = 120_000;

/** The `lint-plan` verb's own path in run-task.ts: `lintPlanCommand` and the functions of that file it calls. The rest
 *  of the file changes several times a day and does not judge a plan. Undefined when the verb is not there. */
export function lintPlanPathOf(source: string): string | undefined {
  const bodies = new Map<string, string>();
  for (const m of source.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)) {
    const end = source.indexOf("\n}\n", m.index);
    if (end >= 0) bodies.set(m[1]!, source.slice(m.index, end + 2));
  }
  const verb = bodies.get("lintPlanCommand");
  if (verb === undefined) return undefined;
  const called = new Set([...verb.matchAll(/\b(\w+)\(/g)].map((m) => m[1]!).filter((name) => name !== "lintPlanCommand" && bodies.has(name)));
  return [verb, ...[...called].sort().map((name) => bodies.get(name)!)].join("\n");
}

const lintFastScript = (packageJson: string): string => String((JSON.parse(packageJson) as { scripts?: Record<string, string> }).scripts?.["lint-plan:fast"]);

/** The part of the lint that differs between the gate root's files and the base commit; undefined when none does.
 *  Both sides are read as text, and neither is run. */
async function planLintDifference(gateRoot: string, base: string, git: (args: string[]) => Promise<string>): Promise<string | undefined> {
  const atBase = (path: string) => git(["show", `${base}:${path}`]);
  const own = (path: string): string => readFileSync(join(gateRoot, path), "utf8");
  if ((await atBase(LINTER_PATH)) !== own(LINTER_PATH)) return LINTER_PATH;
  const baseScripts = (await git(["ls-tree", "--name-only", base, "--", "scripts/"])).split("\n").filter(isLintScript).sort();
  const ownScripts = readdirSync(join(gateRoot, "scripts")).map((name) => `scripts/${name}`).filter(isLintScript).sort();
  if (baseScripts.join("\n") !== ownScripts.join("\n")) return "the set of scripts/lint-plan-*.mjs files";
  for (const path of baseScripts) if ((await atBase(path)) !== own(path)) return path;
  if (lintFastScript(await atBase("package.json")) !== lintFastScript(own("package.json"))) return "package.json's lint-plan:fast";
  const verb = lintPlanPathOf(own(LINT_ENTRY));
  return verb === undefined || lintPlanPathOf(await atBase(LINT_ENTRY)) !== verb ? `the lint-plan path of ${LINT_ENTRY}` : undefined;
}

interface PlanLintPrecheck {
  lintPlanPrecheckVerdict(input: { changedFiles: string[]; subjects: string[]; lint: () => PlanLintChild }): { exit: number; lines: string[] };
}
const firstErrorLine = (error: unknown): string => String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 200);

/**
 * W1-T11763 — A PLAN DIFF IS LINTED BY TRUSTED CODE WHERE THE PROOF SANDBOX CANNOT START, OR IT IS HELD.
 * The gate root's own `lint-plan` verb reads the candidate as data. Entry, cwd and modules are the gate root's; the env
 * is {@link prePushGateEnv}'s allowlist with a throwaway HOME. The answer counts only when the candidate changes plan
 * data alone and its merge base carries the gate root's lint, so that it is what CI says. Everything else is held.
 * Every child, the sandbox probe's included, is awaited: the plan-PR preflight asks this on the daemon loop.
 */
export async function trustedPlanLintOverCandidate({ tree, candidate = "HEAD", gateRoot, probe }: TrustedPlanLintInput, run: PlanLintRun): Promise<TrustedPlanLint> {
  const sandbox = await (probe ?? probeSandboxAwaited)();
  if (sandbox.mode === "bwrap") return { kind: "sandbox" };
  const git = (args: string[], cwd = tree): Promise<string> => hostWorktreeGitAsync(cwd, args, PLAN_LINT_GIT);
  const at: Omit<PlanLintEvidence, "route" | "outcome"> = { base_sha: null, candidate_sha: null, candidate_tree: null, gate_root_sha: null };
  const held = (reason: string): TrustedPlanLint => ({
    kind: "held", lines: [], evidence: { route: "held", outcome: "held", ...at, reason: `${reason} (sandbox: ${sandbox.reason})`, wake: PLAN_LINT_WAKE },
  });
  let changed: string[], base: string, sha: string, masterPlan: string;
  try {
    at.candidate_sha = sha = (await git(["rev-parse", "--verify", `${candidate}^{commit}`])).trim();
    at.candidate_tree = (await git(["rev-parse", `${sha}^{tree}`])).trim();
    at.gate_root_sha = (await git(["rev-parse", "HEAD"], gateRoot)).trim();
    at.base_sha = base = (await git(["merge-base", "origin/main", sha])).trim();
    changed = (await git(["diff", "--name-only", "--no-renames", "-z", base, sha])).split("\0").filter(Boolean);
    masterPlan = relative(tree, resolveRepoLayout(tree).masterPlan);
    const planChanged = changed.some((path) => path.startsWith("plan/") || path === masterPlan);
    const [baseHasLint, candidateHasLint] = await Promise.all([
      treeHasPlanLint(base, git), treeHasPlanLint(sha, git),
    ]);
    if (!baseHasLint && !candidateHasLint) return { kind: "no_lint" };
    if (!baseHasLint) {
      if (!planChanged) return { kind: "not_needed" };
      return held("the candidate's merge base has no plan lint to match");
    }
    if (!planChanged) return { kind: "not_needed" };
  } catch (error) {
    // Git cannot say what is here. With no lint on disk either, there is none that could run or match; else it is held.
    if (!hasPlanLintOnDisk(tree)) return { kind: "no_lint" };
    return held(`the candidate or its merge base with origin/main could not be read: ${firstErrorLine(error)}`);
  }
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}plan-lint-home-`));
  const env = { ...prePushGateEnv(), HOME: home, RMD_SELF_SYNC_DONE: "1" };
  try {
    const other = changed.find((path) => !path.startsWith("plan/") && path !== masterPlan);
    if (other !== undefined) return held(`the candidate also changes ${other}, which is not plan data, so the trusted lint cannot answer for it`);
    const differs = await planLintDifference(gateRoot, base, git);
    if (differs !== undefined) return held(`the gate root's plan lint is not the merge base's: ${differs} differs`);
    const subjects = (await git(["log", "--format=%s", `${base}..${sha}`])).split("\n").filter(Boolean);
    const { lintPlanPrecheckVerdict } = createRequire(import.meta.url)("../../scripts/lint-plan-precheck.mjs") as PlanLintPrecheck;
    let asked = false;
    // lint-plan-precheck predates the root plan document as plan data. Add a trigger only to that pure gate predicate;
    // the child still reads the exact candidate and the logged evidence keeps the real changed paths.
    const precheckFiles = changed.some((path) => path === masterPlan) && !changed.some((path) => path.startsWith("plan/"))
      ? [...changed, "plan/.master-plan-trigger"] : changed;
    const before = lintPlanPrecheckVerdict({ changedFiles: precheckFiles, subjects, lint: () => (asked = true, { status: 0, output: "" }) });
    if (!asked) return held(`the lint would judge other pull requests' tasks; run \`git fetch origin\` and push again: ${before.lines[0] ?? ""}`);
    // The lint reads files, so they must be the candidate's: a push may name a commit this checkout does not hold. That
    // commit is checked out in a clone that borrows the objects and goes with `home`; the shared .git is not written.
    let data = tree;
    const clean = (await git(["status", "--porcelain", "--untracked-files=all"])).split("\n").every((l) => l === "" || l === "?? node_modules");
    if (!clean || (await git(["rev-parse", "HEAD"])).trim() !== sha) {
      data = join(home, "tree");
      await execFileRouted("git", ["clone", "--quiet", "--shared", "--no-checkout", "--", tree, data], { env, encoding: "utf8", timeout: PLAN_LINT_CLONE_MS });
      const origin = (await git(["remote", "get-url", "origin"])).trim(); // the lint reads the repository's name from it
      await git(["remote", "set-url", "origin", origin], data);
      await git(["checkout", "--quiet", "--detach", sha], data);
    }
    const launch = childEntryArgv(gateRoot, "run-task", LINT_ENTRY,
      ["lint-plan", "--base", base, "--offline", "--repo-root", data]);
    const child = await run(launch.argv, { cwd: gateRoot, env });
    if (child.timedOutMs !== undefined) return { kind: "timed_out", timedOutMs: child.timedOutMs };
    const last = child.output.trim().split("\n").at(-1)!.slice(0, 200);
    if (!child.output.includes(LINT_SUMMARY)) return held(`the trusted lint exited ${child.status} with no summary: ${last}`);
    const verdict = lintPlanPrecheckVerdict({ changedFiles: changed, subjects, lint: () => child });
    if (verdict.exit === 2) return held(verdict.lines[0]!);
    const outcome = verdict.exit === 0 ? "pass" : "finding";
    return { kind: outcome, lines: verdict.lines, evidence: { route: "trusted", outcome, ...at } };
  } catch (error) {
    // Whatever stopped it, there is no verdict: the candidate is held, and the reason goes into its row.
    return held(`the trusted lint could not run: ${firstErrorLine(error)}`);
  } finally {
    dropGateHome(home);
  }
}

/** probeProofSandbox's own question, awaited: does bwrap start node under the real proof argv? */
async function probeSandboxAwaited(): Promise<ProofSandboxStatus> {
  if (process.platform !== "linux") return { mode: "unsandboxed", reason: `bwrap is Linux-only; this host is ${process.platform}` };
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}proof-sandbox-probe-`));
  try {
    await execFileRouted(PROOF_SANDBOX_BINARY, [...proofSandboxArgv({ cwd: dir, home: dir }), process.execPath, "-e", ""],
      { cwd: dir, env: prePushGateEnv(), encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
    return { mode: "bwrap", binary: PROOF_SANDBOX_BINARY };
  } catch (error) {
    // A probe that fails for any cause means no sandbox here; the cause is kept in the reason a hold prints.
    return { mode: "unavailable", reason: `bwrap cannot start on this host (${firstErrorLine(error)})` };
  } finally {
    dropGateHome(dir);
  }
}

export const PLAN_LINT_HELD_STEP = "plan_pr.lint_held";
export const PLAN_LINT_VERDICT_STEP = "plan_pr.lint_verdict";

/** The state root a gate's ledger rows go to. {@link withGateHome} hides the config from the hook, so the leaf names it. */
export const GATE_STATE_ROOT_ENV = "RMD_GATE_STATE_ROOT";
function gateStateRoot(): string | undefined {
  const named = process.env[GATE_STATE_ROOT_ENV];
  if (named !== undefined && named !== "") return named;
  try {
    return existsSync(configPath()) ? loadConfig().root : undefined;
  } catch (error) {
    process.stderr.write(`push gate: no state root for its ledger rows (${firstErrorLine(error)})\n`);
    return undefined;
  }
}

/** One row per plan lint verdict, for a caller that has no ledger of its own. A row that cannot be written is printed. */
export function ledgerPlanLint(step: string, extra: Record<string, unknown> = {}): void {
  const root = gateStateRoot();
  try {
    if (root === undefined) throw new Error("no state root is configured");
    appendLedger(ledgerPathFor({ root }), { run_id: `PLAN-LINT-${process.pid}`, task_id: "HARNESS", step, lane: "harness", ...extra });
  } catch (error) {
    process.stderr.write(`${step} could not be ledgered (${firstErrorLine(error)}): ${JSON.stringify(extra)}\n`);
  }
}

/** The hook's exit for a held candidate: not 1 (a violation) and not 2 (an unreadable check). */
export const PLAN_LINT_HELD_EXIT = 3;
const HOOK_LINT_TIMEOUT_MS = 10 * 60_000;
/** Starts the lint child for a process of its own: the hook, and the sync plan-PR preflight's one child. */
export const runPlanLintChild = (argv: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): PlanLintChild => {
  const r = spawnSync(process.execPath, argv, { ...opts, encoding: "utf8", maxBuffer: GATE_MAX_BUFFER, timeout: HOOK_LINT_TIMEOUT_MS, killSignal: "SIGKILL" });
  return { status: r.status, output: `${r.stdout ?? ""}\n${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}` };
};

/** hooks/pre-push's plan lint on the host path: every branch head the push names is linted by
 *  {@link trustedPlanLintOverCandidate}. Answers the hook's exit: 0, 1 for a finding, {@link PLAN_LINT_HELD_EXIT} for a hold. */
export async function prePushPlanLint(pushLines: string, { gateRoot, tree = process.cwd() }: { gateRoot: string; tree?: string }): Promise<number> {
  const pushed = pushLines.split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length === 4);
  const heads = pushed.filter(([, sha, ref]) => sha !== ZERO_SHA && ref!.startsWith("refs/heads/")).map(([, sha, ref]) => ({ sha: sha!, owner: ref!.slice("refs/heads/".length) }));
  if (pushed.length === 0) heads.push({ sha: "HEAD", owner: hostWorktreeGit(tree, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() });
  const say = (line: string): void => void process.stderr.write(`${line}\n`);
  let exit = 0;
  for (const { sha, owner } of heads) {
    const lint = await trustedPlanLintOverCandidate({ tree, candidate: sha, gateRoot }, runPlanLintChild);
    if (!("evidence" in lint)) continue;
    ledgerPlanLint(lint.kind === "held" ? PLAN_LINT_HELD_STEP : PLAN_LINT_VERDICT_STEP, { owner, branch: owner, ...lint.evidence });
    for (const line of lint.lines) say(line);
    if (lint.kind === "finding") exit = 1;
    if (lint.kind !== "held") continue;
    say(`pre-push: plan lint HELD ${owner} at ${lint.evidence.candidate_sha}: ${lint.evidence.reason}`);
    say(`pre-push: nothing was published. It can be pushed when ${PLAN_LINT_WAKE}.`);
    if (exit === 0) exit = PLAN_LINT_HELD_EXIT;
  }
  return exit;
}
