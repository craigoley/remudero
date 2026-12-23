import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: the selector takes the text of real test files as its input, and this suite hands it a few of them.
const HELPER = "test/helpers/daemon-loop-walk.ts";
const SYNC_SPAWN = "test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts";
const ROUTES_HELPER = "test/helpers/declared-routes.ts";
const ROUTE_CENSUS = "test/route-registration.test.ts";
/** Suites of this tree that list src/ through a default, a loop, a second caller, a git runner and a whole-tree listing. */
const REAL_CENSUSES = [
  "test/ledger-literal-census.test.ts", "test/plan/an-overlay-home-pointer-parses-and-nothing-reads-it.test.ts",
  "test/no-consumer-resolves-a-base-from-the-local-main-ref.test.ts", "test/a-suite-is-not-a-second-concern.test.ts", "test/no-raw-nul.test.ts",
  "test/a-spent-check-requeue-survives-ledger-rotation.test.ts", "test/rule-citation-gate-engine-portable.test.ts",
];
/** Suites of this tree that name src/ in a run's data or a scratch repository, or list the whole tree and keep none of src/. */
const REAL_NON_READERS = [
  "test/mount-headroom-sweep.test.ts", "test/mint-open-pr-surface-is-rest.test.ts", "test/a-count-assertion-names-its-members.test.ts",
  "test/licence-boundary.test.ts", "test/every-test-finds-the-repo-root-through-one-helper.test.ts",
  "test/review/a-review-reuses-cis-proof-discrimination-result.test.ts",
];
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
  "a directory given as a parameter's default": 'const LIB = join(REPO_ROOT, "src", "lib");\nfunction names(dir: string = LIB): string[] {\n  return readdirSync(dir);\n}\nnames();\n',
  "a repository given as a parameter's default": `function tracked(root = REPO_ROOT): string {\n  return execFileSync("git", ["${LIST}", "src"], { cwd: root, encoding: "utf8" });\n}\n`,
  "a loop over the directories": 'for (const dir of ["src", "deploy"]) names.push(...readdirSync(join(REPO_ROOT, dir)));\n',
  "a walk two callers away": 'const DIRS = ["src", "scripts"];\nfunction walk(dir: string): string[] {\n  return readdirSync(dir);\n}\nfunction scan(root: string, dirs: string[] = DIRS) {\n  for (const dir of dirs) walk(join(root, dir));\n}\nscan(REPO_ROOT);\n',
  "a walk spread into a list": 'function walk(dir: string): string[] {\n  return readdirSync(dir);\n}\nconst all = [...walk(join(REPO_ROOT, "src"))];\n',
  "a git runner handed the listing": `const list = (args: string[]) => execFileSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8" });\nlist(["${LIST}", "src/*.ts"]);\n`,
  "a git listing of the whole tree": `const listing = (root: string) => execFileSync("git", ["-C", root, "${LIST}", "-z"], { encoding: "utf8" });\nlisting(REPO_ROOT); // src\n`,
  "a path beside the test folder": 'const SRC = fileURLToPath(new URL("../src", import.meta.url));\nconst walk = (dir: string): string[] => readdirSync(dir);\nwalk(SRC);\n',
  "a git listing by file ending": `const out = execFileSync("git", ["${LIST}", "--", "*.ts", "*.sh"], { cwd: REPO_ROOT, encoding: "utf8" }); // src\n`,
  "a git runner that takes its arguments one by one": `const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });\ngit("${LIST}", "--", "src");\n`,
  "a path from the working directory": 'const lib = join(process.cwd(), "src", "lib");\nconst names = readdirSync(lib);\n',
  "a program handed the directory": 'const out = spawnSync(process.execPath, [cruise, "src", "--config", config], { encoding: "utf8" });\nreaddirSync("plan");\n',
  "a git child given no tree": `const names = execFileSync("git", ["${LIST}"], { encoding: "utf8" }).split("\\n"); // src\n`,
  "a whole listing kept by a filter": `const TS = /\\.ts$/;\nfunction tracked(root: string): string[] {\n  const out = execFileSync("git", ["-C", root, "${LIST}"], { encoding: "utf8" });\n  return out.split("\\n").filter((p) => p.startsWith("src/") && TS.test(p));\n}\ntracked(REPO_ROOT);\n`,
  "a program run in a tree its caller names": 'function scan(root: string) {\n  return spawnSync(process.execPath, [cruise, "src"], { cwd: root });\n}\nscan(REPO_ROOT);\nreaddirSync("plan");\n',
  "a glob": 'const all = globSync("src/lib/*.ts", { cwd: REPO_ROOT });\n',
};

test("W1-T11916 criterion 1: a suite that walks a source root is selected by any file under it", () => {
  assert.deepEqual(narrow(["src/lib/fleet-digest.ts"], [real(SYNC_SPAWN)]), [SYNC_SPAWN, "test/plain.test.ts"],
    "the census CI friction priced reads src/ through a shared helper, and names no changed file");
  assert.deepEqual(narrow(["src/lib/fleet-digest.ts"], [real(ROUTES_HELPER), real(ROUTE_CENSUS)]), ["test/plain.test.ts", ROUTE_CENSUS],
    "its helper lists src/lib through a parameter's default");
  for (const suite of REAL_CENSUSES) {
    assert.ok(narrow(["src/lib/fleet-digest.ts"], [real(suite)]).includes(suite), suite);
  }
  for (const [form, text] of Object.entries(OWN_WALKS)) {
    assert.deepEqual(narrow(["src/lib/fleet-digest.ts"], [["test/census.test.ts", text]]), ["test/census.test.ts", "test/plain.test.ts"], form);
  }
  const star = `import * as walk from "#${HELPER.replace(/\.ts$/, ".js")}";\nwalk.trackedSourceFiles();\n`;
  assert.ok(narrow(["src/cli/verb.ts"], [["test/census.test.ts", star]]).includes("test/census.test.ts"), "a namespace import may call the walk");
});

test("W1-T11916 criterion 2: a suite that walks nothing under the changed root is not added", () => {
  assert.deepEqual(narrow(["src/lib/fleet-digest.ts"], [real(TEXT_HELPER_ONLY)]), ["test/plain.test.ts"],
    "it imports only a text function from the helper that also holds the walk");
  for (const suite of REAL_NON_READERS) {
    assert.deepEqual(narrow(["src/cli/verb.ts"], [real(suite)]), ["test/plain.test.ts"], suite);
  }
  const others: Record<string, string> = {
    "another area": 'const names = readdirSync(join(REPO_ROOT, "deploy"));\n',
    "one source file": 'const text = readFileSync(join(REPO_ROOT, "src/lib/fleet-digest.ts"), "utf8");\nreaddirSync("plan");\n',
    "a scratch tree": 'const root = mkdtempSync(join(tmpdir(), "x-"));\nconst names = readdirSync(join(root, "src"));\n',
    "a git child in a fixture": `const out = execFileSync("git", ["${LIST}", "src"], { cwd: fixture.dir });\n`,
    "a listing quoted as data": 'const text = \'readdirSync("src")\';\n',
    "a git child that lists nothing": 'const out = execFileSync("git", ["log", "--", "src"]);\nreaddirSync("plan");\n',
    "a git listing in a repository its callers make": `function tracked(root: string): string {\n  return execFileSync("git", ["-C", root, "${LIST}", "src"], { encoding: "utf8" });\n}\ntracked(fixture.dir);\n`,
    "a walk its callers point elsewhere": 'const dir = join(REPO_ROOT, "src");\nfunction walk(dir: string): string[] {\n  return readdirSync(dir);\n}\nwalk(join(REPO_ROOT, "deploy"));\n',
    "a program run from one source file": 'const out = spawnSync(process.execPath, ["--import", join(REPO_ROOT, "src", "run-task.ts")], { encoding: "utf8" });\nreaddirSync("plan");\n',
    "a program whose later run is handed no source folder": 'function archive(dir: string, lines: string[]): void {\n  write(dir, lines);\n}\nconst out = spawnSync(process.execPath, [SCRIPT, "--state-dir", dir]);\narchive(dir, [row({ taskClass: "src" })]);\nreaddirSync("plan");\n',
    "a walk whose caller names src/ in another argument": 'function names(dir: string, row: object): string[] {\n  return readdirSync(dir);\n}\nnames(join(REPO_ROOT, "plan"), { taskClass: "src" });\n',
    "a walk of a fixture's own src/": 'function walk(dir: string): string[] {\n  return readdirSync(dir);\n}\nwalk(join(fixture.dir, "src"));\n',
    "a git runner handed another folder one by one": `const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });\ngit("${LIST}", "--others", "--", "test"); // src\n`,
    "a git listing by another file ending": `const out = execFileSync("git", ["${LIST}", "--", "*.md"], { cwd: REPO_ROOT, encoding: "utf8" }); // src\n`,
    "a program run in a scratch repository": 'function check(cwd: string) {\n  return spawnSync(process.execPath, [SCRIPT, "--dir", "src", join(REPO_ROOT, "scripts", "x.json")], { cwd });\n}\ncheck(repo.dir);\nreaddirSync("plan");\n',
    "a whole listing filtered to another folder": `const TESTS = /^test\\//;\nfunction suites(root: string): string[] {\n  const out = execFileSync("git", ["-C", root, "${LIST}"], { encoding: "utf8" });\n  return out.split("\\n").filter(Boolean).filter((p) => TESTS.test(p));\n}\nsuites(REPO_ROOT); // src\n`,
    "a whole listing filtered to the root folder": `const git = (args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });\nconst top = git(["${LIST}"]).split("\\n").filter((f) => !f.includes("/")); // src\n`,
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
