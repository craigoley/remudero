import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: the selector takes the text of real test files as its input, and this suite hands it two of them.
const HELPER = "test/helpers/daemon-loop-walk.ts";
const SYNC_SPAWN = "test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts";
const TEXT_HELPER_ONLY = "test/rest-merge-fallback.test.ts";
const real = (file: string): [string, string] => [file, readFileSync(join(REPO_ROOT, file), "utf8")];

/** The narrow arm for `changed`, with no changed symbol reaching any suite, over `suites` and the walk helper. */
function narrow(changed: string[], suites: ReadonlyArray<[string, string]>): string[] {
  const files = new Map([
    ["src/lib/fleet-digest.ts", "export const digest = 1;\n"], ["src/cli/verb.ts", "export const verb = 1;\n"],
    ["scripts/tool.mjs", "export const tool = 1;\n"], ["test/plain.test.ts", "export {};\n"],
    real(HELPER), ...suites,
  ]);
  const selection = selectAffectedSuites(changed, { files, pathReaders: [], symbolSuites: ["test/plain.test.ts"], packageRoot: REPO_ROOT });
  assert.equal(selection.fullRun, false, selection.reasons.join("\n"));
  return selection.narrow!;
}

// Spliced into the fixtures, so this file's own text is not a listing of the tree.
const LIST = ["ls", "files"].join("-");

/** Suites that list src/ in their own code, each in a form this tree uses. */
const OWN_WALKS: Record<string, string> = {
  "a joined constant": 'const SRC = join(REPO_ROOT, "src", "lib");\nconst names = readdirSync(SRC);\n',
  "a git listing": `const out = execFileSync("git", ["${LIST}", "src/**/*.ts"], { cwd: REPO_ROOT, encoding: "utf8" });\n`,
  "a split git subcommand": 'const sub = "ls" + "-files";\nconst out = execFileSync("git", [sub, "src/lib"], { encoding: "utf8" });\n',
  "a walk handed its root": 'function walk(dir: string): string[] {\n  return readdirSync(dir).flatMap((e) => walk(join(dir, e)));\n}\nconst all = walk(join(REPO_ROOT, "src"));\n',
  "a glob": 'const all = globSync("src/lib/*.ts", { cwd: REPO_ROOT });\n',
};

test("W1-T11916 criterion 1: a suite that walks a source root is selected by any file under it", () => {
  assert.deepEqual(narrow(["src/lib/fleet-digest.ts"], [real(SYNC_SPAWN)]), [SYNC_SPAWN, "test/plain.test.ts"],
    "the census CI friction priced reads src/ through a shared helper, and names no changed file");
  for (const [form, text] of Object.entries(OWN_WALKS)) {
    assert.deepEqual(narrow(["src/lib/fleet-digest.ts"], [["test/census.test.ts", text]]), ["test/census.test.ts", "test/plain.test.ts"], form);
  }
  const star = `import * as walk from "#${HELPER.replace(/\.ts$/, ".js")}";\nwalk.trackedSourceFiles();\n`;
  assert.ok(narrow(["src/cli/verb.ts"], [["test/census.test.ts", star]]).includes("test/census.test.ts"), "a namespace import may call the walk");
});

test("W1-T11916 criterion 2: a suite that walks nothing under the changed root is not added", () => {
  assert.deepEqual(narrow(["src/lib/fleet-digest.ts"], [real(TEXT_HELPER_ONLY)]), ["test/plain.test.ts"],
    "it imports only a text function from the helper that also holds the walk");
  const others: Record<string, string> = {
    "another area": 'const names = readdirSync(join(REPO_ROOT, "deploy"));\n',
    "one source file": 'const text = readFileSync(join(REPO_ROOT, "src/lib/fleet-digest.ts"), "utf8");\nreaddirSync("plan");\n',
    "a scratch tree": 'const root = mkdtempSync(join(tmpdir(), "x-"));\nconst names = readdirSync(join(root, "src"));\n',
    "a git child in a fixture": `const out = execFileSync("git", ["${LIST}", "src"], { cwd: fixture.dir });\n`,
    "a listing quoted as data": 'const text = \'readdirSync("src")\';\n',
    "a git child that lists nothing": 'const out = execFileSync("git", ["log", "--", "src"]);\nreaddirSync("plan");\n',
    "a fixture object": 'const fixture = make({ task_class: "src" });\nconst names = readdirSync(fixture.dir);\n',
  };
  for (const [form, text] of Object.entries(others)) {
    // "one source file" is named by path, so it is selected as a reader of that file and judged on another one.
    assert.deepEqual(narrow(["src/cli/verb.ts"], [["test/other.test.ts", text]]), ["test/plain.test.ts"], form);
  }
  assert.deepEqual(narrow(["src/cli/verb.ts"], [["test/census.test.ts", OWN_WALKS["a joined constant"]!]]), ["test/plain.test.ts"],
    "a walk of src/lib does not read src/cli");
});

test("W1-T11916 criterion 3: a change under no walked root selects the same narrow set with and without a walker", () => {
  const walkers: Array<[string, string]> = [real(SYNC_SPAWN), ["test/census.test.ts", OWN_WALKS["a git listing"]!]];
  for (const changed of [["scripts/tool.mjs"], ["test/plain.test.ts"], ["scripts/tool.mjs", "test/plain.test.ts"]]) {
    assert.deepEqual(narrow(changed, walkers), narrow(changed, []), changed.join(", "));
  }
});
