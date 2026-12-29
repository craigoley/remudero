import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runMeasurementCadenceReport } from "#src/lib/measurement-cadence.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function sourceImport(bindings: string, specifier: string): string {
  return `import { ${bindings} } from ${JSON.stringify(specifier)};\n`;
}

function findings(t: TestContext, caller: string, command = false): Set<string> {
  const { dir } = ownedFixtureDir(t, "adoption-scanner");
  const files = {
    "src/lib/target.ts": "export function target() { return 1; }\nexport function uncalled() {}\nexport interface Options {}\n",
    "src/run-task.ts": command
      ? sourceImport("run, type Options", "./cli/commands/run.js") + 'run();\n'
      : caller,
    ...(command ? { "src/cli/commands/run.ts": caller } : {}),
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const result = runMeasurementCadenceReport({
    stateDir: join(dir, "state"), cwd: dir, checkoutDir: dir, escalate: false,
    gitLog: () => ({ dump: "", ref: "fixture" }),
    shipDateFor: () => "2026-01-01T00:00:00Z",
  });
  assert.ok(result.adoptionReport);
  return new Set(result.adoptionReport.findings
    .filter((finding) => finding.shape === "symbol-no-caller")
    .map((finding) => finding.mechanism));
}

const imported = sourceImport("target", "./lib/target.js");

test("W1-T15975 criterion 1: a call after a regular expression that holds a quote is a caller", (t) => {
  for (const expression of ["/[']/", '/["/]/', '/="/']) {
    const found = findings(t, imported + `const pattern = ${expression};\ntarget();\n`);
    assert.deepEqual([...found], ["uncalled"]);
  }
});

test("W1-T15975 criterion 2: a call inside a template interpolation is a caller", (t) => {
  for (const expression of [
    '`result: ${target()}`',
    '`outer ${`inner ${({ value: target() }).value}`} tail`',
    '`first ${1} second ${target()} tail`',
    '`result: ${/[/\"]/.test("x") ? target() : 0}`',
  ]) {
    assert.deepEqual([...findings(t, imported + `console.log(${expression});`)], ["uncalled"]);
  }
});

test("W1-T15975 criterion 3: a call reached through a command module with a type import beside it is a caller", (t) => {
  const caller = [
    'const pattern = /["]/;',
    sourceImport("target, type Options", "../../lib/target.js"),
    'export function run() { return target(); }',
    `export type { Options } from ${JSON.stringify("../../lib/target.js")};`,
  ].join("\n");
  assert.deepEqual([...findings(t, caller, true)], ["uncalled"]);
});

test("W1-T15975 criterion 4: a name written only as text is not a caller", (t) => {
  for (const text of [
    '"target()"', "'target()'", '`target() ${1} target()`',
    '/* target() */ 1', '// target()\n1', '/target\\(\\)/',
    '`outer ${`target()`} target()`',
  ]) {
    assert.deepEqual([...findings(t, imported + `console.log(${text});`)].sort(), ["target", "uncalled"]);
  }
});

test("W1-T15975 criterion 5: an export that nothing calls is still reported", (t) => {
  assert.deepEqual([...findings(t, imported + 'target();')], ["uncalled"]);
});

test("division and comments preserve the following caller", (t) => {
  assert.deepEqual([...findings(t, imported + [
    'const ratio = (12 / 3) / 2;',
    'const pattern = /[\"/*]/; // target is below',
    '/* a multiline comment\r\n with target() as text */',
    'target();',
  ].join("\n"))], ["uncalled"]);
});
