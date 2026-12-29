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
const secondRun = step("runs past the date", (s) => (s.run ?? "").includes("--shift-past"));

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
  delete env.NODE_TEST_CONTEXT;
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
