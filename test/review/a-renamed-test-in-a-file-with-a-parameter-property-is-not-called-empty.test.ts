import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { detectTestTheater, judgeRubric } from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PATH = "test/sample.test.ts";
const IMPORTS = ['import assert from "node:assert/strict";', 'import { test } from "node:test";'];
/** Classes whose constructors declare fields: Node's type stripping refuses a file that holds one. */
const CLASSES: Record<string, string[]> = {
  "one parameter": ["class Held extends Error {", "  constructor(readonly status: number) { super(`held ${status}`); }", "}"],
  "several, over lines": ["class Clock {", "  constructor(", "    private readonly startMs: number, // the first reading",
    "    /* the step */ public stepMs = 1,", "    protected seen: Map<string, readonly string[]> = new Map([[\"a)\", []]]),", "  ) {}", "}"],
  "a parameter named after a modifier": ["class Named {", "  constructor(readonly: boolean, public override: string) { void readonly; }", "}"],
};

/** What the theater check says once line `at` of `before` reads `line`, with the whole file at the head. */
function judged(t: TestContext, before: string[], at: number, removed: number, added: string[]): boolean {
  const after = before.toSpliced(at, removed, ...added);
  const diff = [`diff --git a/${PATH} b/${PATH}`, `--- a/${PATH}`, `+++ b/${PATH}`, `@@ -1,${before.length} +1,${after.length} @@`,
    ...before.slice(0, at).map((line) => ` ${line}`), ...before.slice(at, at + removed).map((line) => `-${line}`),
    ...added.map((line) => `+${line}`), ...before.slice(at + removed).map((line) => ` ${line}`)].join("\n");
  assert.equal(detectTestTheater(diff), true, "control: the diff alone reads as theater, so the head file decides");
  const { dir } = ownedFixtureDir(t, "theater-head");
  mkdirSync(dirname(join(dir, PATH)), { recursive: true });
  writeFileSync(join(dir, PATH), after.join("\n"));
  return judgeRubric({ diff, headCheckoutDir: dir }).items.find(({ key }) => key === "test-theater")?.pass === false;
}

test("W1-T20343 criterion 1: a renamed test that asserts is cleared in a file with a parameter property", (t) => {
  for (const [name, lines] of Object.entries(CLASSES)) {
    const before = [...IMPORTS, ...lines, 'test("adds", () => {', "  assert.equal(add(1, 2), 3);", "});"];
    assert.equal(judged(t, before, before.length - 3, 1, ['test("adds two numbers", () => {']), false, name);
  }
});

test("W1-T20343 criterion 2: a new test that asserts nothing in a file with a parameter property is still theater", (t) => {
  for (const [name, lines] of Object.entries(CLASSES)) {
    const before = [...IMPORTS, ...lines];
    assert.equal(judged(t, before, before.length, 0, ['test("adds", () => {', "  add(1, 2);", "});"]), true, name);
  }
  const cast = [...IMPORTS, "const held = <number>1;", 'test("adds", () => {', "  assert.equal(add(1, 2), 3);", "});"];
  assert.equal(judged(t, cast, 3, 1, ['test("adds two numbers", () => {']), true, "a file that is still refused keeps the diff's answer");
});
