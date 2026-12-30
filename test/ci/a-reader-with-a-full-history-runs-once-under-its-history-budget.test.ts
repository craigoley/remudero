import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { FAST_GATE_CENSUS_REMEASURE_MARGIN } from "#src/lib/ci-parity.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
// @ts-ignore executable gate module.
import { censusReaderHistoryKey, censusReaderHistoryPath, runCensusSuitesViaChild } from "#scripts/census-precheck.mjs";

// @census-reads: none — the input context is supplied independently of the checkout.
const FILE = "test/reader.test.ts";
const PASS = "TAP version 13\nok 1 - reader works\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";

function drive(t: TestContext, runs: number[], times: number[], mode?: string) {
  const bounds: number[] = [];
  const lines: string[] = [];
  const setting = "RMD_CENSUS_READER_HISTORY";
  const home = ownedFixtureDir(t, "reader-full-history").dir;
  mkdirSync(join(home, "test"));
  writeFileSync(join(home, FILE), ""); 
  for (const [key, value] of Object.entries({ HOME: home, USERPROFILE: home, [setting]: mode })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (runs.length) {
    const path = censusReaderHistoryPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, runs: { [censusReaderHistoryKey(FILE)]: runs } }));
  }
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const failing = runCensusSuitesViaChild({
    root: home, files: [FILE],
    readerRuntimePolicy: { floorMs: 1000, multiple: 4, remeasureMargin: FAST_GATE_CENSUS_REMEASURE_MARGIN },
    priority: { wrap: (file: string, args: string[]) => ({ file, args }) },
    now: () => times.shift()!,
    readContext: () => "stable-inputs",
    run: (_file: string, _args: string[], options: { timeout: number }) => {
      bounds.push(options.timeout);
      return { status: 0, stdout: PASS };
    },
  });
  assert.deepEqual(failing, []);
  return { bounds, lines };
}

test("W1-T12167 criterion 1: a full history budgets one run by default", (t) => {
  const { bounds, lines } = drive(t, Array(9).fill(2000), [0, 5000, 5001, 5002, 10002]);
  assert.deepEqual(bounds, [8000]);
  assert.ok(lines.some((line) => line.includes('"budgetSource":"history"')));
});

test("W1-T12167 criterion 2: short and missing histories calibrate and qualify", async (t) => {
  for (const count of [8, 0]) {
    await t.test(`${count} measurements`, (scope) => {
      const { bounds } = drive(scope, Array(count).fill(2000), [0, 5000, 5001, 5002, 10002]);
      assert.deepEqual(bounds, [120000, 20000]);
    });
  }
});

test("W1-T12167 criterion 3: a passing overrun names the reason and falls back", (t) => {
  const { bounds, lines } = drive(t, Array(9).fill(1000), [0, 5000, 5001, 10001, 10002, 10003, 15003]);
  assert.deepEqual(bounds, [4000, 120000, 20000]);
  assert.match(lines.find((line) => line.startsWith("census-reader-history-fallback: ")) ?? "",
    /took 5000ms against its 4000ms history budget/);
});

test("W1-T12167 criterion 4: shadow reports the history budget and still qualifies", (t) => {
  const { bounds, lines } = drive(t, Array(9).fill(2000), [0, 5000, 5001, 5002, 10002], "shadow");
  assert.deepEqual(bounds, [120000, 20000]);
  const shadow = lines.find((line) => line.startsWith("census-reader-history-shadow: ")) ?? "";
  assert.match(shadow, /"historyBudgetMs":8000/);
  assert.match(shadow, /"wouldFit":true/);
});
