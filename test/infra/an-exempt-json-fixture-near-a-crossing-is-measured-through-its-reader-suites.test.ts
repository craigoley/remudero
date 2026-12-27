import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error The JavaScript census is outside the TypeScript project.
const { main, EXEMPT_MARKER } = (await import("#scripts/expiring-fixture-census.mjs")) as {
  main: (options: Record<string, unknown>) => Promise<number>;
  EXEMPT_MARKER: string;
};

type SuiteResult = { passed: boolean; pass: number; tests: number } | { error: Error };
type RunSuites = (files: string[], days: number) => Map<string, SuiteResult>;

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-05T06:00:00Z");
const STALE_DAYS = 14;
const CONTROL = 0.001;
const SHIFT = 2;
const FIXTURE = "test/fixtures/synthetic/near.json";
const OTHER_FIXTURE = "test/fixtures/synthetic/also-near.json";
const READER = "test/synthetic-reader.test.ts";
const OTHER_READER = "test/infra/other-synthetic-reader.test.ts";
const MARKED_SUITE = "test/marked-ts.test.ts";
const GREEN = { passed: true, pass: 15, tests: 15 };
const RED = { passed: false, pass: 14, tests: 15 };
const MARKER = `// ${EXEMPT_MARKER} -- outcome does not depend on age`;

const stamp = (daysLeft: number) => new Date(NOW + (daysLeft - STALE_DAYS) * DAY).toISOString();
const json = (daysLeft = 0.5) => JSON.stringify({ updated_at: stamp(daysLeft) }, null, 2);
const reader = (...paths: string[]) => `${MARKER}\n${paths.map((path) => `loadJson(${JSON.stringify(path)});`).join("\n")}`;
const allGreen: RunSuites = (files) => new Map(files.map((file) => [file, GREEN]));

async function census(texts: Record<string, string>, runSuites: RunSuites = allGreen) {
  const calls: Array<[string[], number]> = [];
  const output: string[] = [];
  const code = await main({
    execFile: (command: string, args: string[]) => {
      if (command === "node") return JSON.stringify({ staleDays: STALE_DAYS });
      return args[0] === "ls-files" && args[1] === "test/*.test.ts"
        ? Object.keys(texts).filter((file) => file.endsWith(".test.ts")).join("\n")
        : "";
    },
    listJsonFixtures: () => Object.keys(texts).filter((file) => file.endsWith(".json")),
    readFile: (path: string) => path === "scripts/json-fixture-iso-classification.json" ? "[]" : texts[path],
    now: () => NOW,
    log: (line: string) => output.push(line),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: {},
    env: {},
    runSuites: (files: string[], days: number) => {
      calls.push([files, days]);
      return runSuites(files, days);
    },
  });
  return { code, calls, lines: output.join("\n").split("\n") };
}

const exemptLine = (lines: string[], file: string) => lines.find((line) => line.startsWith(`    - ${file}:`));
const measured = (file: string, verdict: string) => `    - ${file}:2  ${verdict}`;
const PASSED = "shifted_passed -- 15/15 pass with Date.now shifted +2d";
const CONFIRMED = "confirmed -- 14/15 pass with Date.now shifted +2d";

test("W1-T19066 criterion 1: an exempt JSON fixture inside the 24 h tier runs its reader suite shifted and prints the verdict on its exempt line", async () => {
  const { calls, lines } = await census({
    [FIXTURE]: json(),
    [OTHER_FIXTURE]: json(1),
    [READER]: reader(FIXTURE),
    [OTHER_READER]: reader("../fixtures/synthetic/near.json", OTHER_FIXTURE),
  });
  assert.deepEqual(calls, [[[READER, OTHER_READER], CONTROL], [[READER, OTHER_READER], SHIFT]]);
  assert.equal(exemptLine(lines, FIXTURE), measured(FIXTURE, PASSED));
  assert.equal(exemptLine(lines, OTHER_FIXTURE), `    - ${OTHER_FIXTURE}:2`);
});

test("W1-T19066 criterion 2: a red reader under an exempt JSON crossing prints confirmed on its exempt line", async () => {
  const { lines } = await census({
    [FIXTURE]: json(),
    [READER]: reader(FIXTURE),
    [OTHER_READER]: reader(FIXTURE),
  }, (files, days) => days === CONTROL ? allGreen(files, days) : new Map<string, SuiteResult>([
    [READER, { error: new Error("reader timed out") }],
    [OTHER_READER, RED],
  ]));
  assert.equal(exemptLine(lines, FIXTURE), measured(FIXTURE, CONFIRMED));
});

test("W1-T19066 criterion 3: two exempt JSON fixtures sharing one reader run that reader once per phase", async () => {
  const { calls, lines } = await census({ [FIXTURE]: json(), [OTHER_FIXTURE]: json(), [READER]: reader(FIXTURE, OTHER_FIXTURE) });
  assert.deepEqual(calls, [[[READER], CONTROL], [[READER], SHIFT]]);
  assert.equal(exemptLine(lines, FIXTURE), measured(FIXTURE, PASSED));
  assert.equal(exemptLine(lines, OTHER_FIXTURE), measured(OTHER_FIXTURE, PASSED));
});

test("W1-T19066 criterion 4: a confirmed reader under an exempt JSON crossing still exits 0", async () => {
  const { code, lines } = await census({ [FIXTURE]: json(), [READER]: reader(FIXTURE) }, (files, days) =>
    new Map(files.map((file) => [file, days === CONTROL ? GREEN : RED])));
  assert.equal(exemptLine(lines, FIXTURE), measured(FIXTURE, CONFIRMED));
  assert.equal(code, 0);
});

test("W1-T19066 criterion 5: a marked .test.ts suite keeps its exempt line and shifted verdict", async () => {
  const { code, lines } = await census({
    [FIXTURE]: json(),
    [READER]: reader(FIXTURE),
    [MARKED_SUITE]: `${MARKER}\nupdated_at: "${stamp(0.5)}",\n`,
  }, (files, days) => {
    if (files.includes(READER)) throw new Error("reader batch timed out");
    return new Map(files.map((file) => [file, days === CONTROL ? GREEN : RED]));
  });
  assert.equal(exemptLine(lines, MARKED_SUITE), measured(MARKED_SUITE, CONFIRMED));
  assert.equal(exemptLine(lines, FIXTURE), measured(FIXTURE, "run_error -- Error: reader batch timed out"));
  assert.equal(code, 0);
});

test("an exempt JSON reader that fails its control leaves the fixture without a shifted verdict", async () => {
  const { calls, code, lines } = await census({
    [FIXTURE]: json(),
    [READER]: reader(FIXTURE),
    [OTHER_READER]: reader(FIXTURE),
  }, (files) => new Map(files.map((file) => [file, file === READER ? GREEN : RED])));
  assert.deepEqual(calls, [[[READER, OTHER_READER], CONTROL], [[READER], SHIFT]]);
  assert.equal(exemptLine(lines, FIXTURE), measured(FIXTURE, "run_error -- suite failed the +0.001d clock control (14/15 pass)"));
  assert.equal(code, 0);
});
