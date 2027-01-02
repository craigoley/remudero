// @source-text-subject: TypeScript expression statements across tracked src/ files.
// @census-reads: src/**/*.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
// @ts-expect-error the executable .mjs module has no declaration file.
import { bareIdentifierCensus, evaluateCensusPrecheck, PRECHECK_PARITY } from "#scripts/census-precheck.mjs";
import { assertInspected } from "#test/helpers/inspected-population.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T13467 criterion 1: every tracked src TypeScript file has no bare identifier statement", (t) => {
  const files = execFileSync("git", ["ls-files", "-z", "--", "src"], {
    cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 1 << 28,
  })
    .split("\0").filter((file) => file.endsWith(".ts"));
  const result = bareIdentifierCensus({ root: REPO_ROOT });
  t.diagnostic(`parsed ${result.parsed} of ${files.length} tracked src TypeScript files`);
  assertInspected("tracked src TypeScript files", result.parsed, files.length);
  assert.deepEqual(result.violations, [], `bare identifier statements: ${result.violations.join(", ")}`);
});

test("W1-T13467 criterion 2: precheck models the census and refuses added bare identifier statements", () => {
  const suite = "test/rules/no-source-statement-is-a-bare-identifier-that-does-nothing.test.ts";
  assert.equal(typeof PRECHECK_PARITY[suite]?.modeled, "function");
  const file = "src/lib/daemon.ts";
  const input = (head: string | null, base: string | null) => ({
    changed: [file], readHead: (path: string) => path === file ? head : null,
    readBase: (path: string) => path === file ? base : null,
    measuredFiles: [], testFiles: [], srcFiles: [],
  });
  const evaluate = (head: string | null, base: string | null) => evaluateCensusPrecheck(input(head, base));
  const clean = "function run() {\n  release(outcome);\n}\n";
  const dirty = "function run() {\n  release(outcome);\n  outcome;\n}\n";
  assert.deepEqual(PRECHECK_PARITY[suite].modeled(input(dirty, clean)), [
    "bare-identifier: src/lib/daemon.ts:3 — remove the identifier expression statement that does nothing",
  ]);
  assert.deepEqual(evaluate(clean, clean), []);
  assert.deepEqual(evaluate(dirty, clean), [
    "bare-identifier: src/lib/daemon.ts:3 — remove the identifier expression statement that does nothing",
  ]);
  assert.equal(evaluate(dirty, null).length, 1);
  assert.deepEqual(evaluate(clean, dirty), []);
  assert.deepEqual(evaluate(null, dirty), []);
  assert.deepEqual(evaluate(dirty, dirty), []);
  assert.equal(evaluate(dirty.replace("  outcome;", "  outcome; outcome;"), dirty).length, 1);
  assert.equal(evaluate("missing at head", "declared").length, 2,
    "parser recovery still exposes the added identifier statements in unquoted fixture text");
  assert.deepEqual(evaluate('"missing at head";', '"declared";'), []);
});

test("W1-T13467 criterion 3: the positive control names its file and line without flagging continuations", () => {
  const file = "src/bare-identifier-control.ts";
  const text = [
    "// positive control",
    "outcome;",
    "function nested() {",
    "  outcome;",
    "}",
    "const value = ready ? left :",
    "  outcome;",
    "const {",
    "  outcome",
    "} = source;",
    "const sql = `SELECT",
    "outcome;",
    "`;",
    "void outcome;",
    "release(outcome);",
    "value = outcome;",
  ].join("\n");
  const result = bareIdentifierCensus({ root: REPO_ROOT, files: [file], read: () => text });
  assert.equal(result.parsed, 1);
  assert.deepEqual(result.violations, [`${file}:2`, `${file}:4`]);
  const recovered = bareIdentifierCensus({ root: REPO_ROOT, files: [file], read: () => "missing at head" });
  assert.equal(recovered.parsed, 1);
  assert.deepEqual(recovered.violations, [`${file}:1`, `${file}:1`, `${file}:1`]);
});

test("W1-T20794 criterion 2: the bare identifier census preserves parser verdicts without type checking", () => {
  const sources: Record<string, string> = {
    // Type-invalid but syntactically valid: a type checker would reject both declarations.
    "src/ill-typed-control.ts": 'const count: number = "text";\nundeclared;\nrelease(count);\n',
    "src/malformed-control.ts": "outcome;\nfunction broken( {\n",
  };
  const census = (ignoreParseErrors: boolean) => bareIdentifierCensus({
    root: REPO_ROOT, ignoreParseErrors, files: Object.keys(sources), read: (file: string) => sources[file],
  });
  assert.deepEqual(census(false), {
    parsed: 2, violations: ["src/ill-typed-control.ts:2", "src/malformed-control.ts:1"],
  });
  assert.deepEqual(census(true), { parsed: 2, violations: ["src/ill-typed-control.ts:2"] });
});
