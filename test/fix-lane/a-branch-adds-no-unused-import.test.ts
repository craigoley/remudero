import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error -- plain JS module, no .d.ts
import { unusedImportViolations } from "#scripts/census-precheck.mjs";
// @ts-expect-error -- plain JS module, no .d.ts
import { addedUnusedDeclarations, main, unusedDeclarations } from "#scripts/unused-imports.mjs";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { harnessCommitForShellLessWorker } from "#test/helpers/run-task-test.js";

const PARTS = "export const used = 1;\nexport const spare = 2;\nexport const other = 3;\nexport default 4;\n";
const TREE = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2024", strict: true, types: [] } }),
  "package.json": JSON.stringify({ type: "module" }),
  "scripts/unused-imports.mjs": "// this tree has the rule\n",
  "src/parts.ts": PARTS,
  "src/old.ts": 'import { spare } from "@parts.js";\nexport const old = 1;\n',
};

/** The fixtures spell a neighbour `@x.js`, so this file holds no location-relative import of its own. */
const toDisk = (text: string) => text.replaceAll('"@', '"./');
const fromDisk = (text: string) => text.replaceAll('"./', '"@');

/** A branch on top of `TREE`, which `edits` changes without a commit. */
function branch(scope: TestContext, edits: Record<string, string>) {
  const repo = gitRepo({ scope });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const write = (tree: Record<string, string>) => {
    for (const [path, text] of Object.entries(tree)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), toDisk(text));
    }
  };
  write(TREE);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(edits);
  return { ...repo, write, read: (path: string) => fromDisk(readFileSync(join(repo.dir, path), "utf8")) };
}

const NEW_FILE = [
  'import { other, spare, used } from "@parts.js";',
  'import four from "@parts.js";',
  'import { old } from "@old.js";',
  "/** Like {@link spare}, and see {@link old}. */",
  "export const sum = used + 1;",
  "export function f(): number { const dead = 1; return 2; }",
  "",
].join("\n");

/** The commit a build makes for a worker that has no shell, with no part of it replaced. */
async function buildCommit(dir: string, declaredPaths: string[]) {
  const said: string[] = [];
  const count = await harnessCommitForShellLessWorker({
    harnessOwnsGit: true, commitCount: 0, report: "REPORT\nCOMMIT_MESSAGE: feat: add the sum", worktreePath: dir, declaredPaths,
    log: () => undefined, say: (line: string) => { said.push(line); },
  });
  return { count, said };
}

test("W1-T19441 criterion 1: a build's own commit step takes out the unused imports it added", async (t) => {
  const repo = branch(t, { "src/new.ts": NEW_FILE });
  const { count, said } = await buildCommit(repo.dir, ["src/new.ts"]);
  assert.equal(count, 1);
  assert.match(said.join("\n"), /unused names left for the worker: src\/new\.ts:4 'dead' is declared/);
  assert.equal(fromDisk(repo.git("show", "HEAD:src/new.ts")).trimEnd(), [
    'import { used } from "@parts.js";',
    "/** Like {@link spare}, and see {@link old}. */",
    "export const sum = used + 1;",
    "export function f(): number { const dead = 1; return 2; }",
  ].join("\n"), "an import named only in a comment goes too, and an unused local stays for its author");
  assert.equal(repo.git("diff", "--name-only", "HEAD~1", "HEAD"), "src/new.ts", "a file the worker did not change stays as it was");
});

test("W1-T19441: a check that cannot run is said and the worker's commit still lands", async (t) => {
  const repo = branch(t, { "src/new.ts": NEW_FILE });
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("commit-tree", "HEAD^{tree}", "-m", "unrelated").trim());
  const { said } = await buildCommit(repo.dir, ["src/new.ts"]);
  assert.match(said.join("\n"), /could not check the changed files for unused imports: /);
  assert.equal(fromDisk(repo.git("show", "HEAD:src/new.ts")).trimEnd(), NEW_FILE.trimEnd());
});

test("W1-T19441 criterion 2: the count before a push names only what the branch added", (t) => {
  const { dir, write } = branch(t, {
    "src/new.ts": 'import { used } from "@parts.js";\nexport const a = 1;\n',
    "src/old.ts": `${TREE["src/old.ts"]}export const more = 2;\n`,
  });
  const count = (changed: string[]) => unusedImportViolations({ root: dir, changed, mergeBase: "origin/main" });
  assert.deepEqual(count(["src/new.ts", "src/old.ts"]), { unmeasured: null, violations: [
    "unused-import: src/new.ts:1 'used' is declared but its value is never read. — remove it; " +
      "node scripts/unused-imports.mjs --fix removes the imports"] });
  write({ "src/old.ts": `${TREE["src/old.ts"]}export function g(): number { const spare = 1; return 2; }\n` });
  assert.deepEqual(count(["src/old.ts"]).violations.map((line: string) => line.split(" ")[1]), ["src/new.ts:1", "src/old.ts:3"],
    "a second unused name counts, also when the file already had one of the same name");
  assert.deepEqual(count(["docs/a.md"]), { unmeasured: null, violations: [] }, "no source changed: nothing to ask");
  write({ "src/new.ts": "export const a = 1;\n", "src/old.ts": TREE["src/old.ts"] });
  assert.deepEqual(count(["src/new.ts"]), { unmeasured: null, violations: [] });
  assert.match(String(unusedImportViolations({ root: dir, changed: ["src/new.ts"], mergeBase: "no-such-ref" }).unmeasured), /no-such-ref/,
    "a count that could not run says so and refuses nothing");
});

test("a child that crashes counts nothing and refuses nothing, though Node ends it with the exit code of a finding", (t) => {
  const { dir } = branch(t, { "src/new.ts": NEW_FILE });
  const ask = (code: string) => unusedImportViolations({ root: dir, changed: ["src/new.ts"], mergeBase: "origin/main",
    spawn: (node: string, _args: string[], options: object) => spawnSync(node, ["-e", code], options) });
  assert.deepEqual(ask("throw new SyntaxError('no such syntax')"), { violations: [], unmeasured: "SyntaxError: no such syntax" },
    "syntax this Node cannot read, as on a Node older than the child needs");
  assert.deepEqual(ask("console.log('src/new.ts:1 a finding'); process.exit(1)").violations.length, 1, "control: a named finding still refuses");
});

test("W1-T19441: another repository's sources are left alone", async (t) => {
  const repo = branch(t, { "src/new.ts": NEW_FILE });
  assert.equal(addedUnusedDeclarations(repo.dir, "origin/main").length, 1, "control: the check finds the names in this tree");
  rmSync(join(repo.dir, "scripts/unused-imports.mjs"));
  const { count, said } = await buildCommit(repo.dir, ["src/new.ts", "scripts/unused-imports.mjs"]);
  assert.deepEqual({ count, said: said.filter((line) => line.includes("unused")) }, { count: 1, said: [] });
  assert.equal(repo.read("src/new.ts"), NEW_FILE);
});

test("W1-T19441: a default import beside dead names, a namespace and a mixed list each keep what is used", (t) => {
  const { dir } = branch(t, {
    "src/a.ts": 'import four, { spare } from "@parts.js";\nexport const a = four;\n',
    "src/d.ts": 'import four, { spare, used } from "@parts.js";\nexport const d = used;\n',
    "src/e.ts": 'import four, * as parts from "@parts.js";\nexport const e = four;\n',
    "src/b.ts": 'import * as parts from "@parts.js";\nimport four, { used } from "@parts.js";\nexport const b = 1;\n',
    "src/c.ts": 'import {\n  other,\n  spare,\n  used,\n} from "@parts.js";\nexport const c = spare;\n',
  });
  const fixed = Object.fromEntries(unusedDeclarations(dir, ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"])
    .map(({ file, fixed }: { file: string; fixed: string }) => [file, fromDisk(fixed)]));
  assert.deepEqual(fixed, {
    "src/a.ts": 'import four from "@parts.js";\nexport const a = four;\n',
    "src/b.ts": "export const b = 1;\n",
    "src/c.ts": 'import {\n  spare,\n} from "@parts.js";\nexport const c = spare;\n',
    "src/d.ts": 'import { used } from "@parts.js";\nexport const d = used;\n',
    "src/e.ts": 'import four from "@parts.js";\nexport const e = four;\n',
  });
});

test("W1-T19441: the command lists every checked file on request, repairs on request and explains itself", (t) => {
  const { dir, read } = branch(t, {});
  const said: string[] = [];
  t.mock.method(console, "log", (line: string) => { said.push(line); });
  t.mock.method(console, "error", () => undefined);
  assert.equal(main(["--help"]), 0);
  assert.equal(main(["--root", dir]), 0, "the branch adds nothing");
  assert.equal(main(["--root", dir, "--all"]), 1);
  assert.ok(said.includes("src/old.ts:1 'spare' is declared but its value is never read."), said.join("\n"));
  assert.equal(main(["--root", dir, "--all", "--fix"]), 0);
  assert.ok(said.includes("fixed src/old.ts"));
  assert.equal(read("src/old.ts"), "export const old = 1;\n");
});
