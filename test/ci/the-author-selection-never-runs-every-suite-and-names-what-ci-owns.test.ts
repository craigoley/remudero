import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { affectedSelectionOrFull, buildReadMap, readAffectedSuitesInput, type AffectedSelection } from "#src/lib/affected-suites.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type MainFailures = { suites: Record<string, number>; runs: number; reason?: string };
type Deps = {
  root: string; select?: (changed: string[], range: string) => AffectedSelection; host?: () => unknown; spawn?: typeof spawnSync;
  fetchReadMap?: (request: { root: string }) => { path?: string; problem?: string }; readMainFailures?: (request: { root: string }) => MainFailures;
};
type Partial = { setAside: string[]; suites: string[]; unavailable?: string[]; tiers: Record<string, string[]> };
// @ts-expect-error The script is outside the repository's TypeScript project.
const author = (await import("#scripts/preflight-author.mjs")) as {
  main: (argv: string[], deps: Deps) => number;
  OVER_CAPACITY_EXIT: number;
  AUTHOR_WALL_SHARE: number;
  SELECTOR_INPUT_UNREADABLE: string;
  MAIN_RECENT_FAILURES_BOUND_MS: number;
  fullFallbackPartialSet: (opts: { root: string; changed: string[]; suites: string[]; fullRun: boolean; range: string; reasons?: string[];
    unreadable?: string; mainFailures?: string[]; select: (changed: string[], range: string) => AffectedSelection;
    readInput?: (files: string[]) => { files: Map<string, string> } }) => Partial;
  readMainRecentFailures: (opts: { root: string; spawn?: (...args: unknown[]) => unknown; boundMs?: number; runs?: number }) => MainFailures;
  mainRecentFailures: (opts: { root: string; testRunner?: boolean; read?: (request: { root: string }) => MainFailures }) => MainFailures;
};
// @ts-expect-error The script is outside the repository's TypeScript project.
const ciSelector = (await import("#scripts/select-affected-suites.mjs")) as { main: (argv: string[], deps: { root: string; summaryPath?: string }) => number };

const ROOT_FILE = "Dockerfile";
const DEPLOY = "deploy/acr-login.sh";
const HOOK = "hooks/pre-push";
const CHANGED = "test/changed.test.ts", MODELLED = "test/modelled.test.ts", NAMES_DEPLOY = "test/names-deploy.test.ts";
const VIA_HELPER = "test/via-helper.test.ts", READS_DEPLOY = "test/reads-deploy.test.ts", NAMES_HOOK = "test/names-hook.test.ts";
const FAILED_ON_MAIN = "test/failed-on-main.test.ts";
const DECOYS = ["test/decoy-one.test.ts", "test/decoy-two.test.ts"];
const ALL = [CHANGED, MODELLED, NAMES_DEPLOY, VIA_HELPER, READS_DEPLOY, NAMES_HOOK, FAILED_ON_MAIN, ...DECOYS].sort();
const MAIN_RED: MainFailures = { suites: { [FAILED_ON_MAIN]: 2, "test/deleted-since.test.ts": 1 }, runs: 10 };

const suite = (name: string, head = "") => `import { test } from 'node:test';${head} test('${name}', () => {});\n`;
/** A specifier built from segments, so this file holds no relative import of its own. */
const spec = (...segments: string[]) => segments.join("/");

/** Nine trivial suites, each reaching the change one way, and two the change never reaches. The head commit changes
 *  `changes` (by default the root Dockerfile, a deploy script, a src leaf and one test). */
function fixture(t: TestContext, changes: string[] = [ROOT_FILE, DEPLOY, "src/leaf.ts", CHANGED], manifest: Record<string, number> = {}) {
  const repo = gitRepo({ kind: "bounded-fallback", seedCommit: false, scope: t });
  const root = repo.dir;
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write(".nvmrc", process.versions.node + "\n");
  write(".gitignore", "coverage\nnode_modules\n");
  write("package-lock.json", readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  write("scripts/test-duration-reporter.mjs", readFileSync(join(REPO_ROOT, "scripts/test-duration-reporter.mjs"), "utf8"));
  write("scripts/test-tier-manifest.json", JSON.stringify({ version: 1, thresholdMs: 10_000,
    files: { ...Object.fromEntries(ALL.map((s) => [s, 1500])), ...manifest } }));
  write("scripts/diff-class.mjs", "// No census readers in this fixture.\n");
  write("scripts/census-precheck.mjs", "console.log('fixture census passed');\n");
  write("test/setup/tmp-hygiene.ts", "export {};\n");
  write("src/run-task.ts", "console.log('fixture static preflight passed');\n");
  write("src/leaf.ts", "export const leaf = 1;\n");
  write(ROOT_FILE, "FROM node\n");
  write(DEPLOY, "#!/bin/sh\necho login\n");
  write(HOOK, "#!/bin/sh\nexit 0\n");
  write("test/helpers/deploy-path.ts", `export const script = "${DEPLOY}";\n`);
  for (const file of [CHANGED, READS_DEPLOY, FAILED_ON_MAIN, ...DECOYS]) write(file, suite(file));
  write(MODELLED, suite(MODELLED, ` import { leaf } from '${spec("..", "src", "leaf.js")}'; void leaf;`));
  write(NAMES_DEPLOY, suite(NAMES_DEPLOY, ` const script = '${DEPLOY}'; void script;`));
  write(VIA_HELPER, suite(VIA_HELPER, ` import { script } from '${spec(".", "helpers", "deploy-path.js")}'; void script;`));
  write(NAMES_HOOK, suite(NAMES_HOOK, ` const hook = '${HOOK}'; void hook;`));
  repo.git("add", "."); repo.git("commit", "-m", "test: bounded-fallback baseline");
  repo.git("remote", "add", "origin", root);
  const base = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-b", "run-unfiled-bounded-fallback");
  for (const path of changes) {
    if (path === CHANGED) write(CHANGED, suite("changed again"));
    else if (path === "src/leaf.ts") write(path, "export const leaf = 2;\n");
    else write(path, `${readFileSync(join(root, path), "utf8")}# changed\n`);
  }
  repo.git("add", "."); repo.git("commit", "-m", "fix: bounded-fallback head");
  const mapPath = join(ownedFixtureDir(t, "bounded-read-map").dir, "read-map.json");
  writeFileSync(mapPath, JSON.stringify(buildReadMap(ALL.map((s) => ({ suite: s, reads: s === READS_DEPLOY ? [DEPLOY] : [],
    listed: [], unknownDescriptors: false })), { sha: base })));
  return { root, base, mapPath, receipt: () => JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8")) };
}

function run(t: TestContext, argv: string[], deps: Deps) {
  const logged = t.mock.method(console, "log", () => {});
  const status = author.main(argv, deps);
  const lines = logged.mock.calls.map((call) => call.arguments.join(" "));
  logged.mock.restore();
  return { status, lines };
}

/** A real spawn that records every argv, so the suites each test run was given can be read back. */
function recordingSpawn() {
  const calls: string[][] = [];
  const spawn = ((file: string, args: string[], opts: object) => {
    calls.push([file, ...args]);
    return spawnSync(file, args, opts as never);
  }) as unknown as typeof spawnSync;
  return { spawn, testRuns: () => calls.filter((argv) => argv.includes("--test")).map((argv) => argv.filter((arg) => /^test\/.*\.test\.ts$/.test(arg))) };
}

const host = () => ({ cores: 8, load1: 7, headroomBytes: 600 * 1024 ** 2 });

test("W1-T12507 criterion 1: an unmodelled path is a bounded-fallback of the changed tests, each set-aside path's readers, the modelled rest and main's recent failures", (t) => {
  const f = fixture(t);
  const { status, lines } = run(t, ["--dry-run"], { root: f.root, fetchReadMap: () => ({ path: f.mapPath }), readMainFailures: () => MAIN_RED });
  const receipt = f.receipt();
  assert.equal(status, 0, receipt.error);
  assert.equal(receipt.selection, "bounded-fallback");
  assert.match(receipt.reasons[0], /^full run: Dockerfile is outside what the selector models/, "the real selector answered a full run");
  assert.deepEqual(receipt.bounded.setAside, [ROOT_FILE, DEPLOY]);
  assert.deepEqual(receipt.bounded.tiers, {
    changed: [CHANGED],
    // Named in its text, named by a helper it imports, and (the read map is usable) recorded reading it.
    setAsideReaders: [NAMES_DEPLOY, READS_DEPLOY, VIA_HELPER],
    // The selector's own answer for the rest, which names the changed test too.
    modelled: [CHANGED, MODELLED],
    // A failure on main for a suite this checkout no longer holds is not selected.
    mainRecentFailures: [FAILED_ON_MAIN],
  });
  assert.deepEqual(receipt.suites, [CHANGED, FAILED_ON_MAIN, MODELLED, NAMES_DEPLOY, READS_DEPLOY, VIA_HELPER]);
  for (const decoy of [...DECOYS, NAMES_HOOK]) assert.ok(!receipt.suites.includes(decoy), `${decoy} is CI's`);
  assert.ok(receipt.suites.length < ALL.length, "no run lists every test file");
  assert.ok(lines.includes(`author selection: bounded-fallback, 6 suite(s) (floor full, narrow none); head=${receipt.headSha}, base=${receipt.baseSha}`), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("full-fallback,")), "the selection is never full-fallback");
});

test("W1-T12507 criterion 2: a selector input that cannot be read gives the same bounded set over what could be read, and names what could not", (t) => {
  const f = fixture(t, [HOOK, "src/leaf.ts", CHANGED]);
  const selected: string[][] = [];
  // The shared selector's own catch answers: its input read fails the way a failed `git ls-files` would.
  const select = (changed: string[]) => {
    selected.push(changed);
    return affectedSelectionOrFull(changed, () => { throw new Error("git ls-files exploded"); });
  };
  const { status, lines } = run(t, ["--dry-run"], { root: f.root, select, readMainFailures: () => MAIN_RED });
  const receipt = f.receipt();
  assert.equal(status, 0, receipt.error);
  assert.equal(receipt.selection, "bounded-fallback");
  assert.equal(receipt.reasons[0], `${author.SELECTOR_INPUT_UNREADABLE}git ls-files exploded`);
  assert.equal(receipt.bounded.cause, "unreadable-input");
  // The selector modelled none of the change: every changed path that is not a suite is set aside, and its readers run.
  assert.deepEqual(receipt.bounded.setAside, [HOOK, "src/leaf.ts"]);
  assert.deepEqual(receipt.suites, [CHANGED, FAILED_ON_MAIN, MODELLED, NAMES_HOOK]);
  assert.deepEqual(receipt.bounded.unreadable, ["selector input could not be read: git ls-files exploded"]);
  assert.ok(lines.includes("bounded-fallback set: selector input could not be read: git ls-files exploded"), lines.join("\n"));
  assert.equal(selected.length, 1, "the unreadable selector is not asked again for the rest");

  // Each part that cannot be read is named beside it; what could be read still runs.
  const partial = author.fullFallbackPartialSet({ root: f.root, changed: [HOOK, CHANGED], suites: ALL, fullRun: true, range: "a...b",
    reasons: receipt.reasons, unreadable: "git ls-files exploded", mainFailures: [FAILED_ON_MAIN],
    readInput: () => { throw new Error("listing exploded"); }, select: () => assert.fail("not asked") });
  assert.deepEqual(partial.suites, [CHANGED, FAILED_ON_MAIN]);
  assert.deepEqual(partial.unavailable, ["selector input could not be read: git ls-files exploded",
    "set-aside readers could not be read: listing exploded"]);
});

test("W1-T12507 criterion 3: the bounded set runs within the author budget in reach order, and the receipt and one console line name what CI owns", (t) => {
  const huge = 10 * 60 * 60_000;
  const f = fixture(t, undefined, { [MODELLED]: huge });
  const { spawn, testRuns } = recordingSpawn();
  const { status, lines } = run(t, [], { root: f.root, host, spawn, fetchReadMap: () => ({ path: f.mapPath }), readMainFailures: () => MAIN_RED });
  const receipt = f.receipt();
  assert.equal(status, author.OVER_CAPACITY_EXIT, JSON.stringify(receipt.error ?? receipt.steps));
  assert.equal(receipt.selectedArm, "bounded-fallback");
  assert.equal(receipt.verdict, "over-capacity");
  assert.equal(receipt.capacity.wallShare, author.AUTHOR_WALL_SHARE, "priced against the author wall share");
  assert.equal(receipt.capacity.budgetSource, "legacy-wall-share");
  // The modelled suite the budget cannot carry is CI's; changed, main-red and reader suites fit and run.
  const ran = [CHANGED, FAILED_ON_MAIN, NAMES_DEPLOY, READS_DEPLOY, VIA_HELPER];
  assert.deepEqual(receipt.partial.ran, ran);
  assert.deepEqual(receipt.tiered.skipped, [MODELLED]);
  assert.deepEqual(testRuns(), [ran], "the only test run is the fitted bounded set");
  assert.deepEqual(receipt.ciOwns, { paths: [ROOT_FILE, DEPLOY], suitesLeft: ALL.length - ran.length });
  const owned = lines.filter((line) => line.startsWith("ci owns: "));
  assert.deepEqual(owned, [`ci owns: ${ROOT_FILE}, ${DEPLOY} and the ${ALL.length - ran.length} suite(s) this run did not run`]);
  assert.equal(receipt.pushEligible, true, "a bounded run is judged as an over-capacity run: green and measured, it may push");
});

test("W1-T12507 criterion 4: unreadable main failures are named and left out, and a bounded set empty after every arm refuses", (t) => {
  const f = fixture(t);
  const reason = "main's recent failures could not be read after 0 run(s): HTTP 401";
  run(t, ["--dry-run"], { root: f.root, readMainFailures: () => ({ suites: {}, runs: 0, reason }) });
  const unread = f.receipt();
  assert.equal(unread.selection, "bounded-fallback");
  assert.deepEqual(unread.mainRecentFailures, { runs: 0, listed: 0, reason });
  assert.ok(unread.bounded.unreadable.includes(reason), JSON.stringify(unread.bounded));
  assert.equal(unread.bounded.tiers.mainRecentFailures, undefined);
  assert.ok(!unread.suites.includes(FAILED_ON_MAIN));
  assert.ok(unread.suites.includes(CHANGED), "the rest of the bounded set is still built");

  // Off the test runner the default reads GitHub; under it, it names why it did not.
  assert.deepEqual(author.mainRecentFailures({ root: f.root, testRunner: false, read: () => MAIN_RED }), MAIN_RED);
  assert.match(author.mainRecentFailures({ root: f.root }).reason!, /off under the test runner/);

  // Nothing imports, names or reads the Dockerfile, and main is green: no suite runs, and the run cannot pass.
  const empty = fixture(t, [ROOT_FILE]);
  const { status, lines } = run(t, [], { root: empty.root, host, readMainFailures: () => ({ suites: {}, runs: 10 }) });
  const refused = empty.receipt();
  assert.equal(status, author.OVER_CAPACITY_EXIT);
  assert.deepEqual(refused.suites, []);
  assert.ok(refused.reasons.includes("empty bounded set: refusing a zero-test green"), refused.reasons);
  assert.equal(refused.verdict, "over-capacity");
  assert.equal(refused.pushEligible, false);
  assert.ok(!refused.steps.some((step: { name: string }) => step.name.startsWith("affected-tests")), "no suite step starts");
  assert.deepEqual(refused.ciOwns, { paths: [ROOT_FILE], suitesLeft: ALL.length });
  assert.ok(lines.includes(`ci owns: ${ROOT_FILE} and the ${ALL.length} suite(s) this run did not run`), lines.join("\n"));
});

test("W1-T12507 criterion 4: main's recent failures are read from its failed CI shard logs, inside one bound", (t) => {
  const dir = ownedFixtureDir(t, "main-failures").dir;
  const replies: Record<string, string> = {
    runs: JSON.stringify([{ id: 1, status: "completed", conclusion: "failure" }, { id: 2, status: "in_progress", conclusion: null },
      { id: 3, status: "completed", conclusion: "cancelled" }, { id: 4, status: "completed", conclusion: "success" },
      { id: 5, status: "completed", conclusion: "failure" }]),
    "runs/1/jobs": JSON.stringify([{ id: 11, name: "ci-shard (1/8)", conclusion: "failure" }, { id: 12, name: "lint", conclusion: "failure" },
      { id: 13, name: "test-slow-shard (1/2)", conclusion: "failure" }]),
    "runs/5/jobs": JSON.stringify([{ id: 51, name: "ci-shard (3/8)", conclusion: "failure" }]),
    "jobs/11/logs": `2026-12-01T00:00:00Z FLAKE-RETRY-FILES: retrying 2 failed file(s) — ${FAILED_ON_MAIN}, test/a.test.ts\n`,
    "jobs/13/logs": "FLAKE-RETRY-FILES: retrying 1 failed file(s) uninstrumented — test/slow.test.ts\n",
    "jobs/51/logs": `FLAKE-RETRY-FILES: retrying 1 failed file(s) — ${FAILED_ON_MAIN}\n`,
  };
  const asked: string[] = [];
  const spawn = (file: string, args: string[]) => {
    if (file === "git") return { status: 0, stdout: "git@github.com:acme/widgets.git\n" };
    const gh = (JSON.parse(args.at(-1)!) as { args: string[] }).args;
    asked.push(gh[1]!);
    const key = Object.keys(replies).find((k) => gh[1]!.includes(`/${k}`) && (k !== "runs" || gh[1]!.includes("workflows/ci.yml/runs")));
    return key === undefined ? { status: 1, stderr: `no reply for ${gh[1]}` } : { status: 0, stdout: replies[key] };
  };
  const read = author.readMainRecentFailures({ root: dir, spawn: spawn as never });
  assert.deepEqual(read, { suites: { [FAILED_ON_MAIN]: 2, "test/a.test.ts": 1, "test/slow.test.ts": 1 }, runs: 3 });
  assert.match(asked[0]!, /^repos\/acme\/widgets\/actions\/workflows\/ci\.yml\/runs\?branch=main&event=push/);
  assert.ok(!asked.some((path) => path.includes("jobs/12/")), "a failed non-test job's log is not read");
  assert.equal(author.MAIN_RECENT_FAILURES_BOUND_MS, 30_000);

  // A read that fails part-way keeps what the runs before it gave, and names why.
  delete replies["runs/5/jobs"];
  const part = author.readMainRecentFailures({ root: dir, spawn: spawn as never });
  assert.deepEqual(part.suites, { [FAILED_ON_MAIN]: 1, "test/a.test.ts": 1, "test/slow.test.ts": 1 });
  assert.match(part.reason!, /^main's recent failures could not be read after 2 run\(s\): no reply for .*runs\/5\/jobs/);
  assert.match(author.readMainRecentFailures({ root: dir, spawn: spawn as never, boundMs: 1 }).reason!, /its 1 ms bound passed$/);
  // The real git: a checkout whose origin is no GitHub repository has nothing to read.
  assert.match(author.readMainRecentFailures({ root: dir }).reason!, /origin names no GitHub repository$/);
});

test("W1-T12507 criterion 5: invariant:ci-keeps-the-full-run, the shared selector still answers a full run and only the author bounds it", (t) => {
  const f = fixture(t, [ROOT_FILE]);
  const shared = affectedSelectionOrFull([ROOT_FILE], () => readAffectedSuitesInput(f.root, [ROOT_FILE]));
  assert.equal(shared.fullRun, true);
  assert.match(shared.reasons[0]!, /^full run: Dockerfile is outside what the selector models/);
  const unread = affectedSelectionOrFull([ROOT_FILE], () => { throw new Error("unreadable"); });
  assert.equal(unread.fullRun, true);
  assert.deepEqual(unread.reasons, [`${author.SELECTOR_INPUT_UNREADABLE}unreadable`], "the author reads the catch's own reason");

  // ci.yml's selector script: still every suite for the same change.
  const list = join(ownedFixtureDir(t, "ci-selector").dir, "changed.txt");
  writeFileSync(list, `${ROOT_FILE}\n`);
  const logged = t.mock.method(console, "log", () => {});
  assert.equal(ciSelector.main(["--changed-files", list, "--base", f.base], { root: f.root, summaryPath: undefined }), 0);
  const output = logged.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  logged.mock.restore();
  assert.match(output, /would run FULL of the suite for 1 changed file/);

  // The author entry alone bounds it.
  run(t, ["--dry-run"], { root: f.root, readMainFailures: () => ({ suites: {}, runs: 10 }) });
  assert.equal(f.receipt().selection, "bounded-fallback");
});
