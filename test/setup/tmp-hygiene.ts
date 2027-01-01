/**
 * test/setup/tmp-hygiene.ts — automatic per-process temp-dir sweep for the test suite
 * (W1-T131).
 *
 * INCIDENT: every fixture across the suite creates its own throwaway temp dir via
 * `mkdtempSync(join(tmpdir(), "<prefix>-"))` (~60 call sites across ~32 files) and none
 * of them remove it — the same shape of leak `src/lib/tmp.ts` (W1-T115) fixed for rmd's
 * own production runtime, just never applied to the test suite itself. Left unchecked,
 * mutation testing (Stryker) re-runs the suite once per mutant and multiplies the leak
 * into hundreds of thousands of dirs (202,830 dirs / 14G measured in one run).
 *
 * Fix: rather than touching every one of those ~60 call sites, wrap `fs.mkdtempSync`
 * once (propagated to every fixture's own `import { mkdtempSync } from "node:fs"` via
 * `syncBuiltinESMExports()` — see the comment below), record every dir it creates during
 * this process, and remove all of them from a `process.on("exit", ...)` handler.
 * `node --test` runs each matched test file in its own child process by default, and
 * `--import` modules load fresh in every one of those child processes (verified
 * empirically against this repo's actual `node --test --import tsx ...` invocation), so
 * this sweep is naturally scoped to exactly the dirs one test file's fixtures created
 * during its own run — no cross-file collision risk under parallel execution, and no
 * per-fixture cleanup discipline required, now or for any fixture added later.
 *
 * Loaded via a second `--import` flag on the `test` npm script, after `--import tsx` —
 * so this file, and the fixtures it instruments, both run through tsx's loader.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";
// W1-T4805: FIRST import — process-level containment against live GitHub writes (dead push URLs, a
// sentinel token, no App key). Every runner invocation already `--import`s this file, so it rides along.
import { appendGitConfigEnv, DEAD_PUSH_ROOT, GH_CONFIG_DIR_PREFIX, GITHUB_PUSH_PREFIXES,
  reapDeadOwnerDirs, runsTestFilesInThisProcess, setupDirOwnerTag } from "./no-live-remote.js";
// W1-T20397: before anything here can wait, so a program whose runner was killed ends at any point.
import "./ends-with-its-runner.js";
// #7598: pin TMPDIR to its real path before any fixture builds a temp path (macOS /var -> /private/var).
import "./canonical-tmpdir.js";
import { installReadMapFromEnv } from "./read-map.js";
import { admitTestFile } from "../../src/lib/test-file-admission.js";
import { TEST_PROCESS_MARKER } from "../../src/lib/tmp.js";
import { reapableTmpPrefix } from "./reapable-prefix.js";
import { LIVE_WRITE_SENTINEL_TOKEN } from "../../src/lib/live-write-guard.js";
import { setTestFileSlotScope } from "../../src/lib/test-slot.js";
import { reopenProcessExitLatches } from "../../src/lib/process-exit-latches.js";
import { fixtureRetentionReason } from "./retained-fixtures.js";
import { installLinuxCommandContract } from "./linux-command-contract.js";

// Fixtures must not populate the operator's durable dependency store because their HOME is real.
// Explicit fixture roots remain supported; tests can set their own override after setup.
process.env.RMD_DEPENDENCY_SEED_ROOT ??= "";

if (isMainThread && runsTestFilesInThisProcess()) {
  const missing: string[] = [];
  if (process.env.GH_TOKEN !== LIVE_WRITE_SENTINEL_TOKEN) missing.push("GH_TOKEN sentinel");
  const configDir = process.env.GH_CONFIG_DIR;
  try {
    if (!configDir || !basename(configDir).startsWith(`${GH_CONFIG_DIR_PREFIX}${setupDirOwnerTag()}`) ||
        !fs.lstatSync(configDir, { throwIfNoEntry: false })?.isDirectory() ||
        dirname(fs.realpathSync(configDir)) !== tmpdir()) {
      missing.push("GH_CONFIG_DIR owned by this process");
    }
  } catch (error) {
    missing.push(`GH_CONFIG_DIR unreadable: ${String(error)}`);
  }
  const count = Number(process.env.GIT_CONFIG_COUNT);
  const pushPrefixes = new Set<string>();
  if (Number.isSafeInteger(count) && count > 0) {
    for (let i = 0; i < count; i += 1) {
      if (process.env[`GIT_CONFIG_KEY_${i}`] === `url.${DEAD_PUSH_ROOT}.pushInsteadOf`) {
        pushPrefixes.add(process.env[`GIT_CONFIG_VALUE_${i}`] ?? "");
      }
    }
  }
  if (!GITHUB_PUSH_PREFIXES.every((prefix) => pushPrefixes.has(prefix))) missing.push("dead push URL config");
  if (missing.length > 0) throw new Error(`pooled test containment missing: ${missing.join(", ")}`);
  // W1-T13363: a daemon exit in one pooled file left direct merges refused in every later file. Reopen each named
  // exit latch when the pool moves on to a new file, as a fresh process per file would.
  let latchFile: string | undefined;
  beforeEach((context) => {
    if (context.filePath !== undefined) setTestFileSlotScope(context.filePath);
    if (context.filePath !== undefined && context.filePath !== latchFile) {
      latchFile = context.filePath;
      reopenProcessExitLatches();
    }
  });
}

/**
 * W1-T3069 — REFUSE THE READ-ONLY ESCAPE BEFORE A SINGLE TEST RUNS.
 *
 * `RMD_SELF_SYNC_DONE=1` is what `rmd` itself tells an operator to set on a detached HEAD — "the
 * read-only escape" — and every worktree this fleet creates is detached, so every lane is told to
 * export it. It flips `checkCliFreshness` from `assessed` to `guarded`, which 26 suites assert on.
 *
 * MEASURED at origin/main over those suites: 644 tests, 48 FAIL with it set against 2 without. The
 * 46 differences surface as ordinary assertion errors — `expected: 'assessed', actual: 'guarded'` —
 * with nothing naming the cause. One of them cost a false "fails on a pristine main" claim in a PR
 * body, because a control that reverts the SOURCE and keeps the ENVIRONMENT reproduces the
 * contamination and calls it the baseline.
 *
 * ⚠ IT REFUSES; IT DOES NOT QUIETLY UNSET. Deleting the variable and proceeding would produce a
 * result the printed command cannot reproduce, which is a worse failure than the one being removed.
 *
 * ⚠ AND IT SAYS NOTHING WHEN THE VARIABLE IS ABSENT. That is the normal path and CI's path; the
 * guard costs one property read there and changes nothing.
 */
function refuseSelfSyncEscape(): void {
  if (process.env.RMD_SELF_SYNC_DONE === undefined) return;
  console.error(
    [
      "",
      "test setup REFUSED: RMD_SELF_SYNC_DONE is set in this environment.",
      "",
      "  WHAT IT DOES: it makes checkCliFreshness report 'guarded' instead of 'assessed'.",
      "  26 suites assert on that state, so the suite reports ~46 failures that are caused by the",
      "  variable and not by the code under test — as ordinary assertion errors, naming nothing.",
      "",
      "  WHY YOU HAVE IT: rmd's own refusal on a detached HEAD tells you to set it (the read-only",
      "  escape). That advice is correct FOR THE CLI. It is not correct for a test run.",
      "",
      "  FIX: run the suite without it, e.g.  env -u RMD_SELF_SYNC_DONE npm test",
      "",
      "  This refuses rather than unsetting the variable itself, so the command you re-run is the",
      "  command that produced this result.",
      "",
    ].join("\n"),
  );
  process.exit(1);
}

refuseSelfSyncEscape();

// A hand-typed `node --test <many files>` starts cores − 1 file children whatever memory is left (2.8 GB in one worker's
// run, 2026-10-10); each waits here, before its test file loads, until the headroom holds it. Off Linux, and in any
// process that is not a runner's own file child, this returns at once (src/lib/test-file-admission.ts).
if (isMainThread) {
  const admission = await admitTestFile();
  process.on("exit", admission.release);
}

// W1-T6084: record the non-code files this test file reads, when main's full run asks for it
// (RMD_READ_MAP_DIR). Unset — every ordinary run — this is one property read and changes nothing.
await installReadMapFromEnv();

// Coverage runs execute each test file in a separate instrumented process. Those fixture reads
// never leave the test harness, so making every child wait on the production cross-process gap
// only turns the coverage timeout into a false transport failure. Keep the production default
// intact and opt the coverage harness into an explicit zero gap instead.
if (process.env.NODE_V8_COVERAGE !== undefined) {
  process.env.RMD_GH_SHARED_READ_GAP_MS ??= "0";
}

// The transport floor's mode is the OPERATOR's choice (src/lib/github-transport.ts
// resolveGhTransportFloorMode), and an operator wrapper or developer shell may export
// RMD_GH_TRANSPORT_FLOOR=enforce. Inherited, it refused a suite's second gh-shim read inside 180 s:
// test/a-stale-dirty-fix-owner-is-preserved-and-reclaimed.test.ts went 5 of 11 red on host env alone.
// A test of a mode sets it itself, after this runs. Main thread only: under SHARE_ENV a worker's
// delete would clear the mode its parent test chose (#11882).
if (isMainThread) delete process.env.RMD_GH_TRANSPORT_FLOOR;

/**
 * DISABLE GIT'S AUTOMATIC BACKGROUND GC FOR EVERY GIT THIS SUITE SPAWNS (W1-T1217).
 *
 * INCIDENT: `realRepoFixture` (test/fix-dedup-seed.test.ts) pushes `main`, pushes a second
 * branch, and — six lines later — runs a plain local `git clone <bare> <dir>`. A local clone
 * HARDLINKS loose objects (measured: a cloned loose object reads a link count of 2, against a
 * link-count-1 control), so the clone depends on the source repo's loose objects still existing
 * on disk while it links them. `receive.autogc` and `gc.auto` are unset repo-wide, so git's own
 * defaults govern, and the earlier `push` can spawn a background `git gc --auto` that repacks —
 * and removes — those loose objects while the clone is still linking them: `fatal: failed to
 * copy file … No such file or directory`, in fixture SETUP, before any code under test runs, in
 * a file the failing PR never touched (one confirmed CI occurrence: run 32582765791 attempt 1,
 * job 97054511830).
 *
 * Fix: disable both halves of the race through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/
 * `GIT_CONFIG_VALUE_n` (git >= 2.31) on `process.env`, set HERE rather than in a new setup
 * module a future invocation could forget to load, or a written config file a fresh clone
 * target has no `.git/config` of its own to hold yet. `gc.auto=0` stops the clone side from
 * ever running one; `receive.autogc=false` stops the earlier push from spawning one at all.
 * This module is already `--import`ed at every invocation site (see the module comment above),
 * so every git process this suite spawns that inherits `process.env` — either by spreading it
 * explicitly into its own env, or (Node's default) by receiving no `env` override at all —
 * picks these up with no per-fixture change and no new import anywhere.
 *
 * Reach: this reaches only a git process whose env derives from `process.env` — a fixture that
 * builds a REPLACEMENT env object which does not spread `...process.env` is outside it.
 * test/git-fixture-gc-hygiene.test.ts guards that residue so a future fixture regressing into
 * that shape fails a named test instead of silently reintroducing the race.
 */
// Appended (W1-T4805) rather than assigned, so the dead-push-URL entries no-live-remote.ts installed
// before this line survive; the gc entries land after them. A worker thread re-runs this module but
// already holds the parent's entries, and one spawned with SHARE_ENV would append to the parent's own
// env (read-model-worker.ts), so only the main thread appends.
if (isMainThread) {
  appendGitConfigEnv("gc.auto", "0");
  appendGitConfigEnv("receive.autogc", "false");
}

const created: Array<string | Buffer> = [];
const originalMkdtempSync = fs.mkdtempSync;

fs.mkdtempSync = ((...args: Parameters<typeof fs.mkdtempSync>) => {
  // Normalize a bare fixture prefix to a boot-sweep-reapable `rmd-test-` one, so a
  // SIGKILL'd test process (which skips the exit handler below) still leaves a dir
  // src/lib/tmp.ts's boot sweep can reclaim. No-op unless the prefix is a direct
  // child of os.tmpdir() and not already `rmd-` prefixed (see ./reapable-prefix.ts).
  if (typeof args[0] === "string") args[0] = reapableTmpPrefix(args[0]);
  const dir = (originalMkdtempSync as (...a: Parameters<typeof fs.mkdtempSync>) => string | Buffer)(...args);
  created.push(dir);
  return dir;
}) as typeof fs.mkdtempSync;

// Every fixture imports the NAMED binding (`import { mkdtempSync } from "node:fs"`), not
// the default-export object patched above — and Node bakes named ESM exports of core
// modules in at first-import time, so reassigning the property on the default object
// alone is invisible to that binding (verified empirically: without this call, a sibling
// process's `import { mkdtempSync } from "node:fs"` call never reaches the wrap above).
// `syncBuiltinESMExports()` is Node's own documented mechanism for propagating a builtin
// monkeypatch to its already-bound named ESM exports — the same trick fs-mocking
// libraries (e.g. mock-fs) rely on.
syncBuiltinESMExports();

// W1-T4068: config and state are scratch data even for suites invoking main() in-process.
process.env.RMD_TEST_LIVE_DENY_ROOT ??= join(process.env.HOME ?? tmpdir(), "Remudero");
// Keep the installed browser cache reachable after HOME changes, including in spawned children.
const browserCache = process.platform === "darwin" ? join(homedir(), "Library", "Caches")
  : process.platform === "win32" ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
  : process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(browserCache, "ms-playwright");
process.env.NODE_TEST_CONTEXT ??= "test-setup";
// W1-T7808: mark THIS process (not its children: a globalThis flag is not inherited) as a test process, so
// src/lib/tmp.ts declines a sweep that would default to the machine's real temp root.
(globalThis as Record<symbol, unknown>)[TEST_PROCESS_MARKER] = true;
const TEST_HOME_PREFIX = "rmd-test-home-";
// A worker thread keeps the parent's test HOME: under SHARE_ENV its own would replace the parent's,
// and its exit would then delete the HOME the parent still reads.
if (isMainThread) {
  reapDeadOwnerDirs(TEST_HOME_PREFIX);
  const testHome = fs.mkdtempSync(join(tmpdir(), `rmd-test-home-${setupDirOwnerTag()}`));
  process.env.HOME = testHome;
  // fb-1791856944992-903702: a real worktreeRemove sweeps the claude-<uid> scratch root, which defaults to the one live
  // Claude Code sessions share; a suite calling it deleted one mid-run. Each test process sweeps under its own HOME.
  process.env.CLAUDE_CODE_TMPDIR = testHome;
  const testConfigDir = join(testHome, ".config", "remudero");
  fs.mkdirSync(testConfigDir, { recursive: true });
  fs.writeFileSync(join(testConfigDir, "config.json"), JSON.stringify({
    claudeBin: process.execPath,
    root: join(testHome, "Remudero"),
  }));
}

/**
 * SHADOW `gh` ON PATH WITH A REFUSING STUB, FOR EVERY TEST PROCESS (W1-T4119).
 *
 * INCIDENT: `test/policy.test.ts` made a real `gh api repos/craigoley/remudero/pulls/6698/files`
 * call — a live PR number — and hung until it was killed; `test/review-command-plan-filing-provenance.test.ts`
 * (W1-T3115) is red on clean main for the same reason. Both reach a production module that shells
 * out to the real `gh` CLI on a code path that test happened to leave un-faked. A test that reads
 * live GitHub state spends the operator's API budget, depends on which PRs happen to be open that
 * day, and reads as flaky when it is actually deterministic on a machine with no `gh` at all.
 *
 * Fix: this module is `--import`ed by every `node --test` invocation (see the module comment
 * above), so it is the one place that can guarantee it for all of them. It prepends a per-process
 * directory holding a `gh` stub onto PATH. The stub REFUSES — it exits 1 and prints the argv it
 * was refused — so an accidental shell-out fails fast and names itself instead of hanging on the
 * real network or reading whichever PRs happen to be open. Made via `fs.mkdtempSync` (the wrapped
 * one, above) so this dir rides the same exit-time sweep as every fixture's own temp dir — no
 * separate cleanup path to forget.
 *
 * A test that genuinely needs a fake `gh` (e.g. test/helpers/gh-shim.ts) is unaffected: this
 * module runs at IMPORT time, before any test file's body executes, so a test that later does
 * `process.env.PATH = \`${shim.dir}:${originalPath}\`` (the existing, already-used convention)
 * prepends its own dir onto a PATH that already carries this one — putting the test's own stub
 * FIRST and this refusal second, exactly like today's "own stub wins" behaviour with no real
 * `gh` on PATH at all.
 */

// The refusal stub's own log of every argv it refused, in call order — the "visible" half of
// W1-T4226. Written by a SEPARATE process (the shelled-out `gh` shim script itself), so the
// only channel back to THIS process is the file; read once, synchronously, at exit (below).
let refusalsLogPath: string | undefined;

// W1-T4226: set by `allowGhRefusals` (exported below) when a test file's own PURPOSE is to
// exercise the shared refusal — e.g. test/no-test-reaches-the-real-github.test.ts. Checked at
// exit, alongside `refusalsLogPath`'s contents, before deciding whether an unexplained refusal
// turns the whole file red.
let optedIn = false;

/**
 * OPT IN BY NAME (W1-T4226): call this from a test file whose own job is to exercise the shared
 * `gh` refusal stub — the one already-legitimate reason a file should see a refusal recorded
 * against it. `reason` is never read back by this module; it exists so the opt-in reads as a
 * deliberate, reviewable choice at the call site, not a silent escape hatch.
 *
 * Every other caller of the refusing stub is UNEXPLAINED: the exit-time check below turns that
 * file red instead of letting whatever caught the shelled-out failure swallow it and report
 * green over the "GitHub unreachable" branch it never meant to exercise.
 */
export function allowGhRefusals(reason: string): void {
  void reason;
  optedIn = true;
}

/** The number of `gh` invocations the shared refusal stub has refused so far THIS process —
 *  the other half of "make the stub's refusal count visible" (W1-T4226): a test can assert on
 *  this directly, not just observe it as a file-level exit code. */
export function ghRefusalCount(): number {
  return ghRefusals().length;
}

/** The arguments of each refused `gh` invocation so far, in order. */
function ghRefusals(): string[] {
  if (refusalsLogPath === undefined) return [];
  try {
    return fs
      .readFileSync(refusalsLogPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

/** The refused calls for the exit message: each distinct one once, the first few only, each cut to one readable line. */
function namedRefusals(refused: readonly string[]): string[] {
  const distinct = [...new Set(refused)];
  const shown = distinct.slice(0, 5).map((argv) => `    gh ${argv.length > 200 ? `${argv.slice(0, 200)}…` : argv}`);
  return distinct.length > shown.length ? [...shown, `    and ${distinct.length - shown.length} more`] : shown;
}

/** W1-T5550: the refusal stub's dir prefix. The owning pid follows it in every name, so a later
 *  test process can remove the dir a SIGKILLed one left (see `reapDeadOwnerDirs`). */
export const GH_REFUSE_DIR_PREFIX = "rmd-test-gh-refuse-";

function installGhRefusalStub(): void {
  reapDeadOwnerDirs(GH_REFUSE_DIR_PREFIX);
  const dir = fs.mkdtempSync(join(tmpdir(), `rmd-test-gh-refuse-${setupDirOwnerTag()}`));
  const ghPath = join(dir, "gh");
  const refusalsPath = join(dir, "refusals.log");
  fs.writeFileSync(refusalsPath, "");
  refusalsLogPath = refusalsPath;
  fs.writeFileSync(
    ghPath,
    [
      "#!/bin/sh",
      // W1-T4226: record the refused argv BEFORE reporting it, so the exit-time check (below)
      // can see it even though this line runs in a separate `gh` child process — the file is
      // the only channel back to the parent test process.
      `printf '%s\\n' "$*" >> ${JSON.stringify(refusalsPath)}`,
      'echo "test setup REFUSED: a test shelled out to the real gh CLI with no stub of its own." 1>&2',
      'echo "  argv: gh $*" 1>&2',
      'echo "  FIX: give the test its own gh stub, prepended onto PATH ahead of this one" 1>&2',
      'echo "  (see test/helpers/gh-shim.ts) — no test should reach the real network." 1>&2',
      "exit 1",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
}

// W1-T5624: a worker thread re-runs this module through the runner's execArgv, but its env copy
// already resolves gh to the parent's stub (which logs to the parent's refusals.log, so the
// parent's exit check counts a worker's refusal). A dir minted here would outlive `worker.terminate()`.
if (isMainThread) installGhRefusalStub();

// W1-T13051: install last so the macOS chmod contract is first on PATH, ahead of every other setup
// directory. Children inherit it; worker threads keep the parent's directory. Linux adds and writes nothing.
if (isMainThread) installLinuxCommandContract();

/**
 * W1-T6108 — A SPAWNED CHILD'S COVERAGE CREDITS THE TEST THAT SPAWNED IT.
 *
 * A child inherits NODE_V8_COVERAGE and wrote its report into the same flat directory as every test
 * process, so the impact map (src/lib/test-impact-map.ts) could credit it to nobody. Here, in a test
 * process under coverage, the value CHILDREN inherit points at a per-suite directory
 * `<prefix><owner>-<random>/active/<repo-relative suite path>/`. The test process's own report is
 * unaffected: Node fixes a process's coverage directory at startup, and child_process copies
 * `process.env.NODE_V8_COVERAGE` into a child's env at spawn time (W1-T6108's PR records the proof).
 *
 * WHY THE DIRECTORY IS OUTSIDE NODE_V8_COVERAGE: under `--experimental-test-coverage` the runner
 * hands each test file a temp directory and, at its end, copies that directory's entries FLAT into
 * the caller's NODE_V8_COVERAGE with `copyFileSync` — one subdirectory aborts the copy and every
 * report after it is lost (MEASURED on Node 22.22.3: "Could not clean up code coverage ... ENOTSUP").
 * So at exit the children's reports MOVE back into this process's NODE_V8_COVERAGE, under their
 * own names, beside a `rmd-v8-children-*.json` record naming the suite; coverage-merge-ratchet's
 * compaction reads that record. The flat directory therefore holds every report it held before,
 * and the lcov counts the children exactly as it did.
 *
 * Untouched, by design: a child env that BLANKS NODE_V8_COVERAGE (the coverage-session-blanking
 * census) still blanks it; a process already inside a children directory (a grandchild that loads
 * this setup) keeps its parent's; a worker thread inherits the redirected value and is credited too.
 * A SIGKILLed suite skips the move: its children's reports are lost with it, and the next test
 * process reaps the directory (`reapDeadOwnerDirs`).
 */
export const CHILD_COVERAGE_DIR_PREFIX = "rmd-test-v8-children-";
export const CHILD_COVERAGE_RECORD_FORMAT = "rmd-v8-child-suites-v1";
const V8_REPORT = /^coverage-\d+-\d{13}-\d+\.json$/;
const SUITE_PATH = /^test\/.*\.test\.ts$/;
const DRAIN_PASSES = 5;

export interface ChildCoverageRedirect {
  suite: string;
  /** Where this process's own report goes, and where the children's move to at exit. */
  coverageDir: string;
  /** The minted directory, and its per-suite subdirectory children write into. */
  root: string;
  childDir: string;
  /** The actual directory that receives reports before the handoff. */
  collectionDir: string;
}

/** Point the NODE_V8_COVERAGE children inherit at a per-suite directory, or return undefined when
 *  this process is not a test file under coverage (or is already some suite's child). */
export function redirectChildCoverage(
  env: NodeJS.ProcessEnv = process.env,
  opts: { script?: string; cwd?: string; mainThread?: boolean } = {},
): ChildCoverageRedirect | undefined {
  const coverageDir = env.NODE_V8_COVERAGE;
  if (!(opts.mainThread ?? isMainThread) || !coverageDir) return undefined;
  if (coverageDir.split(/[\\/]/).some((part) => part.startsWith(CHILD_COVERAGE_DIR_PREFIX))) return undefined;
  const script = opts.script ?? process.argv[1];
  if (script === undefined) return undefined;
  const suite = relative(opts.cwd ?? process.cwd(), resolve(script)).split(sep).join("/");
  if (!SUITE_PATH.test(suite)) return undefined;
  reapDeadOwnerDirs(CHILD_COVERAGE_DIR_PREFIX);
  // The path children inherit must survive the exit sweep. A later test process reaps the root.
  const root = originalMkdtempSync(join(tmpdir(), `rmd-test-v8-children-${setupDirOwnerTag()}`)) as string;
  const collecting = join(root, "collecting");
  const collectionDir = join(collecting, suite);
  fs.mkdirSync(collectionDir, { recursive: true });
  fs.symlinkSync(collecting, join(root, "active"), "dir");
  const childDir = join(root, "active", suite);
  env.NODE_V8_COVERAGE = childDir;
  return { suite, coverageDir: resolve(coverageDir), root, childDir, collectionDir };
}

/** Switch the inherited path to the flat coverage directory, then drain the old collection.
 *  Late writers such as tsx's module-hooks thread resolve the same path after the exit hooks.
 *  Renaming the parent symlink keeps that path continuously valid, so V8 cannot recreate it
 *  between directory removal and symlink creation. */
export function flattenChildCoverage(redirect: ChildCoverageRedirect, now: () => number = Date.now): string[] {
  const forwarding = join(redirect.root, "forwarding");
  const destination = join(forwarding, redirect.suite);
  fs.mkdirSync(dirname(destination), { recursive: true });
  fs.symlinkSync(redirect.coverageDir, destination, "dir");
  const next = join(redirect.root, "active.next");
  fs.symlinkSync(forwarding, next, "dir");
  fs.renameSync(next, join(redirect.root, "active"));

  // W1-T13375: a writer that resolved the old path before the swap can land a report after a scan.
  // Re-scan until a pass finds nothing, so a late report is kept, never deleted. The bound is
  // DRAIN_PASSES scans that each moved something; a folder still refilling after them fails loudly.
  const moved: string[] = [];
  for (let pass = 0; ; pass++) {
    const arrived = fs.readdirSync(redirect.collectionDir).filter((name) => V8_REPORT.test(name)).sort();
    if (arrived.length === 0) break;
    if (pass >= DRAIN_PASSES) {
      throw new Error(`${redirect.collectionDir} was still receiving coverage reports after ${DRAIN_PASSES} drain passes: ${arrived.join(", ")}`);
    }
    for (const name of arrived) {
      const from = join(redirect.collectionDir, name);
      const to = join(redirect.coverageDir, name);
      try {
        fs.renameSync(from, to);
      } catch (error) {
        // Another filesystem: copy, then remove. Any other failure is the caller's to report.
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        fs.copyFileSync(from, to);
        fs.rmSync(from);
      }
      moved.push(name);
    }
  }
  if (moved.length > 0) {
    const record = join(redirect.coverageDir, `rmd-v8-children-${process.pid}-${now()}.json`);
    fs.writeFileSync(`${record}.part`, JSON.stringify({ format: CHILD_COVERAGE_RECORD_FORMAT, suite: redirect.suite, reports: moved }));
    fs.renameSync(`${record}.part`, record);
  }
  return moved;
}

/**
 * PR 13218 — A FIXTURE TREE'S SOURCE MAP NEVER COSTS THE SHARD ITS LCOV.
 *
 * A child that runs a bundle built in a fixture tree with a linked map (scripts/build-child-entries.mjs, recipe 5)
 * leaves that map in its report's `source-map-cache`, naming .ts sources inside the tree. The tree is deleted before
 * the runner reports, and Node then throws ERR_SOURCE_MAP_MISSING_SOURCE and writes NO lcov for the whole run
 * (MEASURED on #13218: 12 of the 19 suites that build bundles, and 7 of 8 coverage shards). For an UNMAPPED script
 * whose file was deleted, Node's own `getLines` leaves the file out of the report instead. This gives a mapped
 * script the same treatment: an entry whose map names a source that cannot be read, with no `sourcesContent` for
 * it, is removed, so the script reads as unmapped and Node leaves it out as before. A map whose sources all read
 * is untouched, so a bundle built from real sources still maps onto its .ts lines. Returns the removed URLs.
 */
export function dropUnmappableSourceMaps(reportPath: string): string[] {
  const text = fs.readFileSync(reportPath, "utf8");
  if (!text.includes('"source-map-cache"')) return [];
  const seen = new Map<unknown, boolean>();
  const readable = (url: unknown) => {
    if (!seen.has(url)) {
      seen.set(url, typeof url === "string" && url.startsWith("file:") &&
        fs.statSync(fileURLToPath(url), { throwIfNoEntry: false })?.isFile() === true);
    }
    return seen.get(url) === true;
  };
  // A first pass without a parse: a tsx child's report runs to megabytes, and its sources all read.
  const named = [...text.matchAll(/"sources":\[([^\]]*)\]/g)]
    .flatMap((m) => [...(m[1] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((s) => JSON.parse(`"${s[1]}"`) as string));
  if (named.every(readable)) return [];
  type Entry = { data?: { sources?: unknown; sourcesContent?: unknown } | null };
  const report = JSON.parse(text) as { "source-map-cache"?: Record<string, Entry> };
  const cache = report["source-map-cache"] ?? {};
  const dropped = Object.keys(cache).filter((url) => {
    const sources = cache[url]?.data?.sources;
    const contents = cache[url]?.data?.sourcesContent;
    return Array.isArray(sources) && sources.some((source, i) => (Array.isArray(contents) ? contents[i] : null) == null && !readable(source));
  });
  if (dropped.length === 0) return [];
  for (const url of dropped) delete cache[url];
  fs.writeFileSync(`${reportPath}.part`, JSON.stringify(report));
  fs.renameSync(`${reportPath}.part`, reportPath);
  return dropped;
}

let movedChildReports: string[] = [];
const childCoverage = redirectChildCoverage();
if (childCoverage !== undefined) {
  // A thread sharing this env writes its own report after every exit handler: back to the flat dir.
  process.on("exit", () => {
    process.env.NODE_V8_COVERAGE = childCoverage.coverageDir;
    try {
      movedChildReports = flattenChildCoverage(childCoverage);
    } catch (error) {
      console.error(`test setup: could not move this suite's child coverage reports into ${childCoverage.coverageDir}: ${(error as Error).message}`);
      process.exitCode = 1;
    }
  });
}

process.on("exit", () => {
  // W1-T4226: read BEFORE the tmp-dir sweep below removes the stub's own dir (and the log
  // inside it) — this is the only point this process ever reads it.
  const refused = ghRefusals();

  for (const dir of created) {
    const retainedReason = fixtureRetentionReason(dir);
    if (retainedReason !== undefined) {
      console.error(`test fixture retained: ${String(dir)} (${retainedReason})`);
      continue;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort — a fixture may already have removed its own dir
    }
  }

  // W1-T4226: about 80 test files across the suite shell out to `gh`, get refused by the stub
  // above, and let whatever catches that failure swallow it — a lint-plan test meant to exercise
  // credit scoping actually exercises "GitHub unreachable", and still reports green. Make the
  // refusal visible: an unexplained one now fails the WHOLE FILE, so the next silent caller is a
  // red test instead of a passed one.
  if (refused.length > 0 && !optedIn) {
    console.error(
      [
        "",
        `test setup REFUSED: this test file triggered the shared gh refusal stub ${refused.length} time(s) and did not opt in.`,
        "",
        "  REFUSED:",
        ...namedRefusals(refused),
        "",
        "  WHAT HAPPENED: a shell-out to gh was refused, and whatever caught that failure let the file",
        "  finish and report green anyway — exercising the 'GitHub unreachable' branch instead of the",
        "  one the test names. If the call has a stub, the work that made it may have outlived the test",
        "  and its stub: wait for that work before the stub is removed.",
        "",
        "  FIX: give the call its own deps seam (e.g. offline: true plus a recording fake gateway —",
        "  see test/policy.test.ts's offlineLintDeps), or its own gh stub ahead of this one",
        "  (test/helpers/gh-shim.ts). If this file's own PURPOSE is to exercise the refusal itself,",
        "  opt in explicitly and say why:",
        '    import { allowGhRefusals } from "./setup/tmp-hygiene.js";',
        '    allowGhRefusals("<why this file deliberately triggers the shared refusal>");',
        "",
      ].join("\n"),
    );
    process.exitCode = 1;
  }
});

// PR 13218: AFTER the sweep above, so a fixture tree the sweep removed reads as gone (see dropUnmappableSourceMaps).
if (childCoverage !== undefined) {
  process.on("exit", () => {
    for (const name of movedChildReports) {
      try {
        dropUnmappableSourceMaps(join(childCoverage.coverageDir, name));
      } catch (error) {
        console.error(`test setup: could not check ${name}'s source maps against their sources: ${(error as Error).message}`);
        process.exitCode = 1;
      }
    }
  });
}
