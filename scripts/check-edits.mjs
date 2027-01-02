#!/usr/bin/env node
// scripts/check-edits.mjs — one command for every fixed check a worker used to run one at a time on its saved edits
// (W1-T20810). It measures the working tree, new files included, against the merge base with origin/main, and changes neither
// the checkout's index nor its objects. One line when nothing fails; otherwise each failed check with its own repair text.
//
// It is a faster way to ask, never a gate: the check before a pull request and hosted CI run their own steps as before.
//
// Exit 0: every check ran and passed. Exit 1: a check failed. Exit 2: none failed, and at least one could not run.
//
// Each check's own function is imported; a child is started only for what has none. The steps run one after another, because the
// typecheck and the census suites are each heavy on their own.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { register } from "tsx/esm/api";

import { CENSUS_SNAPSHOT_ENV, censusSnapshotPaths, evaluateAdmittedCensusSuites, mergeBaseReader, PRECHECK_PATH_TRIGGERED_SUITES,
  PRECHECK_TRIGGERED_SUITES, readCensusSnapshot, runCensusSuitesViaChild, withoutTriggerJoinedSuites } from "./census-precheck.mjs";
import { main as blankingCheck, scanRepo } from "./coverage-session-blanking-check.mjs";
import { git } from "./lib/git.mjs";
import { buildSourceSizeSignal } from "./source-size-ratchet.mjs";
import { DEFAULT_MANIFEST_RELATIVE_PATH, findGhostRows, listTestFiles, loadManifest } from "./test-tier-manifest.mjs";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REACH_SUITE = "test/the-affected-suite-reach-ratchet.test.ts";
const TYPED_RE = /\.(?:[cm]?[jt]sx?|json)$/;
/** calibrated: an assertion's message and the start of its difference; a longer one is a whole file's text. */
const FAILURE_CHARS = 1500;
/** `npm run typecheck` exits with this when no slot or memory was free, so nothing was compiled. */
const NOT_RUN = 75;

const passed = (note) => ({ status: "passed", ...(note ? { note } : {}) });
const failed = (text) => ({ status: "failed", text });
const notMeasured = (text) => ({ status: "not measured", text });

function gitText(root, args, options = {}) {
  const ran = git(args, { cwd: root, ...options });
  if (ran.status !== 0) throw new Error(`git ${args[0]}: ${String(ran.stderr || ran.error?.message || "no diagnostic").trim()}`);
  return ran.stdout;
}

const listed = (text) => text.split("\0").filter(Boolean);

/** Files git does not hold yet. A link is not one of them: a worktree's node_modules is a link. */
const newFiles = (root) => listed(gitText(root, ["ls-files", "--others", "--exclude-standard", "-z"])).filter((path) => lstatSync(join(root, path)).isFile());

/** The saved edits: what changed against the merge base, and both sides' text. A harness snapshot answers when git may not. */
export function readEdits(root, base) {
  const readHead = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
  const snapshot = readCensusSnapshot();
  if (snapshot) {
    const readBase = (path) => snapshot.baseBlobs[path] ?? null;
    const changed = [...new Set([...snapshot.basePaths, ...censusSnapshotPaths(snapshot)])].filter((path) => readHead(path) !== readBase(path));
    return { root, base, snapshot, mergeBase: snapshot.mergeBase, changed, readHead, readBase };
  }
  const mergeBase = gitText(root, ["merge-base", "HEAD", base]).trim();
  const changed = [...new Set([...listed(gitText(root, ["diff", "--name-only", "--no-renames", "-z", mergeBase])), ...newFiles(root)])].sort();
  return { root, base, snapshot: null, mergeBase, changed, readHead, readBase: mergeBaseReader({ root, mergeBase }) };
}

function censusCounts({ root, base }) {
  const ran = spawnSync(process.execPath, [join(SCRIPTS, "census-precheck.mjs"), "--root", root, "--base", base, "--counts-only", "--uncommitted"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  // The size and comment reports are for a machine, and the lines that start the same way on a pass say nothing to repair.
  const text = `${ran.stdout ?? ""}${ran.stderr ?? ""}`.split("\n").filter((line) => line.trim() && !/^[\w-]+-json: /.test(line)).join("\n");
  if (ran.status === 0) return passed();
  return ran.status === 1 ? failed(text) : notMeasured(text || String(ran.error?.message ?? `ended by ${ran.signal}`));
}

/** Line growth never blocks a change here or in CI, so it is a remark and never a failure. */
function sourceSize({ changed, readHead, readBase, mergeBase }) {
  const entries = changed.filter((path) => /^src\/.*\.ts$/.test(path)).map((path) => ({ path, before: readBase(path) ?? "", after: readHead(path) ?? "" }));
  const grown = buildSourceSizeSignal(mergeBase, "saved edits", entries).hotspots.reduce((sum, spot) => sum + spot.delta_lines, 0);
  return passed(entries.length > 0 ? `${entries.length} source file(s) changed by ${grown >= 0 ? "+" : ""}${grown} line(s)` : undefined);
}

function coverageBlanking({ root, changed, readHead }) {
  const lines = [];
  const files = changed.filter((path) => /^test\/.*\.ts$/.test(path) && readHead(path) !== null);
  const code = blankingCheck({ repoRoot: root, scan: () => scanRepo(root, files), log: () => {}, error: (line) => lines.push(line) });
  return code === 0 ? passed() : failed(lines.join("\n"));
}

function tierManifest({ root }) {
  const ghosts = findGhostRows(listTestFiles(root), loadManifest(join(root, DEFAULT_MANIFEST_RELATIVE_PATH)));
  return ghosts.length === 0 ? passed()
    : failed(`${DEFAULT_MANIFEST_RELATIVE_PATH} names a test file that is gone: ${ghosts.join(", ")}. Take its row out, or rename it with the file.`);
}

/** A task's record may declare another folder than the one a new test's imports name, so this is a remark and never a failure. */
async function testPlacement({ root, changed, readHead, readBase }) {
  const added = changed.filter((path) => /^test\/.*\.test\.ts$/.test(path) && readHead(path) !== null && readBase(path) === null);
  if (added.length === 0) return passed();
  const { placePaths } = await import("../src/lib/test-placement.ts");
  const elsewhere = placePaths(root, added, "saved edits").filter((file) => dirname(file.path) !== `test/${file.placement.folder}`);
  return passed(elsewhere.map((file) => `${file.path} belongs in test/${file.placement.folder}/ unless your task record names its path`).join("; "));
}

/**
 * The census suites read what git holds, so they run in a private copy of the tree that holds the saved edits as a commit. The
 * copy borrows the checkout's objects and refs and writes only its own. `use` gets its root and a way to move it to a commit.
 */
export function withEditsCommitted({ root }, use) {
  const copy = mkdtempSync(join(tmpdir(), "rmd-check-edits-"));
  const env = Object.fromEntries(Object.keys(process.env).filter((key) => key.startsWith("GIT_")).map((key) => [key, undefined]));
  const own = (args, options = {}) => gitText(copy, args, { env, ...options });
  const moveTo = (commit) => own(["reset", "--quiet", "--hard", commit]);
  try {
    own(["init", "--quiet"]);
    const gitDir = join(copy, ".git"), head = gitText(root, ["rev-parse", "HEAD"]).trim();
    writeFileSync(join(gitDir, "objects", "info", "alternates"), `${gitText(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).trim()}\n`);
    writeFileSync(join(gitDir, "packed-refs"), gitText(root, ["for-each-ref", "--format=%(objectname) %(refname)"]));
    writeFileSync(join(gitDir, "HEAD"), `${head}\n`);
    own(["read-tree", head]);
    const edits = [...listed(gitText(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"])), ...newFiles(root)];
    own(["update-index", "-z", "--add", "--remove", "--stdin"],
      { cwd: root, env: { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: root }, input: edits.map((path) => `${path}\0`).join("") });
    const edited = own(["commit-tree", own(["write-tree"]).trim(), "-p", head, "-m", "saved edits"]).trim();
    moveTo(edited);
    if (!existsSync(join(copy, "node_modules"))) symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");
    return use(copy, moveTo, edited);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/** What each failed test in `tap` says, so a worker needs no second run to read it. */
function failures(tap) {
  return [...tap.matchAll(/^ *not ok \d+ - (.+)\n(?:(?! *(?:not )?ok ).*\n)*? *error: (\|-\n(?: {4,}.*\n|\s*\n)+|.*\n)/gm)]
    .map(([, title, error]) => `  ${title}\n    ${error.replace(/^\|-\n/, "").trim().slice(0, FAILURE_CHARS)}`);
}

/** One suite run, without the runner's own timing line, which is for the pre-push log. `told` gets each failed test's words. */
function runSuites(options, told = []) {
  const { log } = console;
  console.log = () => {};
  try {
    return runCensusSuitesViaChild({ ...options, observe: (child) => told.push(...failures(String(child.stdout))) });
  } finally {
    console.log = log;
  }
}

/** The suites that read the whole tree, up to a minute each. The counts above already ask what most of them refuse. */
const WHOLE_TREE = new Set([...PRECHECK_TRIGGERED_SUITES, ...PRECHECK_PATH_TRIGGERED_SUITES].filter((suite) => suite.structural).map((suite) => suite.testFile));

/** The census suites these edits join: the modelled ones, which take seconds, and those an added literal starts. Left out, and
 *  asked before the pull request as before: the whole-tree suites, named in the answer; the suites that only read a changed
 *  file as text, which take minutes; and the fixture census, whose totals the counts above already ask. */
async function joinedCensusSuites(edits) {
  const { root, changed, readHead, readBase, mergeBase, snapshot } = edits;
  if (snapshot) {
    // Only this suite answers from a harness snapshot without git. The harness runs the others before it commits.
    if (readHead(REACH_SUITE) === null) return passed();
    const told = [];
    const failing = runSuites({ root, files: [REACH_SUITE], snapshotPath: process.env[CENSUS_SNAPSHOT_ENV] }, told);
    return failing.length === 0 ? passed()
      : failed([`census-suite: ${REACH_SUITE} fails. Import the module a test tests, never src/run-task.ts.`, ...told].join("\n"));
  }
  const { CENSUS_ADMITTED_MEMBERS, CENSUS_MEMBERSHIP_SUITES } = await import("../src/lib/ci-parity.ts");
  const members = withoutTriggerJoinedSuites(CENSUS_MEMBERSHIP_SUITES)
    .filter(({ testFile }) => !testFile.includes("fixture-copy-census") && readHead(testFile) !== null)
    .map((member) => ({ ...member, script: CENSUS_ADMITTED_MEMBERS.find(({ testFile }) => testFile === member.testFile)?.script ?? "" }));
  // Some suites join every diff by a trigger, so a tree that never had one is not asked for it.
  const joined = [], left = [], told = [], toldByMain = [];
  const ask = (run) => evaluateAdmittedCensusSuites({ changed, readHead, readBase, loadMembers: () => members,
    runSuites: (files, options) => run(files.filter((file) => (readHead(file) ?? readBase(file)) !== null), options) });
  ask((files) => { for (const file of files) (WHOLE_TREE.has(file) ? left : joined).push(file); return []; });
  const rest = left.length === 0 ? "" : `left to the check before the pull request: ${left.join(", ")}`;
  if (joined.length === 0) return passed(rest);
  const verdict = withEditsCommitted(edits, (copy, moveTo, edited) => ask((all, options) => {
    const files = all.filter((file) => joined.includes(file));
    const run = (suites, words) => (suites.length === 0 ? [] : runSuites({ root: copy, files: suites, width: 2, ...options }, words));
    const failing = run(files, told);
    if (failing.length === 0) return [];
    // A suite the merge base already fails is main's to repair.
    moveTo(mergeBase);
    try {
      const inherited = new Set(run(failing.filter((file) => existsSync(join(copy, file))), toldByMain));
      return failing.filter((file) => !inherited.has(file));
    } finally {
      moveTo(edited);
    }
  }));
  if (verdict.violations.length > 0) return failed([...verdict.violations, ...told.filter((words) => !toldByMain.includes(words)), ...(verdict.unmeasured ? [`NOT MEASURED: ${verdict.unmeasured}`] : [])].join("\n"));
  return verdict.unmeasured === null ? passed([`${joined.length} census suite(s) run`, rest].filter(Boolean).join(", ")) : notMeasured(verdict.unmeasured);
}

function typecheck({ root, changed }) {
  if (!changed.some((path) => TYPED_RE.test(path))) return passed();
  const ran = spawnSync(process.execPath, ["scripts/typecheck.mjs"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (ran.status === 0) return passed();
  const text = `${ran.stdout ?? ""}${ran.stderr ?? ""}`.split("\n").filter((line) => line.trim() && !line.startsWith("{")).join("\n");
  return ran.status !== null && ran.status !== NOT_RUN && /\berror TS\d+:/.test(text) ? failed(text)
    : notMeasured(text || String(ran.error?.message ?? `exit ${ran.status ?? ran.signal}`));
}

/** Cheapest first. `needs` is the file that makes a check this repository's own. */
export const CHECKS = [
  { name: "census counts", needs: "scripts/census-precheck.mjs", run: censusCounts },
  { name: "source size", needs: "scripts/source-size-ratchet.mjs", run: sourceSize },
  { name: "coverage blanking", needs: "scripts/coverage-session-blanking-check.mjs", run: coverageBlanking },
  { name: "test tiers", needs: DEFAULT_MANIFEST_RELATIVE_PATH, run: tierManifest },
  { name: "test placement", needs: "scripts/test-placement", run: testPlacement },
  { name: "census suites", needs: "src/lib/ci-parity.ts", run: joinedCensusSuites },
  { name: "typecheck", needs: "scripts/typecheck.mjs", run: typecheck },
];

/** Every check's outcome over the saved edits at `root`. A check whose own file these edits took away has no verdict. */
export async function checkEdits({ root, base = "origin/main", checks = CHECKS }) {
  const edits = readEdits(root, base);
  const results = [];
  for (const { name, needs, run } of checks) {
    if (!existsSync(join(root, needs))) {
      if (edits.changed.some((path) => path === needs || path.startsWith(`${needs}/`))) results.push({ name, ...notMeasured(`${needs} is gone from your edits`) });
      continue;
    }
    try {
      results.push({ name, ...(await run(edits)) });
    } catch (error) {
      results.push({ name, ...notMeasured(String(error?.message ?? error)) });
    }
  }
  return { changed: edits.changed, results };
}

/** What the worker reads, and the exit code. */
export function report({ changed, results }, base = "origin/main") {
  const not = results.filter((result) => result.status !== "passed");
  if (results.length === 0) return { code: 2, lines: ["check-edits: NOT MEASURED: this repository has none of the checks"] };
  if (not.length === 0) {
    const notes = results.filter((result) => result.note).map((result) => `; ${result.note}`).join("");
    return { code: 0, lines: [`check-edits: OK, ${results.length} checks passed on ${changed.length} changed file(s) against ${base}${notes}`] };
  }
  return { code: not.some((result) => result.status === "failed") ? 1 : 2,
    lines: [`check-edits: ${not.length} of ${results.length} checks did not pass on ${changed.length} changed file(s) against ${base}`,
      ...not.flatMap((result) => [`== ${result.name}: ${result.status === "failed" ? "FAILED" : "NOT MEASURED, which is not a pass"}`, result.text])] };
}

export async function main(argv, { log = (line) => console.log(line), checks = CHECKS } = {}) {
  try {
    const { values } = parseArgs({ args: argv, options: { root: { type: "string", default: "." }, base: { type: "string", default: "origin/main" } } });
    const { code, lines } = report(await checkEdits({ root: resolve(values.root), base: values.base, checks }), values.base);
    for (const line of lines) log(line);
    return code;
  } catch (error) {
    log(`check-edits: NOT MEASURED, which is not a pass: ${String(error?.message ?? error)}`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The checks written in TypeScript import `.js` names of `.ts` files, which tsx resolves.
  register();
  process.exitCode = await main(process.argv.slice(2));
}
