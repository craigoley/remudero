// The sweep asks what a red test imports on main and on each pull request. It built both import graphs again on every ask,
// although a commit's files never change. That held the daemon's loop for 5% of its blocked time (2026-12-26).
import assert from "node:assert/strict";
import test from "node:test";
import { importClosureAt } from "#src/lib/import-closure.js";

const sha = (digit: string) => digit.repeat(40);

/** A git that answers for any commit with one small tree, and records which commits it was asked to list. */
function fakeGit() {
  const listed: string[] = [];
  let failing = false;
  return {
    listed,
    fail: (now: boolean) => { failing = now; },
    text: async (args: string[]): Promise<string> => {
      const rev = args[0] === "ls-tree" ? args[3]! : args[4]!;
      if (args[0] === "ls-tree") {
        listed.push(rev);
        if (failing) throw new Error("no such commit");
        return "src/a.ts\nsrc/b.ts\ntest/a.test.ts\n";
      }
      return `${rev}:src/a.ts:${importLine("b", "./b.js")}\n${rev}:test/a.test.ts:${importLine("a", "../src/a.js")}\n`;
    },
  };
}

/** One import as `git grep` prints it from the fixture's own files. */
const importLine = (name: string, from: string): string => `import { ${name} } from ${JSON.stringify(from)};`;

const ASKED = ["test/a.test.ts", "test/gone.test.ts"];
const REACHED = new Map([["test/a.test.ts", new Set(["test/a.test.ts", "src/a.ts", "src/b.ts"])]]);

test("main's import graph is built once for all the red pull requests that are asked about", async () => {
  const git = fakeGit();
  const main = sha("a");
  const both = await Promise.all([sha("1"), sha("2")].map((head) => importClosureAt("/repo-one", git.text, [main, head], ASKED)));
  assert.deepEqual(both, [REACHED, REACHED]);
  assert.deepEqual(git.listed.toSorted(), [sha("1"), sha("2"), main], "two asks at once share main's graph");
  assert.deepEqual(await importClosureAt("/repo-one", git.text, [main, sha("1")], ASKED), REACHED);
  assert.equal(git.listed.length, 3, "a later pass reads neither commit again");
  await importClosureAt("/repo-two", git.text, [main], ASKED);
  assert.equal(git.listed.length, 4, "another repository's graph is its own");

  const crowd = fakeGit();
  const newMain = sha("d");
  const ask = (head: string) => importClosureAt("/repo-five", crowd.text, [newMain, sha(head)], ASKED);
  assert.deepEqual(await Promise.all(["1", "2", "3", "4", "5", "6"].map(ask)), Array(6).fill(REACHED));
  await ask("7");
  assert.equal(crowd.listed.filter((rev) => rev === newMain).length, 1, "more asks at once than graphs are kept never drop main's");
});

test("a kept import graph is dropped when four newer ones are kept, and a graph in use stays", async () => {
  const git = fakeGit();
  const main = sha("b");
  for (const head of ["3", "4", "5", "6", "7"]) await importClosureAt("/repo-three", git.text, [main, sha(head)], ASKED);
  assert.equal(git.listed.filter((rev) => rev === main).length, 1, "main is asked for with every head, so it stays");
  await importClosureAt("/repo-three", git.text, [sha("3")], ASKED);
  assert.equal(git.listed.filter((rev) => rev === sha("3")).length, 2, "the oldest head was dropped");
});

test("a failed read and a name that can move are read again", async () => {
  const git = fakeGit();
  git.fail(true);
  await assert.rejects(importClosureAt("/repo-four", git.text, [sha("c")], ASKED), /no such commit/);
  git.fail(false);
  assert.deepEqual(await importClosureAt("/repo-four", git.text, [sha("c")], ASKED), REACHED);
  for (let ask = 0; ask < 2; ask++) assert.deepEqual(await importClosureAt("/repo-four", git.text, ["origin/main"], ASKED), REACHED);
  assert.deepEqual(git.listed, [sha("c"), sha("c"), "origin/main", "origin/main"]);
});

test("a comment opened on an edge line hides none of the imports below it in a test's import graph", async () => {
  for (const [digit, opener] of [["e", '/** Reads the words "src/gone.ts" holds,'], ["f", `${importLine("a", "./a.js")} /* the words "src/gone.ts" holds,`]] as const) {
    const git = fakeGit();
    const commented = async (args: string[]): Promise<string> =>
      (await git.text(args)).replace(/^([^:\n]+:src\/a\.ts:)/m, `$1${opener}\n$1`);
    assert.deepEqual(await importClosureAt("/repo-six", commented, [sha(digit)], ASKED), REACHED, opener);
  }
});
