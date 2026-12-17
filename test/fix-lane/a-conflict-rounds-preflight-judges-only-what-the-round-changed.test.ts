// W1-T17260 — a conflict round's commit is a merge of main, so its start-to-head diff also holds every file main landed
// meanwhile. The commit preflight ran main's suites first and spent its whole budget there: 7 of 2,761 selected suites on
// core #22130, 12 of 1,989 on #22189, 56 of 1,994 on #22327, about 30 min each while the pull request stayed in conflict.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import * as fix from "#src/cli/commands/fix.js";
import { branch, passingTitle, runRound, sibling, source } from "#test/helpers/fix-preflight-round.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const ownTest = "test/fix-lane/the-pull-requests-own.test.ts";
const mainSource = "src/lib/landed.ts";
const mainTest = "test/fix-lane/a-main-landed.test.ts";
const mainGuard = "test/fix-lane/main-guards-the-shared-source.test.ts";
type Fixture = Parameters<Parameters<typeof runRound>[1][number]>[0];

const suite = (title: string, body: string): string =>
  `import assert from "node:assert/strict";\nimport { test } from "node:test";\n${body.split("\n")[0]}\ntest(${JSON.stringify(title)}, () => { ${body.split("\n")[1]} });\n`;

/** The pull request's own suite reads the source both sides edit, and a module only main changes. */
const seed = {
  [mainSource]: "export const landed: number = 1;\n",
  [ownTest]: suite("the pull request's own behaviour", 'import { landed } from "#src/lib/landed.js";\nassert.ok(landed > 0);'),
};

/** Main lands a module, its suite and an edit of the shared source; then the round merges main and resolves the source. */
function mergeMain(fx: Fixture, options: { forked?: boolean; resolve?: (fx: Fixture) => void } = {}): void {
  const git = fx.repo.git;
  git("checkout", "-q", "-B", "main-side", options.forked ? `${fx.start}~1` : fx.start);
  // Forked earlier, both sides wrote the shared files, so the merge conflicts on the source main edits below.
  if (options.forked) git("checkout", "-q", fx.start, "--", ".gitignore", "package.json", "tsconfig.json", "src", "test");
  fx.write(mainSource, "export const landed: number = 2;\n");
  fx.write(mainTest, suite("a suite main landed", 'import { landed } from "#src/lib/landed.js";\nassert.notEqual(landed, 1);'));
  fx.write(source, 'export const stamp: string = "stored";\nexport const revision = 0;\nexport const fromMain = true;\n');
  if (options.forked) fx.write(mainGuard, suite("main's edit of the shared source", 'import * as shared from "#src/cli/commands/fix.js";\nassert.ok("fromMain" in shared);'));
  git("add", "--", ".");
  git("commit", "-qm", "feat: main lands a module");
  git("push", "-q", "--force", "origin", "HEAD:refs/heads/main"); // the throwaway remote's main starts at the round's own commit
  git("fetch", "-q", "origin", "+main:refs/remotes/origin/main");
  git("checkout", "-q", branch);
  try { git("merge", "--no-ff", "--no-commit", "origin/main"); } catch { /* the shared source may conflict; the round resolves it */ }
  (options.resolve ?? (f => f.write(source, 'export const stamp: string = "stored";\nexport const revision = 1;\nexport const fromMain = true;\n')))(fx);
  // The fixture's worker turn stages and commits what this leaves, which completes the pending merge.
}

const started = (run: Awaited<ReturnType<typeof runRound>>) => run.rows.find(row => row.step === "fix.preflight_started")?.suite_count;

test("W1-T17260 criterion 1: a conflict round runs the suites of what it resolved, not the suites main landed", async t => {
  const run = await runRound(t, [fx => mergeMain(fx)], { workerOwned: true, seed });
  assert.equal(run.repo.git("rev-list", "--merges", "--count", `${run.start}..HEAD`), "1", "positive control: the round ended in a merge");
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.suites, preflight?.main_paths_left_to_ci], ["passed", 1, 2], JSON.stringify(preflight));
  assert.equal(started(run), 1, "only the resolved source's suite");
  assert.deepEqual(run.pushes, [run.remoteHead()]);
});

test("W1-T17260 criterion 1: a round that only brought main in has no suite of its own to run", async t => {
  const run = await runRound(t, [fx => mergeMain(fx, { resolve: () => {} })], { workerOwned: true, seed });
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.suites, preflight?.main_paths_left_to_ci], ["passed", 0, 3], JSON.stringify(preflight));
  assert.equal(started(run), undefined, "no suite child starts");
  assert.deepEqual(run.pushes, [run.remoteHead()]);
});

test("W1-T17260 criterion 2: a resolution that loses a side's behaviour is still refused before the push", async t => {
  const run = await runRound(t, [fx => mergeMain(fx, { resolve: f => f.writeSource("lost", 1) })], { workerOwned: true, seed });
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`]);
  assert.deepEqual(run.pushes, []);
});

test("W1-T17260 criterion 2: a resolution that loses a side's behaviour is still refused before the push, when the conflict was settled on the pull request's own side", async t => {
  const run = await runRound(t, [fx => mergeMain(fx, { forked: true, resolve: f => {
    f.repo.git("checkout", "--ours", "--", source);
    f.repo.git("checkout", "--theirs", "--", mainSource);
  } })],
    { workerOwned: true, seed });
  const git = run.repo.git;
  assert.equal(git("rev-parse", `HEAD:${source}`), git("rev-parse", `${run.start}:${source}`), "positive control: the diff from the start omits it");
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${mainGuard} :: main's edit of the shared source`]);
  assert.deepEqual(run.pushes, []);
});

/** A repository whose branch holds the pull request and whose origin/main moved, for reading the split itself. */
function repository(t: TestContext) {
  const repo = gitRepo({ scope: t, branch: "pull-request" });
  const git = async (args: string[]) => execFileSync("git", ["-C", repo.dir, ...args], { encoding: "utf8", stdio: "pipe" });
  const commit = (files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
    repo.git("add", "--", ...Object.keys(files));
    repo.git("commit", "-qm", message);
    return repo.git("rev-parse", "HEAD");
  };
  const base = commit({ "src/a.ts": "a\n", "src/b.ts": "b\n", "src/c.ts": "c\n" }, "chore: the branch point");
  const changed = async (start: string, head: string) => (await git(["diff", "--name-only", "-z", start, head])).split("\0").filter(Boolean);
  return { repo, git, commit, base, changed };
}

test("W1-T17260 criterion 3: a file resolved to main's own version stays judged when the pull request had edited it, and its suites run", async t => {
  const { repo, git, commit, base, changed } = repository(t);
  const start = commit({ "src/a.ts": "a by the pull request\n", "test/own.test.ts": "own\n" }, "feat: the pull request");
  repo.git("checkout", "-q", "-B", "main-side", base);
  const main = commit({ "src/a.ts": "a by main\n", "src/b.ts": "b by main\n", "test/main.test.ts": "main\n" }, "feat: main");
  repo.git("update-ref", "refs/remotes/origin/main", main);
  repo.git("checkout", "-q", "pull-request");
  repo.git("merge", "-q", "--no-ff", "-X", "theirs", "-m", "fix(ci): take main's side", "origin/main");
  const head = repo.git("rev-parse", "HEAD");
  assert.equal(repo.git("rev-parse", "HEAD:src/a.ts"), repo.git("rev-parse", `${main}:src/a.ts`), "positive control: main's text won");
  assert.deepEqual(await fix.fixRoundOwnPaths(git, start, head, await changed(start, head)),
    { own: ["src/a.ts"], tests: ["test/own.test.ts"], fromMain: 2, merged: main });
  repo.git("reset", "-q", "--hard", start);
  repo.git("merge", "-q", "--no-ff", "-X", "ours", "-m", "fix(ci): keep the pull request's side", "origin/main");
  const ours = repo.git("rev-parse", "HEAD");
  assert.deepEqual(await fix.fixRoundOwnPaths(git, start, ours, await changed(start, ours)),
    { own: ["src/a.ts"], tests: ["test/own.test.ts"], fromMain: 2, merged: main }, "a file kept on the pull request's side is judged though the diff omits it");
});

test("W1-T17260 criterion 3: the pull request's own suites that main's code reaches run first, and main's suites stay with CI", t => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ imports: { "#src/*": "./src/*" } }),
    "src/resolved.ts": "export const a = 1;", "src/landed.ts": "export const b = 1;",
    "test/imports-resolved.test.ts": 'import "#src/resolved.js";', "test/main.test.ts": 'import "#src/landed.js";',
    "test/own.test.ts": 'import "#src/landed.js";', "test/own-elsewhere.test.ts": "export {};",
  };
  const { dir } = ownedFixtureDir(t, "conflict-round-suites");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const tracked = Object.keys(files).join("\0");
  const changed = ["src/resolved.ts", "src/landed.ts", "test/main.test.ts"];
  const round = { own: ["src/resolved.ts"], tests: ["test/own.test.ts", "test/own-elsewhere.test.ts"], fromMain: 2 };
  assert.deepEqual(fix.fixRoundSuites(dir, tracked, changed, round), ["test/own.test.ts", "test/imports-resolved.test.ts"]);
  // One that also reads the resolved file comes before an unrelated suite that sorts ahead of it.
  writeFileSync(join(dir, "test/own.test.ts"), 'import "#src/resolved.js";');
  assert.deepEqual(fix.fixRoundSuites(dir, tracked, changed, round), ["test/own.test.ts", "test/imports-resolved.test.ts"]);
  assert.deepEqual(fix.fixRoundSuites(dir, tracked, changed, { ...round, own: [], tests: [] }), [], "nothing of its own, nothing to run");
  assert.deepEqual(fix.fixRoundSuites(dir, tracked, changed, { own: changed, tests: [], fromMain: 0 }),
    fix.fixAffectedSuites(dir, tracked, changed), "a round that merged nothing selects as before");
});

test("W1-T17260 criterion 4: a round that merged nothing, or something main does not hold, keeps every path", async t => {
  const { repo, git, commit, base, changed } = repository(t);
  const start = commit({ "src/a.ts": "a by the pull request\n" }, "feat: the pull request");
  const plain = commit({ "src/b.ts": "b by the round\n" }, "fix(ci): the round");
  assert.deepEqual(await fix.fixRoundOwnPaths(git, start, plain, await changed(start, plain)), { own: ["src/b.ts"], tests: [], fromMain: 0 });
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("checkout", "-q", "-B", "elsewhere", base);
  commit({ "src/c.ts": "c from another branch\n" }, "feat: not on main");
  repo.git("checkout", "-q", "pull-request");
  repo.git("merge", "-q", "--no-ff", "-m", "fix(ci): merge another branch", "elsewhere");
  const head = repo.git("rev-parse", "HEAD");
  assert.deepEqual(await fix.fixRoundOwnPaths(git, start, head, await changed(start, head)),
    { own: ["src/b.ts", "src/c.ts"], tests: [], fromMain: 0 });
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  assert.deepEqual(await fix.fixRoundOwnPaths(git, start, head, await changed(start, head)),
    { own: ["src/b.ts", "src/c.ts"], tests: [], fromMain: 0 }, "an unreadable origin/main runs more, never less");
});
