/**
 * lib/live-write-guard.ts — refuse OUTWARD writes to the live repo while running
 * under the node test runner (operator ruling 2026-07-30, recon-AQ option 2).
 *
 * WHY THIS EXISTS. `test/mounts-wiring.test.ts` calls the real `runTask`, which
 * resolves the real repo root and the real `claude` binary, spawns real (paid)
 * workers, clones the REAL repository into a tmpdir, and then pushes a branch and
 * opens a pull request against `craigoley/remudero`. Over three days that produced
 * 6 pushed branches, 5 PRs, 3 needs-human issues, and one PR left with auto-merge
 * ARMED — with a surviving fixture ledger showing $1.42 of real model spend for a
 * single run. Only the LEDGER was contained (to a tmpdir the fixture then deletes),
 * which is exactly why the branches had no ledger trace.
 *
 * WHY A GUARD RATHER THAN A STUB IN THAT ONE FIXTURE. A stub fixes one test and
 * leaves the class open: the next fixture that forgets is the next incident. This
 * refuses the effect itself, so no fixture has to remember.
 *
 * ── THE SIGNAL, chosen empirically rather than assumed ───────────────────────────
 * `NODE_ENV` is **unset in BOTH contexts** on this host — neither `npm test` nor
 * `test:ci` sets it and node's runner does not either. A guard built on it would
 * never fire, and this repo already carries two modules in exactly that inert state
 * (`console-freshness.ts`, `policy.ts`). Measured:
 *
 *     plain node (daemon/operator):  NODE_ENV=<unset>  NODE_TEST_CONTEXT=<unset>
 *     node --test:                   NODE_ENV=<unset>  NODE_TEST_CONTEXT=child-v8
 *
 * `NODE_TEST_CONTEXT` is set by the RUNNER ITSELF, so it holds however the run was
 * invoked — `npm run test:ci`, a bare `node --test` (which CI also does directly,
 * .github/workflows/ci.yml), the coverage-ratchet run, or a scoped single-file run.
 * That is why no package.json change is needed: the signal is intrinsic to the
 * runner, not to the invocation. Tested for PRESENCE, not for a specific value, so a
 * future node release that renames `child-v8` cannot silently disarm it.
 *
 * WHAT IT DOES NOT DO. Worker subprocesses do not inherit this variable (`buildWorkerEnv`'s closed
 * allowlist); the guard refuses the outward call in the test process itself. One boundary is refused in a
 * worker's own processes too, by the worker marker they do inherit: see {@link refusedInWorker}.
 *
 * ── CORRECTION (2026-07-30): SOME TESTS DO NEED AN EXEMPTION ────────────────────
 * An earlier revision of this file asserted "today NO test needs it — no test in this
 * repo creates a `file://`/bare remote or pushes anywhere". **That was false**, and CI
 * falsified it: five suites drive these boundaries deliberately, against their own
 * containment — a PATH-stubbed `gh` on `$PATH`, an injected fake gateway, or a real
 * `git init --bare` origin in TMPDIR. `test/feedback-landing.test.ts` and
 * `test/run-task.test.ts` both build a bare tmpdir origin and push to it for real,
 * entirely offline.
 *
 * The guard cannot see that, because **it checks the CALL, not the DESTINATION** — it
 * fires before the stub is ever consulted. So its old "Inject a stub" advice was
 * actively misleading to a test that had already injected one. Those suites must wrap
 * the specific section that drives the boundary in {@link withLiveWritesAllowed}.
 * Refusing only a live-repo TARGET is filed as follow-up: it needs the target threaded to
 * every call site, and a missed site would fail silently with no guard.
 */
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, userInfo as osUserInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Deliberate opt-out for a whole PROCESS (e.g. a future integration run pointed at a
 * throwaway sandbox repo). This is the blunt instrument; per-test exemption is
 * {@link withLiveWritesAllowed} and is what suites should use.
 */
export const LIVE_WRITE_OVERRIDE_ENV = "RMD_ALLOW_LIVE_WRITES";

/**
 * W1-T4805: the value test/setup/no-live-remote.ts puts in `GH_TOKEN`/`GITHUB_TOKEN` for the
 * whole test process. It is not a credential; src/lib/github-transport.ts refuses to spawn the
 * gh CLI while it is the token, so a call that reaches the transport under the suite is refused
 * by name instead of by the CLI's own 401, which reads like an outage.
 */
export const LIVE_WRITE_SENTINEL_TOKEN = "rmd-test-runner-sentinel-W1-T4805-no-live-github";

/** The marker every process of a worker inherits. It is defined here because this module loads nothing outside Node. */
export const WORKER_SCOPE_ENV = "REMUDERO_WORKER_SCOPE";

export const LIVE_LEDGER_DENY_ROOT_ENV = "RMD_TEST_LIVE_DENY_ROOT";

function isMissingPath(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export function discoverLiveLedgerRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || homedir();
  const config = join(home, ".config", "remudero", "config.json");
  try {
    let raw = readFileSync(config, "utf8");
    for (let attempt = 1; raw === "" && attempt < 40; attempt++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      raw = readFileSync(config, "utf8");
    }
    if (raw === "") throw new Error(`live ledger root unavailable: ${config} stayed empty while being published`);
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const root = (parsed as Record<string, unknown>).root;
      if (typeof root === "string" && isAbsolute(root) && root.trim()) return resolve(root);
    }
  } catch (error) {
    if (!isMissingPath(error)) throw error;
    return resolve(home, "Remudero");
  }
  return resolve(home, "Remudero");
}

function canonicalCandidate(path: string, depth = 0): string {
  const absolute = resolve(path);
  if (depth > 8) throw new Error("W1-T4923: ledger path has too many symlink hops");
  try { return realpathSync(absolute); }
  catch (error) {
    if (!isMissingPath(error)) throw error;
    const linkInfo = lstatSync(absolute, { throwIfNoEntry: false });
    if (linkInfo?.isSymbolicLink()) return canonicalCandidate(resolve(dirname(absolute), readlinkSync(absolute)), depth + 1);
  }
  let parent = dirname(absolute);
  const missing: string[] = [];
  while (true) {
    try { return join(realpathSync(parent), ...missing.reverse(), basename(absolute)); }
    catch (error) {
      if (!isMissingPath(error)) throw error;
      const next = dirname(parent);
      if (next === parent) return absolute;
      missing.push(basename(parent));
      parent = next;
    }
  }
}

const HOME_AT_LOAD = process.env.HOME;

/** W1-T6029: the account's home, which a fixture redirecting env.HOME cannot move. A uid with no
 *  passwd entry (or an empty homedir) falls to the HOME captured at module load, before any fixture
 *  ran; with neither, refuse by name rather than read the redirected HOME. */
export function operatorHomeFrom(userInfo: () => { homedir: string }, homeAtLoad: string | undefined): string {
  let home: string | undefined;
  try {
    home = userInfo().homedir;
  } catch (error) {
    if (!homeAtLoad) throw new Error("W1-T6029: no operator home: os.userInfo() failed and HOME was unset at load", { cause: error });
  }
  if (home) return home;
  if (homeAtLoad) return homeAtLoad;
  throw new Error("W1-T6029: no operator home: os.userInfo() gave an empty homedir and HOME was unset at load");
}

export function assertConfigPathNotLive(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  {
    operatorHome = () => operatorHomeFrom(osUserInfo, HOME_AT_LOAD),
    argv1 = process.argv[1],
  }: { operatorHome?: () => string; argv1?: string } = {},
): void {
  if (!isTestRunner(env) && !/\.test\.[cm]?[jt]sx?$/.test(basename(argv1 ?? ""))) return;
  const operatorConfig = join(operatorHome(), ".config", "remudero", "config.json");
  if (resolve(path) === resolve(operatorConfig)) {
    throw new LiveWriteBlockedError("instance-config", `W1-T14116: ${path} is the operator's own config`);
  }
  let candidate: string;
  try {
    candidate = canonicalCandidate(path);
  } catch (error) {
    // A file stands where a folder of this path should be, so no config can be read or written there.
    if ((error as NodeJS.ErrnoException)?.code === "ENOTDIR") return;
    throw error;
  }
  let canonicalOperatorConfig: string;
  try {
    canonicalOperatorConfig = canonicalCandidate(operatorConfig);
  } catch (error) {
    // A restricted host may deny stat access to the account config. Direct paths still
    // compare safely after normalization; canonicalize when the filesystem permits it.
    if ((error as NodeJS.ErrnoException)?.code !== "EACCES") throw error;
    canonicalOperatorConfig = resolve(operatorConfig);
  }
  if (candidate === canonicalOperatorConfig || candidate === resolve(operatorConfig)) {
    throw new LiveWriteBlockedError("instance-config", `W1-T14116: ${path} is the operator's own config`);
  }
}

export function assertLedgerPathNotLive(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  { operatorHome = () => operatorHomeFrom(osUserInfo, HOME_AT_LOAD) }: { operatorHome?: () => string } = {},
): void {
  if (env[LIVE_WRITE_OVERRIDE_ENV] === "1") return;
  const pinned = env[LIVE_LEDGER_DENY_ROOT_ENV];
  const deny = pinned ?? (isTestRunner(env) ? discoverLiveLedgerRoot({ HOME: operatorHome() }) : undefined);
  if (!deny) return;
  const root = canonicalCandidate(join(deny, ".rmd-deny-probe"));
  const canonicalRoot = dirname(root);
  const candidate = canonicalCandidate(path);
  const rel = relative(canonicalRoot, candidate);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
    const why = pinned === undefined
      ? `; ${LIVE_LEDGER_DENY_ROOT_ENV} is unset, so this run did not load test/setup/tmp-hygiene.ts and the root came ` +
        `from the account home; a scratch HOME alone is not the fix (W1-T6029)`
      : "";
    throw new LiveWriteBlockedError("ledger-append", `W1-T4923: ${candidate} is inside the operator state root ${canonicalRoot}${why}`);
  }
}

/**
 * True when this process is the node test runner. Presence-tested (see the module
 * header): any non-empty `NODE_TEST_CONTEXT` counts.
 */
export function isTestRunner(env: NodeJS.ProcessEnv = process.env): boolean {
  const ctx = env.NODE_TEST_CONTEXT;
  return typeof ctx === "string" && ctx.length > 0;
}

/** The four outward effects recon-AQ identified as reaching the live repo.
 *  DELIBERATELY SANDWICHED between two executed declarations (`isTestRunner` above,
 *  `LiveWriteBlockedError` below) rather than sitting at the file head: under
 *  `--experimental-test-coverage` a type-only line in a new file's leading or trailing
 *  source-line records is stamped `DA:<line>,0`, and diff-coverage then flags it as an
 *  uncovered added line. Measured: DA=0 at the head, DA=1 here. See CLAUDE.md,
 *  "Lessons from 2026-07-25". */
/** W1-T1095 (capability 3) adds `"gh-pr-update-branch"`: the fix rung's rebase is a real,
 *  irreversible write to a live pull request (it mints a NEW head sha, discarding whatever
 *  verdict was posted against the old one), so it belongs behind this boundary exactly like
 *  the merge and push writes beside it. Reusing one of those four would have mislabelled the
 *  refusal in the error a blocked test reads. */
export type LiveWriteBoundary = "gh-transport" | "git-push" | "gh-pr-create" | "gh-pr-merge" | "gh-issue-create" | "gh-pr-update-branch" | "ledger-append" | "instance-config";

/** Thrown at a boundary rather than returning silently: a swallowed refusal would
 * read as "the effect did not happen for some other reason", which is the same
 * false-confidence failure the guard exists to remove. */
export class LiveWriteBlockedError extends Error {
  override name = "LiveWriteBlockedError";
  constructor(
    public readonly boundary: LiveWriteBoundary,
    public readonly detail: string,
  ) {
    super(
      boundary === "instance-config"
        ? `live-write-guard: REFUSED instance-config under the node test runner — ${detail}. ` +
          `This run did not give the test a scratch HOME; run it with --import ./test/setup/tmp-hygiene.ts or set HOME in the test`
        : boundary === "ledger-append"
        ? `live-write-guard: REFUSED ledger-append under test containment — ${detail}. ` +
          `Use a scratch HOME/config root for this test; withLiveWritesAllowed does not exempt a live ledger path.`
        : boundary === "gh-issue-create" && !isTestRunner()
        ? `live-write-guard: REFUSED ${boundary} in a worker's process — ${detail}. A build or review session never ` +
          `files an issue: the harness escalates for it. To run this code, inject a fake gh or issue gateway.`
        : `live-write-guard: REFUSED ${boundary} under the node test runner — ${detail}. ` +
        `A test must never push, open a PR, merge, or file an issue against the live repo ` +
        `(recon-AQ: 6 branches, 5 PRs, 3 issues, one auto-merge armed). ` +
        `If this test drives the boundary DELIBERATELY against its own containment (a PATH-stubbed ` +
        `gh, an injected gateway, or a bare TMPDIR origin), wrap just that section in ` +
        `withLiveWritesAllowed(() => …) from src/lib/live-write-guard.ts — a stub alone is not enough, ` +
        `because this guard checks the CALL, not the DESTINATION. Set ${LIVE_WRITE_OVERRIDE_ENV}=1 only ` +
        `to exempt a whole process.`,
    );
  }
}

/**
 * Refuse `boundary` when running under the test runner. A no-op in every real
 * daemon/operator process, so the live fleet is unaffected — that regression is
 * locked by its own test.
 */
/**
 * Per-test exemption depth. A COUNTER, not a boolean, so nesting composes: an inner
 * wrap cannot re-arm the guard for the outer one when it finishes.
 *
 * TRAP 2 — WHY PROCESS-GLOBAL STATE IS SAFE HERE, with the measurement:
 *   - `node --test` runs each FILE in its OWN CHILD PROCESS. Measured: two files in one
 *     invocation reported PID 87332 and 87333. So no exemption can cross a file.
 *   - Tests WITHIN a file run SERIALLY by default (this repo sets no `concurrency`
 *     anywhere — neither `test` nor `test:ci` in package.json, nor any runner config).
 *     Measured with three overlapping async tests: `maxActive=1`.
 * Both halves hold, so a module-level counter can never be observed by a test other
 * than the one that set it. **If either changes — a `concurrency` flag, or an
 * in-process runner — this mechanism is no longer sound** and must become
 * AsyncLocalStorage-scoped.
 */
let liveWriteExemptDepth = 0;

/** True while a {@link withLiveWritesAllowed} section is on the stack. Exported for
 * the tests that prove the exemption does not leak. */
export function liveWritesExempt(): boolean {
  return liveWriteExemptDepth > 0;
}

/**
 * Run `fn` with the live-write guard suspended, then restore — the per-test opt-out.
 *
 * Use it around the SMALLEST section that actually drives an outward boundary, in the
 * test's own source, so a reader can see exactly what is exempt and why. It is
 * deliberately not a file-level or env-level switch: a per-file escape would remove the
 * guard from whole suites (including `test/run-task.test.ts`, the file most likely to
 * host the next accident), which is the partial-containment decay this guard exists to
 * prevent.
 *
 * TRAP 1 — THE EXEMPTION MUST NOT LEAK. Two ways it could, both closed here and both
 * covered by their own tests:
 *   - THROW: `fn` raising must still restore. The restore runs on the throw path and
 *     the error propagates unchanged.
 *   - ASYNC: if `fn` returns a thenable, restoring synchronously would re-arm the guard
 *     while the awaited work is still running — the exemption would expire mid-section
 *     and the boundary would be refused anyway. So a thenable defers the restore until
 *     it SETTLES, on both fulfil and reject.
 * `restore` is idempotent, so neither path can double-decrement into a negative depth
 * that would silently exempt the rest of the process.
 */
export function withLiveWritesAllowed<T>(fn: () => T): T {
  const previous = liveWriteExemptDepth;
  liveWriteExemptDepth += 1;
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    liveWriteExemptDepth = previous;
  };
  let result: T;
  try {
    result = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (result !== null && typeof (result as { then?: unknown })?.then === "function") {
    return (result as unknown as Promise<unknown>).then(
      (v) => {
        restore();
        return v;
      },
      (e) => {
        restore();
        throw e;
      },
    ) as unknown as T;
  }
  restore();
  return result;
}

let refuseLeftWork: ((effect: string) => void) | undefined;

/** W1-T19778: ./left-behind-work.ts hands in its refusal when it loads. This file does not import that one: the image's
 *  supervisor and the read broker load this guard from fixed file lists, and neither ever leaves work behind. */
export function refuseLiveWritesOfLeftWork(refuse: (effect: string) => void): void {
  refuseLeftWork = refuse;
}

/**
 * A build or review session runs repository code from plain scripts, outside the test runner and with a real token.
 * OBSERVED 2026-12-26: while a review of the liveness watch ran, a page said that a healthy instance was down, and it
 * named core's container. No worker files an issue, so its processes may not. A test's child holds the sentinel token
 * and cannot reach GitHub, so it is left alone.
 */
function refusedInWorker(boundary: LiveWriteBoundary, env: NodeJS.ProcessEnv): boolean {
  return boundary === "gh-issue-create" && !!env[WORKER_SCOPE_ENV] && env.GH_TOKEN !== LIVE_WRITE_SENTINEL_TOKEN;
}

export function assertLiveWriteAllowed(
  boundary: LiveWriteBoundary,
  detail: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  refuseLeftWork?.(`${boundary} (${detail})`); // W1-T19778: outside the test runner too
  if (!isTestRunner(env) && !refusedInWorker(boundary, env)) return;
  if (env[LIVE_WRITE_OVERRIDE_ENV] === "1") return;
  if (liveWriteExemptDepth > 0) return; // inside withLiveWritesAllowed
  throw new LiveWriteBlockedError(boundary, detail);
}

/** W1-T4447: true for a network remote URL (scheme other than file://, or scp-style host:path). */
export function isNetworkRemoteUrl(url: string): boolean {
  const u = url.trim();
  if (/^file:/i.test(u)) return false;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^[^/\s:.][^/\s:]*:/.test(u);
}

/** W1-T4447: refuse a claim-ref push to a NETWORK origin under the test runner; a no-op (no git call) elsewhere. */
export function assertClaimRefPushAllowed(
  run: (args: string[]) => { status: number; stdout: string; stderr: string },
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!claimRefPushGuardActive(env)) return;
  refuseClaimRefPushToNetwork(run(["remote", "get-url", "origin"]), ref, env);
}

export async function assertClaimRefPushAllowedAsync(
  run: (args: string[]) => Promise<{ status: number; stdout: string; stderr: string }>,
  ref: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!claimRefPushGuardActive(env)) return;
  refuseClaimRefPushToNetwork(await run(["remote", "get-url", "origin"]), ref, env);
}

function claimRefPushGuardActive(env: NodeJS.ProcessEnv): boolean {
  return isTestRunner(env) && env[LIVE_WRITE_OVERRIDE_ENV] !== "1" && liveWriteExemptDepth === 0;
}

function refuseClaimRefPushToNetwork(res: { status: number; stdout: string }, ref: string, env: NodeJS.ProcessEnv): void {
  const url = res.status === 0 ? res.stdout.trim() : "";
  if (url && isNetworkRemoteUrl(url)) assertLiveWriteAllowed("git-push", `claim ref ${ref} pushed to the network origin ${url}`, env);
}
