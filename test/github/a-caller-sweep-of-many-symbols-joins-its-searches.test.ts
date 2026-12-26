// A caller sweep used to start one `git grep` over the whole tree for each changed symbol and each caller: a change to 86
// symbols took 294 of them, on every CI shard. Two or more names are now looked for together, with the same answer.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { callerReachableSuites, ONE_PASS_FROM_NAMES } from "#src/lib/ci-parity.js";
import { defaultPreflightSpawn, type PreflightSpawn } from "#src/lib/commit-message.js";
import { gitRepo } from "#test/helpers/git-repo.js";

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
  const { dir: root, git } = gitRepo({ scope: t, seedCommit: false });
  for (const [path, text] of Object.entries(TREE)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git("add", ".");
  const searches: string[][] = [];
  const spawn: PreflightSpawn = (file, args, opts) => { searches.push(args); return defaultPreflightSpawn(file, args, opts); };
  return { root, git, searches, spawn };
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

// git tries each name on each line, so a joined search for 200 names took 15 CPU s, and one for the 1,007 names of a change to
// the CLI file was still running after four CPU minutes. From ONE_PASS_FROM_NAMES names on, the tracked files are read once instead.

/** Adds what a pass over files can get wrong. */
function addAwkwardFiles({ root, git }: ReturnType<typeof repo>): void {
  writeFileSync(join(root, "test/binary.test.ts"), "first();\n\0\n");
  writeFileSync(join(root, "test/late-nul.test.ts"), `${"// filler\n".repeat(1_000)}first();\0\n`);
  writeFileSync(join(root, "test/deleted.test.ts"), "first();\n");
  writeFileSync(join(root, "test/words.test.ts"), "first$(); _first(); first_(); éthirdé; third\r\n");
  writeFileSync(join(root, "src/lib/crlf.ts"), "export function windows(): number {\r\n  return first();\r\n}\r\n");
  symlinkSync("first.test.ts", join(root, "test/link.test.ts"));
  git("add", ".");
  rmSync(join(root, "test/deleted.test.ts"));
  writeFileSync(join(root, "test/untracked.test.ts"), "first();\n");
}
/** Names enough for one pass; the added ones match nothing. */
const MANY = [...SYMBOLS, ...Array.from({ length: ONE_PASS_FROM_NAMES }, (_, i) => `absent${i}`)];
const kinds = (searches: readonly string[][]): string[] => searches.map((args) => `${args[0]} ${args.at(-1)}`);
const refusing = (inner: PreflightSpawn): PreflightSpawn => (file, args, opts) =>
  args[0] === "ls-files" ? { status: 128, stdout: "", stderr: "fatal" } : inner(file, args, opts);

test("W1-T19202: a sweep for many names reads the tree once", (t) => {
  const { root, searches, spawn } = repo(t);
  const report = callerReachableSuites(MANY, root, spawn);
  assert.deepEqual(report.entries.slice(0, SYMBOLS.length), EXPECTED);
  // The files are listed once for src/ and test/. The name with a dollar sign is the only one git still looks for, alone.
  assert.equal(searches.filter((args) => args[0] === "ls-files").length, 1);
  assert.deepEqual(kinds(searches), ["ls-files test/", "grep src/", "grep test/"]);
  for (const args of searches.slice(1)) assert.deepEqual(args.filter((arg) => /^\w/.test(arg)), ["grep", "second$", args.at(-1)]);
});

test("W1-T19202: one pass finds what the joined search finds", (t) => {
  const made = repo(t), { root, searches, spawn } = made;
  addAwkwardFiles(made);
  const joined = callerReachableSuites(MANY, root, refusing(spawn));
  assert.ok(searches.some((args) => args.includes("absent0")), "positive control: git searched for all names");
  assert.deepEqual(callerReachableSuites(MANY, root, spawn), joined);
  assert.deepEqual(joined.entries[0]!.suites.filter((path) => /binary|late|deleted|words|link|untracked/.test(path)), ["test/late-nul.test.ts", "test/words.test.ts"]);
});

test("W1-T19202: a pass that cannot read the tree asks git grep", (t) => {
  const { root, searches, spawn } = repo(t);
  const locked = (path: string): string => {
    if (path === "test/both.test.ts") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return TREE[path]!;
  };
  assert.deepEqual(callerReachableSuites(MANY, root, spawn, locked).entries.slice(0, SYMBOLS.length), EXPECTED);
  assert.ok(searches.some((args) => args[1] === "-o" && args.includes("absent0")), "the unreadable half was asked of git");
  assert.deepEqual(callerReachableSuites(MANY, root, refusing(spawn)).entries.slice(0, SYMBOLS.length), EXPECTED);
});
