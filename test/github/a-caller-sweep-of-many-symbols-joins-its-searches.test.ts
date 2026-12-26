// A caller sweep used to start one `git grep` over the whole tree for each changed symbol and each caller: a change to 86
// symbols took 294 of them, on every CI shard. Two or more names are now looked for together, with the same answer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { callerReachableSuites } from "#src/lib/ci-parity.js";
import { defaultPreflightSpawn, type PreflightSpawn } from "#src/lib/commit-message.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const TREE: Record<string, string> = {
  "src/lib/one.ts": "export function first(): number { return 1; }\nexport function firstLonger(): number {\n  return first();\n}\nexport const second$ = (): number => 2;\n",
  "src/lib/two.ts": "// first( is only named here\nexport async function callsBoth(): Promise<number> {\n  return first() + second$() + third();\n}\nexport function third(): number { return 3; }\n",
  "test/first.test.ts": "first(); // twice: first\n",
  "test/longer.test.ts": "firstLonger();\n",
  "test/second.test.ts": "second$();\n",
  "test/both.test.ts": "callsBoth(); third();\n",
  "test/nothing.test.ts": "unrelated();\n",
};
const SYMBOLS = ["first", "second$", "third", "neverUsed"];

/** A committed tree, and a spawn that counts the searches made in it. */
function repo(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}caller-sweep-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(TREE)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  const searches: string[][] = [];
  const spawn: PreflightSpawn = (file, args, opts) => { searches.push(args); return defaultPreflightSpawn(file, args, opts); };
  return { root, searches, spawn };
}

const EXPECTED = [
  { symbol: "first", callers: ["callsBoth", "firstLonger"], suites: ["test/both.test.ts", "test/first.test.ts", "test/longer.test.ts"] },
  { symbol: "second$", callers: ["callsBoth"], suites: ["test/both.test.ts", "test/second.test.ts"] },
  { symbol: "third", callers: ["callsBoth"], suites: ["test/both.test.ts"] },
  { symbol: "neverUsed", callers: [], suites: [] },
];

test("a caller sweep of many symbols reads the tree in a few joined searches", (t) => {
  const { root, searches, spawn } = repo(t);
  const report = callerReachableSuites(SYMBOLS, root, spawn);
  assert.deepEqual(report.entries, EXPECTED);
  // The plain symbols share one search of src/ and one of test/, and their callers one more. `second$` is asked alone:
  // it holds a character git's -w ends a word at.
  assert.deepEqual(searches.map((args) => `${args[1]} ${args.at(-1)}`), ["-n src/", "-n src/", "-o test/", "-l test/", "-o test/"]);
  // One name asked alone, as `rmd caller-sweep <symbol>` does, gives the same answer.
  for (const entry of EXPECTED) assert.deepEqual(callerReachableSuites([entry.symbol], root, spawn).entries, [entry]);
});

test("a joined search that was cut off is asked again name by name", (t) => {
  const { root, searches, spawn } = repo(t);
  const cutOff: PreflightSpawn = (file, args, opts) => {
    const result = spawn(file, args, opts);
    return args.includes("-e") ? { ...result, status: null, stdout: result.stdout.slice(0, 20) } : result;
  };
  assert.deepEqual(callerReachableSuites(SYMBOLS, root, cutOff).entries, EXPECTED);
  assert.ok(searches.some((args) => args.includes("-e")), "positive control: a joined search ran");
});
