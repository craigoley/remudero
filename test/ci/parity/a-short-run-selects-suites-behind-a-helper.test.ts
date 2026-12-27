import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { callerReachableSuites } from "#src/lib/ci-parity.js";
import { defaultPreflightSpawn } from "#src/lib/commit-message.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// #24631 changed runFixRung and merged green on a short run. The suite that failed at its own head drives runFixRung through
// a shared helper and never says the name, so nothing selected it.
const helper = (text: string) => ({ "test/helpers/round.ts": text });
const DRIVES = 'import { type Rung, runRung as run } from "#src/fix.js";\nexport const runRound = () => run();\n';

function selected(files: Record<string, string>, changed = ["runRung"]): string[] {
  const repo = gitRepo();
  const tree = {
    "src/fix.ts": "export type Rung = string;\nexport function runRung() {\n  return heal();\n}\nfunction heal() {\n  return 1;\n}\n",
    "test/lane/a.test.ts": 'import { runRound } from "#test/helpers/round.js";\nrunRound();\n',
    "test/lane/b.test.ts": 'import { other } from "#test/helpers/other.js";\nother();\n',
    ...files,
  };
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "-A");
  return callerReachableSuites(changed, repo.dir, defaultPreflightSpawn).suites.filter((path) => path.endsWith(".test.ts"));
}

test("W1-T19385 criterion 1: a suite that reaches the changed function only through a shared helper is selected", () => {
  assert.deepEqual(selected(helper(DRIVES)), ["test/lane/a.test.ts"]);
});

test("W1-T19385 criterion 2: a suite whose helper drives a caller of the changed function is selected", () => {
  assert.deepEqual(selected(helper(DRIVES), ["heal"]), ["test/lane/a.test.ts"]);
});

test("W1-T19385 criterion 3: a helper that only mentions the name, or takes just its type, selects no suite", () => {
  assert.deepEqual(selected(helper("// runRung is the lane this imitates\nexport const runRound = () => 1;\n")), []);
  assert.deepEqual(selected(helper('import type { runRung } from "#src/fix.js";\nexport const runRound = (): typeof runRung | 1 => 1;\n')), []);
});

test("W1-T19385 criterion 4: a helper that hands a whole module on selects only the suites that name the function", () => {
  const passes = `export * from "#src/fix.js";\n${DRIVES}`;
  assert.deepEqual(selected({ ...helper(passes), "test/lane/c.test.ts": 'import { runRung } from "#test/helpers/round.js";\nrunRung();\n' }), ["test/lane/c.test.ts"]);
});
