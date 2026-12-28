// @source-text-subject: typecheck injection in real-checkout runFixRung test callers.
// @census-reads: test/ — scans test callers, excluding helpers, for real-checkout fix rungs.
// REAL_CHECKOUT_FIX_RUNG_SLOT_GUARD
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const REWIRED = [
  "test/a-diff-coverage-red-on-the-prs-own-lines-takes-a-strike-not-a-refresh.test.ts",
  "test/the-fix-progress-judge-sees-the-red-it-rules-on.test.ts",
  "test/worker/check-body-coverage.test.ts",
];
const RUNG_IMPORT = /import\s*\{[^}]*\brunFixRung\b[^}]*\}\s*from\s*["']([^"']+)["']/;
const HELPER = /(?:^|\/)helpers\/run-task-test\.js$/;

function callsRungAtRoot(source: string): boolean {
  // Requiring an import keeps census fixtures that merely quote a call out of the population.
  return RUNG_IMPORT.test(source) && /\brunFixRung\s*\(/.test(source) &&
    /\b(?:worktreePath|headCheckoutDir)\s*:\s*(?:REPO_ROOT\b|process\.cwd\(\))/.test(source);
}

function offenders(files: ReadonlyMap<string, string>): string[] {
  return [...files].filter(([, source]) => callsRungAtRoot(source) &&
    !HELPER.test(source.match(RUNG_IMPORT)![1]!) && !/\bpartialRepairTypecheck\b/.test(source))
    .map(([file]) => file).sort();
}

test("W1-T18231 criterion 1: every real-checkout runFixRung caller injects a partial-repair typecheck port or imports the helper", () => {
  const paths = readdirSync(join(REPO_ROOT, "test"), { recursive: true, encoding: "utf8" })
    .map(path => path.replaceAll("\\", "/"))
    .filter(path => path.endsWith(".test.ts") && !path.startsWith("helpers/"));
  const files = new Map(paths.map(path => {
    const file = `test/${path}`;
    return [file, readFileSync(join(REPO_ROOT, file), "utf8")];
  }));
  assert.ok(files.size > 1000, "the guard must read the test population");
  for (const file of REWIRED) assert.ok(callsRungAtRoot(files.get(file)!), `the guard must see ${file}`);
  assert.deepEqual(offenders(files), [],
    "real-checkout fix rungs must inject partialRepairTypecheck or import runFixRung from the helper");
});

test("W1-T18231 criterion 2: a synthetic real-checkout caller without a typecheck port is named by the guard", () => {
  for (const file of REWIRED) {
    const source = readFileSync(join(REPO_ROOT, file), "utf8");
    const dropped = source.replace(/\bpartialRepairTypecheck\s*:\s*\{\s*typecheck\s*:\s*cleanTypecheckPort\s*\},?\s*/, "");
    assert.notEqual(dropped, source, `${file} must supply the port before the synthetic caller drops it`);
    const synthetic = `test/synthetic-${file.slice(file.lastIndexOf("/") + 1)}`;
    assert.deepEqual(offenders(new Map([[synthetic, dropped]])), [synthetic]);
  }
  const direct = 'import { runFixRung } from "#src/cli/commands/fix.js";\n';
  for (const field of ["worktreePath", "headCheckoutDir"]) {
    for (const root of ["REPO_ROOT", "process.cwd()"]) {
      const file = `test/synthetic-${field}-${root}.test.ts`;
      const call = `await runFixRung({ ${field}: ${root} });`;
      assert.deepEqual(offenders(new Map([[file, direct + call]])), [file]);
      assert.deepEqual(offenders(new Map([[file, direct +
        `await runFixRung({ ${field}: ${root}, partialRepairTypecheck: { typecheck: cleanTypecheckPort } });`]])), []);
      for (const helper of ["#test/helpers/run-task-test.js", "./helpers/run-task-test.js"]) {
        assert.deepEqual(offenders(new Map([[file, `import { runFixRung } from "${helper}";\n${call}`]])), []);
      }
    }
  }
  assert.deepEqual(offenders(new Map([["test/fixture.test.ts", direct +
    "await runFixRung({ worktreePath: scratch, reviewBase: { headCheckoutDir: scratch } });"]])), []);
  assert.deepEqual(offenders(new Map([["test/census.test.ts",
    'const fixture = "await runFixRung({ worktreePath: REPO_ROOT });";']])), []);
});

test("W1-T18231 criterion 3: the three rewired callers inject exactly the helper's clean typecheck port", () => {
  for (const file of REWIRED) {
    const source = readFileSync(join(REPO_ROOT, file), "utf8");
    assert.match(source, /import\s*\{\s*cleanTypecheckPort\s*\}\s*from\s*["']#test\/helpers\/run-task-test\.js["']/, file);
    const ports = [...source.matchAll(/\bpartialRepairTypecheck\s*:\s*\{([^}]*)\}/g)];
    assert.equal(ports.length, 1, `${file} injects one port bag`);
    assert.equal(ports[0]![1]!.replace(/\s/g, ""), "typecheck:cleanTypecheckPort", file);
  }
});
