/**
 * W1-T19753 — A RED MAIN IS NAMED AS MAIN'S, AND A PULL REQUEST'S OWN BREAK NEVER IS.
 *
 * ci-shard runs the fast tests a pull request's short coverage run leaves out. scripts/main-owns-red.mjs decides whether
 * a shard that failed twice failed on main's account. Each case below builds a real repository with a real merge commit,
 * takes the shard's output from the real retry wrapper, and lets the script run the real tests on main's tree.
 *
 * FALSIFIER: compare failing files instead of failing test names, and the "second failure in the same file" case passes a
 * pull request's own break.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

// @ts-expect-error -- plain .mjs script, no type declarations
import { judge, main, MAX_FILES, retryFailures } from "#scripts/main-owns-red.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Files = Record<string, string>;
type Spawned = { status: number | null; stdout: string; stderr: string; error?: Error };
type Run = (command: string, args: string[], options?: object) => Spawned;

/** One test file whose tests are named by their verdict; a name with a slash is nested inside a suite. */
function suite(verdicts: Record<string, boolean>): string {
  const lines = ['import { test } from "node:test";', 'import assert from "node:assert/strict";'];
  for (const [name, passes] of Object.entries(verdicts)) {
    const [outer, inner] = name.split("/");
    const body = `assert.equal(${passes}, true)`;
    lines.push(inner === undefined ? `test("${outer}", () => { ${body}; });` : `test("${outer}", async (t) => { await t.test("${inner}", () => { ${body}; }); });`);
  }
  return `${lines.join("\n")}\n`;
}

/** A checkout of the merge commit GitHub tests: main's files, then the pull request's own on top. */
function mergeUnderTest(onMain: Files, onPull: Files, { merge = true } = {}) {
  const repo = gitRepo({ kind: "main-owns-red", seedCommit: false });
  const root = realpathSync(repo.dir);
  const { git } = repo;
  const commit = (files: Files, message: string) => {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    }
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", message);
  };
  commit({ ".gitignore": "node_modules\n*.log\n", "package.json": '{"type":"module"}\n', "test/setup/tmp-hygiene.ts": "export {};\n", ...onMain }, "main");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  git("checkout", "--quiet", "-b", "pull");
  commit(onPull, "pull request");
  if (merge) {
    git("checkout", "--quiet", "main");
    git("merge", "--quiet", "--no-ff", "--no-edit", "pull");
  }
  const head = git("rev-parse", "HEAD");
  /** What the shard's log holds: the real wrapper around a real run of every test file. */
  const shard = () => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: "", RMD_TEST_FLAKE_LEDGER: join(root, "flakes.log"), GITHUB_STEP_SUMMARY: "" };
    delete env.NODE_TEST_CONTEXT;
    const files = [...new Set([...Object.keys(onMain), ...Object.keys(onPull)])].filter((path) => path.endsWith(".test.ts"));
    const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/test-with-retry.mjs"), process.execPath, "--test", "--import", "tsx", ...files],
      { cwd: root, encoding: "utf8", env });
    assert.notEqual(r.status, 0, "each case starts from a failed shard");
    return `${r.stdout}${r.stderr}`;
  };
  return { root, head, shard, at: () => git("rev-parse", "HEAD") };
}

/** A child of `node --test` that inherits its context reports to the parent instead of printing TAP. */
const run: Run = (command, args, options) => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: "" };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(command, args, { ...options, env, encoding: "utf8" }) as Spawned;
};
const ask = (repo: { root: string }, output: string, spawn: Run = run) => judge({ output, root: repo.root, run: spawn, log: () => {} });
const RED = suite({ "main is red here": false });

test("W1-T19753: a test that main's own tree fails twice is main's, and the checkout comes back", () => {
  const repo = mergeUnderTest({ "test/red.test.ts": RED, "test/ok.test.ts": suite({ fine: true }) }, { "src/x.ts": "export {};\n" });
  const verdict = ask(repo, repo.shard());
  assert.deepEqual([verdict.mains, verdict.files], [true, ["test/red.test.ts"]], verdict.reason);
  assert.equal(repo.at(), repo.head, "the shard's later steps read the merge commit again");
});

test("W1-T19753: a pull request's own break stays the pull request's, alone or beside main's", () => {
  const broken = { "test/own.test.ts": suite({ "the pull request broke this": false }) };
  const alone = mergeUnderTest({ "test/own.test.ts": suite({ "the pull request broke this": true }) }, broken);
  const first = ask(alone, alone.shard());
  assert.equal(first.mains, false);
  assert.match(first.reason, /does not fail: the pull request broke this/);
  assert.equal(alone.at(), alone.head);

  const beside = mergeUnderTest({ "test/red.test.ts": RED, "test/own.test.ts": suite({ "the pull request broke this": true }) }, broken);
  assert.equal(ask(beside, beside.shard()).mains, false, "one inherited failure never excuses another");
});

test("W1-T19753: a second failure in the same file or suite that main already fails is still the pull request's", () => {
  const flat = mergeUnderTest({ "test/red.test.ts": suite({ old: false, other: true }) }, { "test/red.test.ts": suite({ old: false, other: false }) });
  assert.match(ask(flat, flat.shard()).reason, /does not fail: other/);
  const nested = mergeUnderTest({ "test/red.test.ts": suite({ "outer/old": false }) }, { "test/red.test.ts": suite({ "outer/new": false }) });
  assert.match(ask(nested, nested.shard()).reason, /does not fail: new/);
});

test("W1-T19753: one flake on main does not excuse a failure", () => {
  const repo = mergeUnderTest({ "test/red.test.ts": RED }, { "src/x.ts": "export {};\n" });
  const output = repo.shard();
  let runs = 0;
  const flaky: Run = (command, args, options) => {
    if (command !== process.execPath) return run(command, args, options);
    runs += 1;
    return runs === 1 ? run(command, args, options) : { status: 0, stdout: "# tests 1\n# fail 0\n", stderr: "" };
  };
  assert.match(ask(repo, output, flaky).reason, /run 2 on main .* does not fail/);
  const hung: Run = (command, args, options) => (command === process.execPath ? { status: null, stdout: "", stderr: "", error: new Error("timed out") } : run(command, args, options));
  assert.match(ask(repo, output, hung).reason, /did not finish: timed out/);
  assert.equal(repo.at(), repo.head);
});

test("W1-T19753: what main cannot be asked about stays red", () => {
  const added = mergeUnderTest({}, { "test/new.test.ts": RED });
  assert.match(ask(added, added.shard()).reason, /main does not hold test\/new\.test\.ts/);
  const dependencies = mergeUnderTest({ "test/red.test.ts": RED }, { "package.json": '{"type":"module","version":"2.0.0"}\n' });
  assert.match(ask(dependencies, dependencies.shard()).reason, /changes the dependencies/);
  const linear = mergeUnderTest({ "test/red.test.ts": RED }, {}, { merge: false });
  assert.match(ask(linear, linear.shard()).reason, /not a merge into main/);
  const dirty = mergeUnderTest({ "test/red.test.ts": RED }, {});
  const output = dirty.shard();
  writeFileSync(join(dirty.root, "package.json"), "{}\n");
  assert.match(ask(dirty, output).reason, /changed files/);
  const broken: Run = () => ({ status: 128, stdout: "", stderr: "no such repository" });
  assert.match(ask(dirty, output, broken).reason, /could not finish: git rev-parse failed: no such repository/);
});

test("W1-T19753: a log that does not name every failure and its file is no evidence", () => {
  const root = "/repo";
  const failure = (n: number, name: string, file?: string) => `not ok ${n} - ${name}\n  ---\n${file === undefined ? "" : `  location: '${root}/${file}:1:1'\n`}  ...\n`;
  const log = (body: string, totals = "# tests 1\n# cancelled 0\n") => `first attempt\nFLAKE-RETRY-FILES: retrying 1 failed file(s) — test/a.test.ts\n${body}${totals}`;
  assert.deepEqual(retryFailures(log(failure(1, "a", "test/a.test.ts")), root)?.files, ["test/a.test.ts"]);
  for (const [why, text] of Object.entries({
    "no second attempt": failure(1, "a", "test/a.test.ts"),
    "a failure without its file": log(failure(1, "a", "test/a.test.ts") + failure(2, "b")),
    "no failure at all": log(""),
    "a cancelled test": log(failure(1, "a", "test/a.test.ts"), "# tests 1\n# cancelled 1\n"),
    "a run cut before its totals": log(failure(1, "a", "test/a.test.ts"), ""),
    "a test that wrote into the tree": `${log(failure(1, "a", "test/a.test.ts"))}TRACKED-TREE DIRT: 1\n`,
  })) assert.equal(retryFailures(text, root), undefined, why);
  const many = Array.from({ length: MAX_FILES + 1 }, (_, n) => failure(n + 1, `t${n}`, `test/t${n}.test.ts`)).join("");
  assert.match(judge({ output: log(many), root, run, log: () => {} }).reason, /21 files failed, more than 20/);
});

test("W1-T19753: the command answers by its exit code and says why", () => {
  const lines: string[] = [];
  const log = (line: string) => void lines.push(line);
  const dir = mkdtempSync(join(tmpdir(), "rmd-main-owns-red-cli-"));
  assert.equal(main(["--output", join(dir, "missing.log")], { log }), 1);
  assert.match(lines.at(-1) ?? "", /unreadable/);
  writeFileSync(join(dir, "shard.log"), "nothing failed\n");
  assert.equal(main(["--output", join(dir, "shard.log")], { log }), 1);
  assert.match(lines.at(-1) ?? "", /^main-owns-red: no — /);

  const repo = mergeUnderTest({ "test/red.test.ts": RED }, { "src/x.ts": "export {};\n" });
  writeFileSync(join(repo.root, "shard.log"), repo.shard());
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: "" };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/main-owns-red.mjs"), "--output", "shard.log"], { cwd: repo.root, encoding: "utf8", env });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /main-owns-red: yes — main \([0-9a-f]{9}\) fails the same tests without this pull request: test\/red\.test\.ts\n$/);
});
