import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readExpectationRewriteRefusal } from "#src/lib/ci-remedy-execution.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const FILE = "test/census-reader.test.ts";
const CALIBRATES = "a git-free snapshot calibrates a source-reader suite";
const REFUSES = "a git-free snapshot refuses a source-reader red by name";
const HASHES = "the snapshot reader context hashes the working tree";
const SPAWNS = "a git-spawning source-reader is named by its file";

/** One test per entry, each asserting the exit code of the same helper, as test/census-reader-runtime-calibration.test.ts does. */
const suite = (tests: Array<[title: string, code: number]>, extra = ""): string =>
  `import assert from "node:assert/strict";\nimport test from "node:test";\n${extra}`
  + tests.map(([title, code]) => `test(${JSON.stringify(title)}, () => {\n  assert.equal(round.run(), ${code}, round.errors.join("\\n"));\n});\n`).join("\n");

/** The file before main's change; 0 stands in two tests, and 2 is already expected by a third. */
const OLD: Array<[string, number]> = [[CALIBRATES, 0], [REFUSES, 1], [HASHES, 0], [SPAWNS, 2]];
/** Main replaced the first test by one that expects 2, and kept the other 0. */
const REPLACED: Array<[string, number]> = [["a source reader that cannot be calibrated is named", 2], [REFUSES, 1], [HASHES, 0], [SPAWNS, 2]];

/** A pull request cut from `old`, with main since moved to `main`, and `main` being merged into it without a commit. */
function conflictRound(t: TestContext, sides: { old: string; main: string; pr?: string; conflicts?: true }) {
  const repo = gitRepo({ scope: t, branch: "main", kind: "conflict-expectation" });
  const put = (text: string, path = FILE) => writeFileSync(join(repo.dir, path), text);
  const commit = (message: string) => { repo.git("add", "--", "."); repo.git("commit", "-q", "-m", message); return repo.git("rev-parse", "HEAD"); };
  mkdirSync(join(repo.dir, "test"), { recursive: true });
  put(sides.old);
  commit("the fork point");
  repo.git("checkout", "-q", "-b", "run");
  put("the pull request", "source.txt");
  if (sides.pr) put(sides.pr);
  const start = commit("the pull request");
  repo.git("checkout", "-q", "main");
  put(sides.main);
  commit("main changes its test");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run");
  // Exits 1 on a conflict, which the round then resolves.
  try { repo.git("merge", "-q", "--no-commit", "--no-ff", "main"); } catch (error) { if (!sides.conflicts) throw error; }
  const unread: string[] = [];
  /** The refusal at the commit gate, then at the push gate, for the round that leaves `text` in the file. */
  const refusals = async (text?: string) => {
    if (text !== undefined) { put(text); repo.git("add", "--", FILE); }
    const read = (head?: "HEAD") => readExpectationRewriteRefusal(
      args => hostWorktreeGitAsync(repo.dir, args), repo.dir, start, head, [], error => unread.push(error));
    const beforeCommit = await read();
    repo.git("commit", "-q", "--no-edit");
    const beforePush = await read("HEAD");
    assert.deepEqual(unread, [], "every side was read");
    return [beforeCommit, beforePush];
  };
  return { repo, refusals };
}

test("a merge that brings main's change to one of two equal assertions is main's change, not the round's", async t => {
  const replaced = conflictRound(t, { old: suite(OLD), main: suite(REPLACED) });
  assert.deepEqual(await replaced.refusals(), [undefined, undefined], "main replaced the test, as #22682 did");

  const edited = conflictRound(t, { old: suite(OLD), main: suite([[CALIBRATES, 2], ...OLD.slice(1)]) });
  assert.deepEqual(await edited.refusals(), [undefined, undefined], "main changed the value in place");
});

test("the pull request's own expectation beside main's repeated one is kept, and rewriting it is still refused", async t => {
  const own = `const LIMIT = 3;\ntest("the limit of this pull request", () => { assert.equal(limit(), LIMIT); });\n\n`;
  const edited: Array<[string, number]> = [[CALIBRATES, 2], ...OLD.slice(1)];
  const sides = { old: suite(OLD), main: suite(edited), pr: suite(OLD, own) };
  const kept = conflictRound(t, sides);
  assert.equal(kept.repo.git("show", `:${FILE}`).includes("LIMIT = 3"), true, "the merge holds both sides");
  assert.deepEqual(await kept.refusals(), [undefined, undefined]);

  const rewritten = await conflictRound(t, sides).refusals(suite(edited, own.replace("LIMIT = 3", "LIMIT = 4")));
  for (const refusal of rewritten) assert.match(String(refusal), /^fix-round-expectation-rewrite: .*limit\(\), LIMIT/);
});

test("a round that rewrites the untouched twin while merging main is refused", async t => {
  const main: Array<[string, number]> = [[CALIBRATES, 3], ...OLD.slice(1)];
  const rewrites: Array<[string, Array<[string, number]>]> = [
    ["to a value of its own", [[CALIBRATES, 3], [REFUSES, 1], [HASHES, 7], [SPAWNS, 2]]],
    ["to the value main gave the other test", [[CALIBRATES, 3], [REFUSES, 1], [HASHES, 3], [SPAWNS, 2]]],
  ];
  for (const [label, tests] of rewrites) {
    const refusals = await conflictRound(t, { old: suite(OLD), main: suite(main) }).refusals(suite(tests));
    for (const refusal of refusals) assert.match(String(refusal), /^fix-round-expectation-rewrite: .*round\.run\(\), 0/, label);
  }
});

test("a round that rewrites the untouched twin is refused when the pull request and main both changed the other one", async t => {
  const changed = (code: number, twin = 0): string => suite([[CALIBRATES, code], [REFUSES, 1], [HASHES, twin], [SPAWNS, 2]]);
  const sides = { old: suite(OLD), main: changed(4), pr: changed(3), conflicts: true as const };
  assert.deepEqual(await conflictRound(t, sides).refusals(changed(3)), [undefined, undefined], "settled on the pull request's side");
  assert.deepEqual(await conflictRound(t, sides).refusals(changed(4)), [undefined, undefined], "settled on main's side");
  for (const refusal of await conflictRound(t, sides).refusals(changed(3, 7))) assert.match(String(refusal), /round\.run\(\), 0/);
  for (const refusal of await conflictRound(t, sides).refusals(changed(9))) assert.match(String(refusal), /round\.run\(\), 3/);
});

test("a round that undoes main's change to a repeated assertion is refused, as a single one is", async t => {
  const main: Array<[string, number]> = [[CALIBRATES, 3], ...OLD.slice(1)];
  const refusals = await conflictRound(t, { old: suite(OLD), main: suite(main) }).refusals(suite(OLD));
  for (const refusal of refusals) assert.match(String(refusal), /^fix-round-expectation-rewrite: .*round\.run\(\), 3/);
});
