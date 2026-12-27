// The daemon asks what its own code reaches at each new commit of main, from the lines `git grep` cuts out of the tree.
// Those builds replaced the parses of the whole files, which no such line can stand in for. So the next choice of test
// suites parsed all 8,600 files again: 2.5 seconds of CPU (MEASURED 2026-12-27).
import assert from "node:assert/strict";
import { test } from "node:test";
import { affectedGraphFileParses, buildAffectedSuitesGraph } from "#src/lib/affected-suites.js";
import { daemonProcessClosure } from "#src/lib/daemon-closure.js";
import { importClosureAt } from "#src/lib/import-closure.js";

const ALIASES = { "#src/*": "./src/*" };
const importing = (name: string, from: string): string => `import { ${name} } from ${JSON.stringify(from)};`;
const TREE = new Map([
  ["src/cut-main.ts", `${importing("b", "./lib/cut-b.js")}\nexport const a = b;\n`],
  ["src/lib/cut-b.ts", "export const b = 1;\n"],
  ["test/cut.test.ts", `${importing("a", "#src/cut-main.js")}\nvoid a;\n`],
]);

/** A git that answers `ls-tree` and `grep` for any commit from TREE. */
async function git(args: string[]): Promise<string> {
  if (args[0] === "ls-tree") return [...TREE.keys(), ""].join("\n");
  const sha = args.find((arg) => /^[0-9a-f]{40}$/.test(arg))!;
  return [...TREE].flatMap(([path, text]) => text.split("\n").filter((line) => line.startsWith("import")).map((line) => `${sha}:${path}:${line}`)).join("\n");
}

const selectionParses = (): number => {
  const before = affectedGraphFileParses();
  buildAffectedSuitesGraph(TREE, [], ALIASES);
  return affectedGraphFileParses() - before;
};

test("asking what the daemon's own code reaches leaves the parsed tree for the next selection", async () => {
  selectionParses();
  assert.equal(selectionParses(), 0, "control: an unchanged tree parses nothing");
  const before = affectedGraphFileParses();
  const closure = await daemonProcessClosure(git, "a".repeat(40), "src/cut-main.ts");
  assert.ok(closure.status === "read" && closure.paths.has("src/lib/cut-b.ts"), "control: the closure was walked");
  assert.ok(affectedGraphFileParses() > before, "control: it parsed the cut lines");
  assert.equal(selectionParses(), 0);
});

test("asking what a red test imports leaves the parsed tree for the next selection", async () => {
  selectionParses();
  const before = affectedGraphFileParses();
  const reached = await importClosureAt("/repo-cut", git, ["b".repeat(40)], ["test/cut.test.ts"]);
  assert.ok(reached.get("test/cut.test.ts")?.has("src/cut-main.ts"), "control: the closure was read");
  assert.ok(affectedGraphFileParses() > before, "control: it parsed the cut lines");
  assert.equal(selectionParses(), 0);
});
