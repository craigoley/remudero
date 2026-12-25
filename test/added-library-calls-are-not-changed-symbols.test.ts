import { strict as assert } from "node:assert";
import { test } from "node:test";
import { checkCallersAudited, judgeRubric, rubricAdvisorySection } from "#src/lib/review.js";

const REPORT = "Adjusted scratch handling. No docs update because this is reviewer-internal behavior.";

function contextCaller(file: string): string[] {
  return [
    `diff --git a/${file} b/${file}`,
    `+++ b/${file}`,
    "@@",
    " function existingReader(paths) {",
    "   return join(tmpdir(), paths);",
    " }",
    "-const label = 'old';",
    "+const label = 'new';",
  ];
}

test("added library calls in a new file produce no sibling section", () => {
  const diff = [
    "diff --git a/src/lib/new-scratch.ts b/src/lib/new-scratch.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/lib/new-scratch.ts",
    "@@ -0,0 +1,4 @@",
    "+const root = join(tmpdir(), 'scratch');",
    "+mkdirSync(root);",
    "+const dirs = [];",
    "+dirs.push(mkdtempSync(root));",
    ...contextCaller("src/lib/existing-reader.ts"),
  ].join("\n");
  assert.equal(checkCallersAudited(diff).pass, true);
  const rubric = judgeRubric({ diff, report: REPORT });
  assert.equal(rubric.failures.some((f) => f.key === "callers-audited"), false);
  assert.doesNotMatch(rubricAdvisorySection(rubric) ?? "", /untouched sibling call site/);
});

test("added-only calls in an existing file produce no sibling section", () => {
  const diff = [
    ...contextCaller("src/lib/existing-reader.ts"),
    "@@",
    "+const extra = join(tmpdir(), 'extra');",
  ].join("\n");
  assert.equal(checkCallersAudited(diff).pass, true);
});

test("call additions and deletions in different files are not a changed call", () => {
  const diff = [
    "diff --git a/src/lib/removed.ts b/src/lib/removed.ts",
    "+++ b/src/lib/removed.ts",
    "@@",
    "-const old = join(tmpdir(), 'old');",
    "diff --git a/src/lib/added.ts b/src/lib/added.ts",
    "+++ b/src/lib/added.ts",
    "@@",
    "+const added = join(tmpdir(), 'new');",
    ...contextCaller("src/lib/existing-reader.ts"),
  ].join("\n");
  assert.equal(checkCallersAudited(diff).pass, true);
});

test("a changed definition still names an untouched sibling call", () => {
  const diff = [
    "diff --git a/src/lib/reader.ts b/src/lib/reader.ts",
    "+++ b/src/lib/reader.ts",
    "@@",
    "-export function read(paths) {",
    "+export function read(paths, options) {",
    "   return paths;",
    " }",
    "@@",
    " function oldReader(paths) {",
    "   return read(paths);",
    " }",
  ].join("\n");
  const verdict = checkCallersAudited(diff);
  assert.equal(verdict.pass, false);
  assert.match(verdict.reason, /read\(\) at src\/lib\/reader.ts::oldReader/);
});

/** One file that changes a line calling something and leaves another caller of it alone. */
const changedCall = (before: string, after: string, untouched: string) => [
  "diff --git a/src/lib/reader.ts b/src/lib/reader.ts",
  "+++ b/src/lib/reader.ts",
  "@@",
  " function changedReader(paths) {",
  `-  ${before}`,
  `+  ${after}`,
  " }",
  "@@",
  " function untouchedReader(paths) {",
  `   ${untouched}`,
  " }",
].join("\n");

test("a changed line that calls the language or Node names no sibling", () => {
  const cases: [string, string, string][] = [
    ["return join(dir, 'raw');", "return join(dir, name);", "return join(dir, 'pack');"],
    ["if (/^a$/.test(text)) return 1;", "if (/^b$/.test(text)) return 1;", "if (/^c$/.test(text)) return 2;"],
    ["const seen = new Set(old);", "const seen = new Set(paths);", "return new Set();"],
    ["return paths.filter(Boolean);", "return paths?.filter(keep);", "return paths.filter((path) => path !== skipped);"],
    ["assert.equal(a, 1);", "assert.equal(a, 2);", "assert.equal(b, 1);"],
    ["return JSON.stringify(old);", "return JSON.stringify(paths);", "return JSON.stringify(other);"],
    ["test('old', run);", "test('new', run);", "test('other', run);"],
    ["return paths as (string)[];", "return names as (string)[];", "return others as (string)[];"],
  ];
  for (const [before, after, untouched] of cases) {
    const verdict = checkCallersAudited(changedCall(before, after, untouched));
    assert.equal(verdict.pass, true, `${after} ${verdict.reason}`);
  }
});

test("a changed call to the repository's own function or method still names its sibling", () => {
  const cases: [string, string, string, RegExp][] = [
    ["return openUnion(paths);", "return openUnion(paths, 30);", "return openUnion(paths);", /openUnion\(\) at .*::untouchedReader/],
    ["return deps.armPr(pr);", "return deps.armPr(pr, head);", "return deps.armPr(pr);", /armPr\(\) at .*::untouchedReader/],
    // `readFileSync` belongs to Node only on its own or on `fs`, not on another object.
    ["return store.readFileSync(id);", "return store.readFileSync(id, true);", "return store.readFileSync(id);", /readFileSync\(\) at .*::untouchedReader/],
  ];
  for (const [before, after, untouched, named] of cases) {
    const verdict = checkCallersAudited(changedCall(before, after, untouched));
    assert.equal(verdict.pass, false, after);
    assert.match(verdict.reason, named);
  }
  assert.equal(checkCallersAudited(changedCall("return fs.readFileSync(id);", "return fs.readFileSync(id, 'utf8');", "return fs.readFileSync(id);")).pass, true);
});
