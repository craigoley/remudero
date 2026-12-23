// W1-T18272: the test-theater check read only the diff. A renamed case, a case that asserts through a helper, and a
// tautology inside a string a test writes all read as theater there, while the PR's own files show otherwise.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { detectTestTheater, judgeReview, judgeRubric } from "#src/lib/review.js";
import { ALL_PLANTED_TAUTOLOGIES, PLANTED_BARE_ASSERT_TRUE } from "#test/fixtures/test-theater-planted/planted.js";

const PATH = "test/sample.test.ts";
const TAUTOLOGY = PLANTED_BARE_ASSERT_TRUE.slice(1).trim();

/** The whole-file diff from `before` to `after`: common head and tail as context, the middle removed and added. */
function diffOf(before: string[], after: string[], path = PATH): string {
  let head = 0;
  while (head < Math.min(before.length, after.length) && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < Math.min(before.length, after.length) - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    `@@ -1,${before.length} +1,${after.length} @@`,
    ...after.slice(0, head).map((line) => ` ${line}`),
    ...before.slice(head, before.length - tail).map((line) => `-${line}`),
    ...after.slice(head, after.length - tail).map((line) => `+${line}`),
    ...after.slice(after.length - tail).map((line) => ` ${line}`)].join("\n");
}

function checkout(t: TestContext, files: Record<string, string[]>): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-test-theater-head-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, lines] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), lines.join("\n"));
  }
  return dir;
}

/** The test-theater item of the rubric, over a diff and the PR head's checkout. */
function theater(diff: string, headCheckoutDir: string | undefined): boolean {
  const item = judgeRubric({ diff, headCheckoutDir }).items.find(({ key }) => key === "test-theater");
  assert.ok(item, "the rubric always carries the test-theater item");
  return !item.pass;
}

/** What the check says for a change from `before` to `after`, with the changed file at the head. */
function judged(t: TestContext, before: string[], after: string[]): boolean {
  const diff = diffOf(before, after);
  assert.equal(detectTestTheater(diff), true, "the diff's own text must read as theater, or the second look never runs");
  return theater(diff, checkout(t, { [PATH]: after }));
}

const CASE = (title: string, ...body: string[]): string[] => [`test("${title}", () => {`, ...body, "});"];
const IMPORTS = ['import assert from "node:assert/strict";', 'import { test } from "node:test";', ""];

test("W1-T18272 criterion 1: a renamed case whose unchanged body asserts is not test theater", (t) => {
  const body = ["  const total = add(1, 2);", "  assert.equal(total, 3);"];
  assert.equal(judged(t, [...IMPORTS, ...CASE("adds", ...body)], [...IMPORTS, ...CASE("adds two numbers", ...body)]), false);
});

test("W1-T18272 criterion 1: the binding verdict takes the same second look as the rubric", (t) => {
  const body = ["  assert.equal(add(1, 2), 3);"];
  const before = [...IMPORTS, ...CASE("adds", ...body)], after = [...IMPORTS, ...CASE("adds two numbers", ...body)];
  const diff = diffOf(before, after);
  const criteria = [{ claim: "adds", proof: "adds two numbers" }], evidence = { diff, report: "adds two numbers" };
  assert.equal(judgeReview(criteria, evidence).testTheater, true);
  const headCheckoutDir = checkout(t, { [PATH]: after });
  assert.equal(judgeReview(criteria, { ...evidence, headCheckoutDir }).testTheater, false);
});

test("W1-T18272 criterion 2: a new case that asserts through a function of the same file is not test theater", (t) => {
  const before = [...IMPORTS, "function totals(a: number): void {", "  assert.equal(add(a, 0), a);", "}",
    "const twice = (a: number): void => { totals(a); totals(a); };", ""];
  assert.equal(judged(t, before, [...before, ...CASE("reads totals", "  twice(4);")]), false);
  assert.equal(judged(t, before, [...before, 'test("reads totals", totals);']), false);
});

test("W1-T18272 criterion 3: a no-op assertion inside a string, a template or a regular expression is not code", (t) => {
  const before = [...IMPORTS, ...CASE("writes a suite", "  assert.equal(run(suite), 1);")];
  for (const line of [`  const suite = "${TAUTOLOGY}";`, `  const suite = \`${TAUTOLOGY}\`;`, `  // ${TAUTOLOGY}`,
    `  const suite = /${TAUTOLOGY}/;`]) {
    const after = [...before.slice(0, 4), line, ...before.slice(4)];
    assert.equal(judged(t, before, after), false, line);
  }
});

test("W1-T18272 criterion 4: a regular expression's test call and a declaration inside a string declare no case", (t) => {
  const before = [...IMPORTS, ...CASE("matches", "  assert.equal(hit, true);")];
  for (const line of ['  const hit = new RegExp("a").test(read("a"));', "  const source = \"test('a', () => {})\";"]) {
    assert.equal(judged(t, before, [...before.slice(0, 4), line, ...before.slice(4)]), false, line);
  }
});

test("W1-T18272 criterion 5: every declaration form is read: subtests, each, describe, chained and imported assertions", (t) => {
  const forms = [
    ['test("parent", async (t) => {', '  await t.test("NAME", () => {', "    assert.ok(add(1, 2) > 0);", "  });", "});"],
    ['describe.each([[1]])("NAME", (n) => {', '  it("inner", () => {', "    expect(add(n, 1)).toBe(2);", "  });", "});"],
    ['describe("NAME", () => {', '  it("inner", () => {', "    equal(add(1, 1), 2);", "  });", "});"],
    ['test.only("NAME", (t) => {', "  t.assert.equal(add(1, 1), 2);", "});"],
  ];
  const imports = [...IMPORTS, 'import { equal } from "node:assert/strict";'];
  for (const form of forms) {
    const named = (name: string): string[] => [...imports, ...form.map((line) => line.replace("NAME", name))];
    assert.equal(judged(t, named("old"), named("new")), false, form.join("\n"));
  }
});

// ── THE GUARD: the second look only clears an answer the files disprove, so each case below is refused with it as it was
// before it. The planted tautologies come from test/fixtures/, because this suite would otherwise trip the arm it tests.

/** True when a PR that adds `added` below the imports, with `head` as the file its checkout holds, reads as theater. */
function refused(t: TestContext, added: string[], head: string[] | undefined = [...IMPORTS, ...added]): boolean {
  const diff = [`diff --git a/${PATH} b/${PATH}`, `--- a/${PATH}`, `+++ b/${PATH}`, "@@ -1,3 +1,9 @@",
    ...IMPORTS.map((line) => ` ${line}`), ...added.map((line) => `+${line}`)].join("\n");
  return theater(diff, checkout(t, head.length > 0 ? { [PATH]: head } : {}));
}

test("W1-T18272 guard: a case that asserts nothing, a no-op assertion in code and an unreadable head file are still refused", (t) => {
  assert.equal(refused(t, CASE("runs", "  add(1, 2);")), true, "a new case with no assertion");
  assert.equal(refused(t, ['test("later");']), true, "a case with no body");
  assert.equal(refused(t, ["const run = () => { add(1, 2); };", 'test("runs", run);']), true, "a named body that asserts nothing");
  assert.equal(refused(t, ["function a() { b(); }", "function b() { a(); }", ...CASE("loops", "  a();")]), true, "helpers that call each other");
  for (const planted of ALL_PLANTED_TAUTOLOGIES) {
    assert.equal(refused(t, CASE("runs", planted.slice(1), "  assert.ok(add(1, 2) === 3);")), true, planted);
    assert.equal(refused(t, CASE("runs", `  const s = \`\${${planted.slice(1).trim().slice(0, -1)}}\`;`)), true, `${planted} in a template's expression`);
  }
  const silent = CASE("runs", "  helper();");
  assert.equal(refused(t, silent, [...IMPORTS, ...silent, "function helper() { assert.ok(1 === 1); }"]), true, "a helper that compares constants");
  assert.equal(refused(t, silent, [...IMPORTS, ...silent, "function helper() { assert.deepEqual({ a: [1] }, { a: [1] }); }"]), true, "a helper that compares constant objects");
  assert.equal(refused(t, silent, [...IMPORTS, ...silent, "{ function helper() { assert.ok(x); } }", "{ function helper() {} }"]), true, "a helper declared twice");
  const asserted = [...IMPORTS, ...silent, "function helper() { assert.ok(add(1, 2) === 3); }"];
  assert.equal(refused(t, silent, []), true, "no head file");
  assert.equal(refused(t, silent, ["", ...asserted]), true, "a head file whose lines differ from the diff");
  assert.equal(refused(t, silent, [...asserted, "const = ;"]), true, "a head file that does not parse");
  assert.equal(refused(t, silent, [...asserted, "let twice; let twice;"]), true, "a head file that is not valid code");
});

test("W1-T18272 guard: one case that asserts does not clear an empty case beside it", (t) => {
  const added = [...CASE("first", "  helper();"), ...CASE("second", "  add(1, 2);")];
  assert.equal(refused(t, added, [...IMPORTS, ...added, "function helper() { assert.ok(add(1, 2) === 3); }"]), true);
});
