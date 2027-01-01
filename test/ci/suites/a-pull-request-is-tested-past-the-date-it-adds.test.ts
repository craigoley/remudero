/**
 * W1-T19930 — A PULL REQUEST IS TESTED PAST THE DATE IT ADDS.
 *
 * Main turned red at 2026-12-29T00:00Z with no merge: #25210 had added a start 79 minutes ahead, and two tests held only
 * until then. ci-shard now asks scripts/date-ahead.mjs for such a date and runs the fast tests once more, just past it. The
 * cases below run the two real step bodies of ci.yml over a real merge commit, with the real scripts and a real test run.
 *
 * FALSIFIER: take `...clockShiftArgs(env)` out of the retry in scripts/test-with-retry.mjs. The retry then runs at today's
 * time, passes, and the shard calls the break a flake.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";

// @ts-expect-error -- plain .mjs script, no type declarations
import { datesAhead, main, PAST_MS, shiftDaysPast } from "#scripts/date-ahead.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Step = { id?: string; name?: string; if?: string; env?: Record<string, string>; run?: string };
type Found = { at: number; text: string; file: string; line: number };
const DAY_MS = 86_400_000;
const steps = (parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: Step[] }> }).jobs.ci!.steps;
const step = (what: string, is: (s: Step) => boolean): Step => {
  const found = steps.filter(is);
  assert.equal(found.length, 1, `ci.yml holds one step that ${what}`);
  return found[0]!;
};
const admission = step("admits", (s) => s.id === "admission");
const secondRun = step("runs past the date", (s) => (s.run ?? "").includes('--shift-past "$DATE_AHEAD"'));
const datedTests = step("runs a test past its own date", (s) => (s.env ?? {}).DATED_TESTS !== undefined);

const HOLDS_UNTIL = (iso: string) => `import { test } from "node:test";
import assert from "node:assert/strict";
test("nothing has begun", () => { assert.ok(Date.now() < Date.parse("${iso}")); });
`;
const HOLDS = `import { test } from "node:test";
test("holds at any time", () => {});
`;

/** The merge commit GitHub tests, in a checkout whose scripts are this repository's own. */
function checkout(t: TestContext, onMain: Record<string, string>, onPull: Record<string, string>) {
  const repo = gitRepo({ kind: "date-ahead", seedCommit: false, scope: t });
  const root = realpathSync(repo.dir);
  const { git } = repo;
  const commit = (files: Record<string, string>, message: string) => {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    git("add", "-A");
    git("commit", "--quiet", "-m", message);
  };
  // The stand-in for the isolation preload sets the mark that clock-shift.mjs asks for.
  commit({ ".gitignore": "node_modules\nscripts\ntmp\n*.log\n*.txt\n", "package.json": '{"type":"module"}\n', "src/other.ts": "export {};\n",
    "test/setup/tmp-hygiene.ts": 'process.env.RMD_TEST_LIVE_DENY_ROOT ??= "/none";\nexport {};\n', ...onMain }, "main");
  for (const dir of ["node_modules", "scripts"]) symlinkSync(join(REPO_ROOT, dir), join(root, dir));
  git("checkout", "--quiet", "-b", "pull");
  commit(onPull, "pull request");
  git("checkout", "--quiet", "main");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "--quiet", "--detach");
  git("merge", "--quiet", "--no-ff", "--no-edit", "pull");
  return root;
}

/** Runs one step body the way Actions does, for shard 1. `git fetch` and `ls-remote` answer nothing: there is no remote. */
function runStep(root: string, body: Step, outputs: Record<string, string> = {}) {
  const tmp = join(root, "tmp");
  mkdirSync(join(tmp, "bin"), { recursive: true });
  const git = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(tmp, "bin", "git"), `#!/bin/sh\ncase "$1" in fetch|ls-remote) exit 0 ;; esac\nexec '${git}' "$@"\n`, { mode: 0o755 });
  const fill = (text: string) => text.replace(/\$\{\{ (.+?) \}\}/g, (_, name: string) =>
    name === "matrix.shard" ? "1" : name === "runner.temp" ? tmp : outputs[/^steps\.admission\.outputs\.(\w+)$/.exec(name)?.[1] ?? ""] ?? assert.fail(`no value for ${name}`));
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(tmp, "bin")}:${dirname(process.execPath)}:${process.env.PATH}`, NODE_V8_COVERAGE: "",
    GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main", GITHUB_OUTPUT: join(tmp, "output"), GITHUB_STEP_SUMMARY: join(tmp, "summary"),
    RMD_TEST_FLAKE_LEDGER: join(tmp, "flakes") };
  // This file names coming dates itself, so it runs past one too: the steps below start from the real time all the same.
  for (const name of ["NODE_TEST_CONTEXT", "FK_SHIFT_DAYS", "NODE_OPTIONS"]) delete env[name];
  for (const [key, value] of Object.entries(body.env ?? {})) env[key] = fill(String(value));
  // By full path: two of these scripts don't start when they are reached through the link.
  const script = fill(body.run!).replaceAll("node scripts/", `node ${REPO_ROOT}/scripts/`);
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], { cwd: root, encoding: "utf8", env });
  const written = existsSync(join(tmp, "output")) ? readFileSync(join(tmp, "output"), "utf8") : "";
  return { status: r.status, text: `${r.stdout}${r.stderr}`, outputs: Object.fromEntries(written.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) };
}

const inTwoDays = () => new Date(Date.now() + 2 * DAY_MS).toISOString();
const trial = (iso: string) => `export const TRIAL = { from: "${iso}", days: 28 };\n`;

/** Both steps in turn: what admission finds, then the run past it. */
function shard(root: string) {
  const admitted = runStep(root, admission);
  assert.equal(admitted.status, 0, admitted.text);
  assert.equal(secondRun.if, "${{ steps.admission.outputs.date_ahead != '' }}");
  if (admitted.outputs.date_ahead === undefined) return { admitted, second: undefined };
  return { admitted, second: runStep(root, secondRun, admitted.outputs) };
}

/** What admission finds in the test files, then the run of each, past its last date. */
function ownDates(root: string) {
  const admitted = runStep(root, admission);
  assert.equal(admitted.status, 0, admitted.text);
  assert.equal(datedTests.if, "${{ steps.admission.outputs.dated_tests != '' }}");
  const found = admitted.outputs.dated_tests;
  return { admitted, found, run: found === undefined ? undefined : runStep(root, datedTests, admitted.outputs) };
}

test("W1-T19930: a test that holds only until a date the pull request adds fails the shard before the merge", (t) => {
  const from = inTwoDays();
  const { admitted, second } = shard(checkout(t, { "test/trial.test.ts": HOLDS }, { "src/trial.ts": trial(from), "test/trial.test.ts": HOLDS_UNTIL(from) }));
  assert.deepEqual([admitted.outputs.date_ahead, admitted.outputs.setup, admitted.outputs.browser], [from, "true", "true"]);
  assert.notEqual(second!.status, 0, second!.text);
  assert.match(second!.text, /::error::These tests pass today and fail just past /);
  assert.doesNotMatch(second!.text, /flake survived/i, "the retry has the shifted clock too");
});

test("W1-T19930: a date that breaks no test passes, and what main fails at the same time is reported as main's", (t) => {
  const from = inTwoDays();
  const harmless = shard(checkout(t, { "test/trial.test.ts": HOLDS }, { "src/trial.ts": trial(from) })).second!;
  assert.equal(harmless.status, 0, harmless.text);
  assert.doesNotMatch(harmless.text, /::warning::|::error::/);

  const mains = shard(checkout(t, { "test/old.test.ts": HOLDS_UNTIL(from) }, { "src/trial.ts": trial(from) })).second!;
  assert.equal(mains.status, 0, mains.text);
  assert.match(mains.text, /::warning::.*main \(\w+\) fails the same tests without this pull request/);
});

test("W1-T19930: a pull request that adds no date still to come gets no second run", (t) => {
  const { admitted, second } = shard(checkout(t, { "src/trial.ts": trial(inTwoDays()) }, { "src/other.ts": `export const SINCE = "2026-01-02";\n` }));
  assert.equal(second, undefined);
  assert.deepEqual([admitted.outputs.date_ahead, admitted.text.includes("::warning::")], [undefined, false]);
});

test("W1-T19930: only a new date in code under src/ counts, and the soonest one is looked past", () => {
  const now = Date.parse("2026-12-28T22:41:13Z");
  const head = [
    'export const A = "2027-01-15T21:05:00Z"; // until 2026-12-30',
    "// 2026-12-29T00:00:00Z is when it began",
    'export const B = Date.parse("2026-12-29T00:00:00.000Z");',
    'export const C = "2026-12-28"; export const D = "2099-01-01"; export const E = "2027-01-03T09:00";',
    'export const MOVED = "2026-12-31";',
  ];
  const diff = `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,5 @@\n-const MOVED = "2026-12-31";\n${head.map((l) => `+${l}`).join("\n")}\n`;
  const found = datesAhead(diff, () => `${head.join("\n")}\n`, now) as Found[];
  assert.deepEqual(found.map((f) => [f.text, f.line]), [["2026-12-29T00:00:00.000Z", 3], ["2027-01-03T09:00", 4], ["2027-01-15T21:05:00Z", 1]]);
  assert.equal(found[1]!.at, Date.parse("2027-01-03T09:00:00Z"), "a time without a zone is UTC");
  assert.ok(Math.abs(now + Number(shiftDaysPast(found[0]!.at, now)) * DAY_MS - (found[0]!.at + PAST_MS)) < 1000);
  assert.deepEqual(datesAhead(diff.replaceAll("src/a.ts", "src/a.md"), () => assert.fail("not read"), now), []);

  const said: string[] = [];
  const deps = { now, print: (s: string) => said.push(`out ${s}`), log: (s: string) => said.push(s) };
  const run = (_: string, args: string[]) => ({ status: 0, stdout: args.includes("diff") ? diff : head.join("\n"), stderr: "" });
  assert.equal(main(["--base", "origin/main"], { ...deps, run }), 0);
  assert.deepEqual(said.slice(1), ["date-ahead: NOT looked past: 2027-01-03T09:00 (src/a.ts:4)", "date-ahead: NOT looked past: 2027-01-15T21:05:00Z (src/a.ts:1)",
    "out 2026-12-29T00:00:00.000Z"]);
  said.length = 0;
  assert.equal(main(["--base", "origin/main"], { ...deps, run: () => ({ status: 0, stdout: "", stderr: "" }) }), 0);
  assert.deepEqual(said, ["date-ahead: this change adds no date to src/ that has yet to come"]);
  said.length = 0;
  assert.equal(main(["--shift-past", "2026-12-29T00:00:00.000Z"], deps), 0);
  assert.deepEqual(said, [`out ${shiftDaysPast(found[0]!.at, now)}`]);
  said.length = 0;
  assert.equal(main(["--base", "gone"], { ...deps, run: () => ({ status: 128, stdout: "", stderr: "no such ref" }) }), 1);
  assert.equal(main(["--shift-past", "soon"], deps), 1);
  assert.ok(said.every((line) => !line.startsWith("out ")), "a doubt names no date");
});

test("W1-T20500: a test that holds only until a date written in it fails the first shard before the merge", (t) => {
  const first = inTwoDays();
  const last = new Date(Date.parse(first) + 30 * DAY_MS).toISOString();
  const { admitted, found, run } = ownDates(checkout(t, {}, {
    "test/sign-in.test.ts": `${HOLDS_UNTIL(first)}export const LATER = "${last}";\n`, "test/harmless.test.ts": `${HOLDS}export const T0 = "${first}";\n` }));
  assert.equal(found, `test/harmless.test.ts=${first} test/sign-in.test.ts=${last}`, "each file, with its own last date");
  assert.deepEqual([admitted.outputs.date_ahead, admitted.outputs.setup, admitted.outputs.browser], [undefined, "true", "true"]);
  assert.notEqual(run!.status, 0, run!.text);
  assert.match(run!.text, /::error::test\/sign-in\.test\.ts fails just past /);
  assert.doesNotMatch(run!.text, /::error::test\/harmless/);
  assert.doesNotMatch(run!.text, /flake survived/i, "the retry has the shifted clock too");
});

test("W1-T20500: a dated test that holds passes, and one that main fails at the same time is reported as main's", (t) => {
  const from = inTwoDays();
  const dated = `export const T0 = "${new Date(Date.parse(from) + DAY_MS).toISOString()}";\n`;
  const { run } = ownDates(checkout(t, { "test/old.test.ts": HOLDS_UNTIL(from) },
    { "test/old.test.ts": `${HOLDS_UNTIL(from)}${dated}`, "test/harmless.test.ts": `${HOLDS}${dated}` }));
  assert.equal(run!.status, 0, run!.text);
  assert.match(run!.text, /::warning::test\/old\.test\.ts.*main \(\w+\) fails the same tests without this pull request/);
  assert.doesNotMatch(run!.text, /::error::/);
});

test("W1-T20500: a pull request that adds no date still to come to a test gets no such run", (t) => {
  const { admitted, found } = ownDates(checkout(t, {}, { "test/old.test.ts": `${HOLDS}export const SINCE = "2026-01-02"; // 2099-01-01\n` }));
  assert.deepEqual([found, admitted.text.includes("::warning::")], [undefined, false]);
});

test("W1-T20500: only a plain test file's name reaches the shell, with the last date the change adds to it", () => {
  const now = Date.parse("2026-12-29T04:04:00Z");
  const body = 'const T0 = "2027-01-01T00:00:00Z";\nconst END = "2027-01-28";\n';
  const of = (file: string) => `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,2 @@\n${body.trim().split("\n").map((l) => `+${l}`).join("\n")}\n`;
  const diff = ["test/a.test.ts", "test/b.test.ts", "test/c$(x).test.ts", "test/helpers/h.ts"].map(of).join("");
  const out: string[] = [];
  const asked: string[] = [];
  const run = (_: string, args: string[]) => { asked.push(args.at(-1)!); return { status: 0, stdout: args.includes("diff") ? diff : body, stderr: "" }; };
  const deps = { now, print: (s: string) => out.push(s), log: () => {} };
  assert.equal(main(["--tests", "--base", "origin/main"], { ...deps, run }), 0);
  assert.deepEqual(out, ["test/a.test.ts=2027-01-28T00:00:00.000Z test/b.test.ts=2027-01-28T00:00:00.000Z"]);
  assert.equal(asked[0], "test", "the diff is read under test/");
  out.length = 0;
  assert.equal(main(["--tests", "--base", "origin/main"], { ...deps, run: () => ({ status: 0, stdout: "", stderr: "" }) }), 0);
  assert.deepEqual(out, []);
});
