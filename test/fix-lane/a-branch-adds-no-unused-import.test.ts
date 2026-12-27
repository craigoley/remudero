import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error -- plain JS module, no .d.ts
import { unusedImportViolations } from "#scripts/census-precheck.mjs";
// @ts-expect-error -- plain JS module, no .d.ts
import { addedUnusedDeclarations, main, unusedDeclarations } from "#scripts/unused-imports.mjs";
import { runCensusFix } from "#src/lib/census-fix.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const PARTS = "export const used = 1;\nexport const spare = 2;\nexport const other = 3;\nexport default 4;\n";
const TREE = {
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2024", strict: true, types: [] } }),
  "package.json": JSON.stringify({ type: "module" }),
  "scripts/unused-imports.mjs": "// this tree has the rule\n",
  "src/parts.ts": PARTS,
  "src/old.ts": 'import { spare } from "./parts.js";\nexport const old = 1;\n',
};

/** A branch on top of `TREE`, which `edits` changes without a commit. */
function branch(scope: TestContext, edits: Record<string, string>) {
  const repo = gitRepo({ scope });
  const write = (tree: Record<string, string>) => {
    for (const [path, text] of Object.entries(tree)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
  };
  write(TREE);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(edits);
  return { dir: repo.dir, read: (path: string) => readFileSync(join(repo.dir, path), "utf8") };
}

const NEW_FILE = [
  'import { other, spare, used } from "./parts.js";',
  'import four from "./parts.js";',
  'import { old } from "./old.js";',
  "/** Like {@link spare}, and see {@link old}. */",
  "export const sum = used + 1;",
  "export function f(): number { const dead = 1; return 2; }",
  "",
].join("\n");

test("W1-T19441 criterion 1: a build's own commit step takes out the unused imports it added", (t) => {
  const { dir, read } = branch(t, { "src/new.ts": NEW_FILE });
  const result = runCensusFix(dir);
  assert.deepEqual(result.changedFiles.filter((path) => path.startsWith("src/")), ["src/new.ts"]);
  assert.equal(read("src/new.ts"), [
    'import { used } from "./parts.js";',
    "/** Like {@link spare}, and see {@link old}. */",
    "export const sum = used + 1;",
    "export function f(): number { const dead = 1; return 2; }",
    "",
  ].join("\n"), "an import named only in a comment goes too, and an unused local stays for its author");
  assert.equal(read("src/old.ts"), TREE["src/old.ts"], "a file the branch did not change stays as it was");
  assert.deepEqual(runCensusFix(dir).changedFiles, [], "a second run finds nothing");
});

test("W1-T19441 criterion 2: the count before a push names only what the branch added", (t) => {
  const { dir } = branch(t, {
    "src/new.ts": 'import { used } from "./parts.js";\nexport const a = 1;\n',
    "src/old.ts": `${TREE["src/old.ts"]}export const more = 2;\n`,
  });
  const count = (changed: string[]) => unusedImportViolations({ root: dir, changed, mergeBase: "origin/main" });
  assert.deepEqual(count(["src/new.ts", "src/old.ts"]), { unmeasured: null, violations: [
    "unused-import: src/new.ts:1 'used' is declared but its value is never read. — remove it; " +
      "node scripts/unused-imports.mjs --fix removes the imports"] });
  assert.deepEqual(count(["docs/a.md"]), { unmeasured: null, violations: [] }, "no source changed: nothing to ask");
  writeFileSync(join(dir, "src/new.ts"), "export const a = 1;\n");
  assert.deepEqual(count(["src/new.ts"]), { unmeasured: null, violations: [] });
  assert.match(String(unusedImportViolations({ root: dir, changed: ["src/new.ts"], mergeBase: "no-such-ref" }).unmeasured), /no-such-ref/,
    "a count that could not run says so and refuses nothing");
});

test("W1-T19441: another repository's sources are left alone", (t) => {
  const { dir, read } = branch(t, { "src/new.ts": NEW_FILE });
  let asked = 0;
  const elsewhere = gitRepo({ scope: t });
  runCensusFix(elsewhere.dir, (_command, args) => {
    if (args.some((arg) => arg.endsWith("unused-imports.mjs"))) asked++;
    return { status: 0, stdout: "", stderr: "" };
  });
  assert.equal(asked, 0);
  assert.equal(read("src/new.ts"), NEW_FILE);
  assert.equal(addedUnusedDeclarations(dir, "origin/main").length, 1, "control: the check finds the names in this tree");
});

test("W1-T19441: a default import beside dead names, a namespace and a mixed list each keep what is used", (t) => {
  const { dir } = branch(t, {
    "src/a.ts": 'import four, { spare } from "./parts.js";\nexport const a = four;\n',
    "src/d.ts": 'import four, { spare, used } from "./parts.js";\nexport const d = used;\n',
    "src/e.ts": 'import four, * as parts from "./parts.js";\nexport const e = four;\n',
    "src/b.ts": 'import * as parts from "./parts.js";\nimport four, { used } from "./parts.js";\nexport const b = 1;\n',
    "src/c.ts": 'import {\n  other,\n  spare,\n  used,\n} from "./parts.js";\nexport const c = spare;\n',
  });
  const fixed = Object.fromEntries(unusedDeclarations(dir, ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"])
    .map(({ file, fixed }: { file: string; fixed: string }) => [file, fixed]));
  assert.deepEqual(fixed, {
    "src/a.ts": 'import four from "./parts.js";\nexport const a = four;\n',
    "src/b.ts": "export const b = 1;\n",
    "src/c.ts": 'import {\n  spare,\n} from "./parts.js";\nexport const c = spare;\n',
    "src/d.ts": 'import { used } from "./parts.js";\nexport const d = used;\n',
    "src/e.ts": 'import four from "./parts.js";\nexport const e = four;\n',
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
