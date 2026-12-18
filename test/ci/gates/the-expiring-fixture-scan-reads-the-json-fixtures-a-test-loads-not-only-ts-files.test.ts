// @not-a-rule-suite: exercises the census against a temporary fixture tree.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob } from "node:path";
import { test, type TestContext } from "node:test";

type ExecFile = (command: string, args: string[]) => string;
type Row = { file: string; line: number; field: string; stamp: string };
type ScanOptions = { files: string[]; readFile: (file: string) => string; now: number; thresholdDays: number };
type ScanResult = {
  populationByFile: Record<string, number>;
  reported: Row[];
  exempt: Row[];
  alreadyExpired: Row[];
};

// @ts-expect-error The executable .mjs module has no declarations.
const { censusExpiringFixtures, listTrackedFixtures, main, RECORDED_POPULATION_BY_FILE } = (await import("#scripts/expiring-fixture-census.mjs")) as {
  censusExpiringFixtures(options: ScanOptions): ScanResult;
  listTrackedFixtures(execFile: ExecFile): string[];
  main(options: {
    execFile: ExecFile;
    listFiles: () => string[];
    readFile: ScanOptions["readFile"];
    now: () => number;
    log: (message: string) => void;
    assertAged: () => void;
    assertComplete: () => void;
    recordedPopulationByFile: Record<string, number>;
    env: NodeJS.ProcessEnv;
    runSuites: (files: string[]) => never;
  }): Promise<number>;
  RECORDED_POPULATION_BY_FILE: Readonly<Record<string, number>>;
};

const DAY = 86_400_000;
const NOW = Date.parse("2026-08-01T12:00:00Z");
const STALE_DAYS = 14;
const JSON_FILE = "test/fixtures/rest-pulls/pulls.json";
const TS_FILE = "test/open-prs-rest.test.ts";

const daysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();
const jsonFixture = (stamp: string) => JSON.stringify({ updated_at: stamp }, null, 2);

function fixtureTree(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "rmd-census-json-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, body] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }

  const readFile = (file: string) => readFileSync(join(root, file), "utf8");
  const execFile: ExecFile = (command, args) => {
    if (command === "node") return JSON.stringify({ staleDays: STALE_DAYS });
    assert.equal(command, "git");
    assert.equal(args[0], "ls-files");
    // Without glob magic, Git's pathspec * also matches across directory separators.
    const patterns = args.slice(1).map((pattern) => pattern.replace("/*", "/**/*"));
    return Object.keys(files).sort().filter((file) => patterns.some((pattern) => matchesGlob(file, pattern))).join("\n");
  };
  return { readFile, execFile };
}

async function runCensus(t: TestContext, files: Record<string, string>, recordedPopulationByFile = {}) {
  const tree = fixtureTree(t, files);
  const output: string[] = [];
  const code = await main({
    ...tree,
    listFiles: () => listTrackedFixtures(tree.execFile),
    now: () => NOW,
    log: (message) => output.push(message),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile,
    env: { CENSUS_MAIN_BRANCH_RUN: "1" },
    runSuites: (files) => assert.fail(`unexpected shifted suite: ${files.join(", ")}`),
  });
  return { code, report: output.join("\n") };
}

test("the census measures a clock-aged stamp inside a JSON fixture", async (t) => {
  const body = jsonFixture(daysAgo(3));
  const { code, report } = await runCensus(t, {
    [JSON_FILE]: body,
    "test/fixtures/pull.json": body,
    "test/fixtures/pull.txt": body,
    "test/data/pull.json": body,
  });
  assert.equal(code, 0);
  assert.match(report, /OK -- 2 fixture stamp\(s\) measured/);
});

test("a JSON fixture stamp inside the margin is reported as a crossing", async (t) => {
  const stamp = daysAgo(13.5);
  const { code, report } = await runCensus(t, { [JSON_FILE]: jsonFixture(stamp) });
  assert.equal(code, 1);
  assert.match(report, /BLOCKED -- 1 fixture\(s\) CROSS/);
  assert.ok(report.includes(`${JSON_FILE}:2  updated_at="${stamp}"`));
  assert.match(report, /\(0\.5d\)/);
  assert.doesNotMatch(report, /run_error/);
});

test("a JSON fixture stamp already past its threshold is counted and never reported", async (t) => {
  const { code, report } = await runCensus(t, { [JSON_FILE]: jsonFixture(daysAgo(20)) });
  assert.equal(code, 0);
  assert.match(report, /OK -- 1 fixture stamp\(s\) measured, none crossing/);
  assert.match(report, /1 stamp\(s\) are already past their threshold/);
  assert.ok(!report.includes(JSON_FILE));
});

test("the census measures the same .ts population after the JSON scan", (t) => {
  const ts = [
    `const crossing = { lastActivityAt: "${daysAgo(10)}" };`,
    "// expiring-fixture: exempt -- the fixture exercises staleness",
    `const waived = { updatedAt: "${daysAgo(12)}" };`,
    `const expired = { lastActivityAt: "${daysAgo(20)}" };`,
  ].join("\n");
  const tree = fixtureTree(t, { [TS_FILE]: ts, [JSON_FILE]: jsonFixture(daysAgo(20)) });
  const scan = (files: string[]) => censusExpiringFixtures({ files, readFile: tree.readFile, now: NOW, thresholdDays: STALE_DAYS });
  const before = scan([TS_FILE]);
  const after = scan(listTrackedFixtures(tree.execFile));
  assert.deepEqual(before.populationByFile, { [TS_FILE]: 3 });
  assert.deepEqual(after.populationByFile, { [TS_FILE]: 3, [JSON_FILE]: 1 });
  for (const key of ["reported", "exempt", "alreadyExpired"] as const) {
    assert.equal(before[key].length, 1);
    assert.deepEqual(after[key].filter((row) => row.file === TS_FILE), before[key]);
  }
});

test("the recorded population ratchet still refuses a dropped fixture file", async (t) => {
  assert.equal(RECORDED_POPULATION_BY_FILE[TS_FILE], 1);
  const { code, report } = await runCensus(t, { [JSON_FILE]: jsonFixture(daysAgo(20)) }, {
    [TS_FILE]: RECORDED_POPULATION_BY_FILE[TS_FILE],
    [JSON_FILE]: 1,
  });
  assert.equal(code, 1);
  assert.match(report, /BLOCKED -- 1 file\(s\) dropped below the recorded fixture population/);
  assert.ok(report.includes(`${TS_FILE}: measured 0 stamp(s), recorded 1 (1 missing)`));
});
