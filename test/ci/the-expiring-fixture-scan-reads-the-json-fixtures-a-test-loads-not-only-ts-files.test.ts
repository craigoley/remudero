import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

// @source-text-subject — the census under test reads fixture TEXT; every tree here is synthetic.
// @census-reads: none — every tree this suite scans is one it wrote.
type Row = { file: string; line: number; field: string; stamp: string; daysLeft: number; unnamedReader?: boolean; verification?: unknown };
type Census = {
  population: number;
  populationByFile: Record<string, number>;
  reported: Row[];
  exempt: Row[];
  alreadyExpired: Row[];
};
const {
  censusExpiringFixtures,
  listJsonFixtureFiles,
  main,
  refusePopulationDrop,
  // @ts-expect-error The JavaScript census is outside the TypeScript project.
} = (await import("#scripts/expiring-fixture-census.mjs")) as {
  censusExpiringFixtures: (o: {
    files: string[];
    readFile: (p: string) => string;
    now: number;
    thresholdDays: number;
  }) => Census;
  listJsonFixtureFiles: (root?: string) => string[];
  main: (o: Record<string, unknown>) => Promise<number>;
  refusePopulationDrop: (
    current: Record<string, number>,
    recorded?: Record<string, number>,
  ) => Array<{ file: string; current: number; recorded: number; missing: number }>;
};

const DAY = 86_400_000;
const NOW = Date.parse("2030-01-15T12:00:00Z");
const STALE_DAYS = 14;
const JSON_FIXTURE = "test/fixtures/synthetic/open-prs.json";
const READER = "test/synthetic-reader.test.ts";

const iso = (ageDays: number) => new Date(NOW - ageDays * DAY).toISOString();
const jsonWith = (ageDays: number) => `[\n  {\n    "number": 7,\n    "updated_at": "${iso(ageDays)}"\n  }\n]\n`;
const reader = (extra = "") => `${extra}const rows = loadJson("${JSON_FIXTURE}");\n`;

function census(files: Record<string, string>): Census {
  return censusExpiringFixtures({
    files: Object.keys(files),
    readFile: (p) => files[p] as string,
    now: NOW,
    thresholdDays: STALE_DAYS,
  });
}

async function runJsonCensus(tree: Record<string, string>, inherited = false) {
  const output: string[] = [];
  const runs: string[][] = [];
  const code = await main({
    execFile: (command: string, args: string[]) => {
      if (command === "node") return JSON.stringify({ staleDays: STALE_DAYS });
      assert.equal(command, "git");
      if (args[0] === "ls-files") {
        return args.includes("-z")
          ? Object.keys(tree).filter(file => file.endsWith(".json")).join("\0")
          : Object.keys(tree).filter(file => file.endsWith(".test.ts")).join("\n");
      }
      if (args[0] === "rev-parse") return "base";
      assert.equal(args[0], "show");
      return tree[args[1].slice("base:".length)];
    },
    listJsonFixtures: () => Object.keys(tree).filter(file => file.endsWith(".json")),
    readFile: (file: string) => file === "scripts/json-fixture-iso-classification.json" ? "[]" : tree[file],
    now: () => NOW,
    log: (message: string) => output.push(message),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: {},
    baseRefOverride: inherited ? "base" : undefined,
    env: { CENSUS_MAIN_BRANCH_RUN: "1", RMD_CI_REPORT: "1" },
    runSuites: (files: string[]) => {
      runs.push(files);
      return new Map(files.map(file => [file, { passed: true, pass: 1, tests: 1 }]));
    },
  });
  return { code, runs, report: output.join("\n") };
}

test("W1-T19162 criterion 1: a JSON fixture no test names is reported, not silently exempt", () => {
  for (const source of [undefined, "const rows = loadRows();", reader().replace(JSON_FIXTURE, "test/fixtures/other.json")]) {
    const result = census({
      [JSON_FIXTURE]: jsonWith(10),
      ...(source === undefined ? {} : { [READER]: `// expiring-fixture: exempt -- shape only\n${source}` }),
    });
    assert.equal(result.reported.length, 1);
    const crossing = result.reported[0];
    assert.equal(crossing.unnamedReader, true);
    assert.equal(crossing.file, JSON_FIXTURE);
    assert.equal(crossing.field, "updated_at");
    assert.equal(crossing.line, 4);
    assert.equal(crossing.daysLeft, 4);
    assert.equal(crossing.verification, undefined);
    assert.deepEqual(result.exempt, []);
  }
});

test("W1-T19162 criterion 2: an unnamed-reader JSON crossing inside the 24 hour tier blocks the run", async () => {
  const tree = { [JSON_FIXTURE]: jsonWith(13.5) };
  assert.equal(census(tree).reported[0]?.unnamedReader, true);
  for (const inherited of [false, true]) {
    const result = await runJsonCensus(tree, inherited);
    assert.equal(result.code, 1, "even an inherited unnamed crossing blocks inside 24 hours");
    assert.match(result.report, /BLOCKED/);
    assert.ok(result.report.includes(`${JSON_FIXTURE}:4`));
    assert.deepEqual(result.runs, [], "JSON has no shifted suite proof");
    assert.doesNotMatch(result.report, /shifted_passed|confirmed|exempted by marker/);
    assert.doesNotMatch(result.report, /::warning /, "a blocked inherited crossing is not advertised as uncharged");
  }
});

test("W1-T19162 criterion 3: an unnamed-reader JSON crossing outside the 24 hour tier is listed and does not block", async () => {
  for (const daysLeft of [1, 4, 7]) {
    const tree = { [JSON_FIXTURE]: jsonWith(STALE_DAYS - daysLeft) };
    assert.equal(census(tree).reported[0]?.unnamedReader, true);
    const result = await runJsonCensus(tree);
    assert.equal(result.code, 0);
    assert.match(result.report, /CLEAR/);
    assert.ok(result.report.includes(`${JSON_FIXTURE}:4`));
    assert.ok(result.report.includes(iso(STALE_DAYS - daysLeft)));
    assert.ok(result.report.includes("no_reader"));
    assert.deepEqual(result.runs, []);
    assert.doesNotMatch(result.report, /BLOCKED|shifted_passed|confirmed|exempted by marker/);
  }
});

test("W1-T19162 criterion 4: a JSON fixture whose named reader carries the marker stays exempt", async () => {
  const unnamed = "test/fixtures/synthetic/unnamed.json";
  const tree = {
    [JSON_FIXTURE]: jsonWith(13.5),
    [READER]: reader("// expiring-fixture: exempt -- shape only\n"),
    [unnamed]: jsonWith(10),
  };
  const result = census(tree);
  assert.deepEqual(result.exempt.map(row => row.file), [JSON_FIXTURE]);
  assert.deepEqual(result.reported.map(row => [row.file, row.unnamedReader]), [[unnamed, true]]);
  const output = await runJsonCensus(tree);
  assert.equal(output.code, 0);
  assert.match(output.report, /1 fixture\(s\) exempted by marker/);
  assert.deepEqual(output.runs, [[READER], [READER]], "only the named exempt reader is measured");
});

test("W1-T19162 criterion 5: an unmarked named reader still refuses a JSON crossing inside the margin", async () => {
  const unnamed = "test/fixtures/synthetic/unnamed.json";
  const tree = { [JSON_FIXTURE]: jsonWith(10), [READER]: reader(), [unnamed]: jsonWith(10) };
  const result = census(tree);
  assert.equal(result.reported.length, 2);
  assert.equal(result.reported.find(row => row.file === JSON_FIXTURE)?.unnamedReader, undefined);
  assert.equal(result.reported.find(row => row.file === unnamed)?.unnamedReader, true);
  assert.deepEqual(result.exempt, []);
  const output = await runJsonCensus(tree);
  assert.equal(output.code, 1, "the named crossing keeps its full warning-margin refusal");
  assert.match(output.report, /BLOCKED/);
  assert.deepEqual(output.runs, []);
});

test("W1-T19162 criterion 6: the JSON population count is the same with an unnamed reader present", () => {
  const other = "test/fixtures/synthetic/other.json";
  const fixtures = { [JSON_FIXTURE]: jsonWith(13.5), [other]: jsonWith(30) };
  const named = census({ ...fixtures, [READER]: `${reader()}loadJson("${other}");` });
  const unnamed = census(fixtures);
  assert.equal(named.population, 2, "positive control: both fixture stamps are measured");
  assert.equal(unnamed.population, named.population);
  assert.deepEqual(unnamed.populationByFile, named.populationByFile);
  assert.deepEqual(unnamed.populationByFile, { [JSON_FIXTURE]: 1, [other]: 1 });
  assert.equal(unnamed.reported[0]?.unnamedReader, true);
  assert.equal(unnamed.alreadyExpired.length, 1);
});

test("W1-T15755 criterion 1: the census measures a clock-aged stamp inside a JSON fixture", () => {
  // A temp tree on disk: the scan enumerates JSON under the fixtures root, then the census reads it.
  const dir = mkdtempSync(joinPath(tmpdir(), "rmd-census-json-"));
  try {
    mkdirSync(joinPath(dir, "nested"), { recursive: true });
    writeFileSync(joinPath(dir, "nested", "open-prs.json"), jsonWith(10));
    writeFileSync(joinPath(dir, "notes.txt"), "not json");
    const listed = listJsonFixtureFiles(dir);
    assert.equal(listed.length, 1);
    assert.ok(listed[0]?.endsWith("/nested/open-prs.json"), listed.join(","));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const measured = census({ [READER]: reader(), [JSON_FIXTURE]: jsonWith(10) });
  assert.equal(measured.population, 1);
  assert.deepEqual(measured.populationByFile, { [JSON_FIXTURE]: 1 });
});

test("W1-T15755 criterion 2: a JSON fixture stamp inside the margin is reported as a crossing", () => {
  // Ten days old against a 14-day rule: it crosses four days from now, inside the 7-day margin.
  const { reported, exempt, alreadyExpired } = census({ [READER]: reader(), [JSON_FIXTURE]: jsonWith(10) });
  assert.equal(reported.length, 1);
  assert.equal(reported[0]?.file, JSON_FIXTURE);
  assert.equal(reported[0]?.field, "updated_at");
  assert.equal(reported[0]?.line, 4);
  assert.ok(Math.abs((reported[0]?.daysLeft ?? 0) - 4) < 1e-9, String(reported[0]?.daysLeft));
  assert.equal(exempt.length, 0);
  assert.equal(alreadyExpired.length, 0);

  // Every reader of the fixture waiving it with the marker moves the row to exempt, not reported.
  const waived = census({
    [READER]: reader("// expiring-fixture: exempt -- synthetic, the outcome does not depend on age\n"),
    [JSON_FIXTURE]: jsonWith(10),
  });
  assert.equal(waived.reported.length, 0);
  assert.equal(waived.exempt.length, 1);
});

test("W1-T15755 criterion 3: a JSON fixture stamp already past its threshold is counted and never reported", () => {
  const { population, reported, alreadyExpired } = census({ [READER]: reader(), [JSON_FIXTURE]: jsonWith(30) });
  assert.equal(population, 1);
  assert.equal(reported.length, 0);
  assert.equal(alreadyExpired.length, 1);
  assert.equal(alreadyExpired[0]?.file, JSON_FIXTURE);
  assert.ok((alreadyExpired[0]?.daysLeft ?? 1) <= 0);
});

// A deadline row is not a sweep.staleDays row: it fires AT its instant, so the JSON scan has to
// measure it with the same AGED_FIELDS row a .ts stamp gets, not only the updated_at family.
const future = (days: number) => new Date(NOW + days * DAY).toISOString();
const deadlineJson = (stamp: string) => `{\n  "deadline": "${stamp}"\n}\n`;
const deadlineTs = (stamp: string) => `const x = { deadline: "${stamp}" };\n`;

test("W1-T15755 criterion 1: the census measures a clock-aged stamp inside a JSON fixture, whatever its field", () => {
  const json = census({ [READER]: reader(), [JSON_FIXTURE]: deadlineJson(future(4)) });
  const ts = census({ "test/x.test.ts": deadlineTs(future(4)) });
  assert.equal(json.population, 1);
  assert.equal(json.population, ts.population);
});

test("W1-T15755 criterion 2: a JSON fixture deadline inside the margin is reported as a crossing", () => {
  const json = census({ [READER]: reader(), [JSON_FIXTURE]: deadlineJson(future(4)) });
  assert.equal(json.reported.length, 1);
  assert.equal(json.reported[0]?.field, "deadline");
  assert.equal(census({ "test/x.test.ts": deadlineTs(future(4)) }).reported.length, 1);
});

test("W1-T15755 criterion 3: a JSON fixture deadline already past its threshold is counted and never reported", () => {
  const json = census({ [READER]: reader(), [JSON_FIXTURE]: deadlineJson(future(-5)) });
  assert.equal(json.population, 1);
  assert.equal(json.reported.length, 0);
  assert.equal(json.alreadyExpired.length, 1);
});

test("W1-T15755 criterion 4: the census measures the same .ts population after the JSON scan", () => {
  const ts: Record<string, string> = {
    "test/a.test.ts": `const a = { updatedAt: "${iso(10)}" };\n`,
    "test/b.test.ts": `// expiring-fixture: exempt -- synthetic\nconst b = { updatedAt: "${iso(10)}" };\n`,
    "test/c.test.ts": `const c = { lastActivityAt: "${iso(40)}" };\n`,
  };
  const before = census(ts);
  assert.equal(before.reported.length, 1);
  assert.equal(before.exempt.length, 1);
  assert.equal(before.alreadyExpired.length, 1);

  const after = census({
    ...ts,
    [JSON_FIXTURE]: jsonWith(10),
    "test/fixtures/synthetic/old.json": jsonWith(40),
    "test/d.test.ts": `${reader()}`,
  });
  const tsOnly = (rows: Row[]) => rows.filter((row) => row.file.endsWith(".ts"));
  assert.deepEqual(tsOnly(after.reported), before.reported);
  assert.deepEqual(tsOnly(after.exempt), before.exempt);
  assert.deepEqual(tsOnly(after.alreadyExpired), before.alreadyExpired);
  const tsCounts = Object.fromEntries(Object.entries(after.populationByFile).filter(([file]) => file.endsWith(".ts")));
  assert.deepEqual(tsCounts, before.populationByFile);
});

test("W1-T15755 criterion 5: the recorded population ratchet still refuses a dropped fixture file", () => {
  const recorded = { [JSON_FIXTURE]: 2, "test/a.test.ts": 1 };
  assert.deepEqual(refusePopulationDrop({ "test/a.test.ts": 1 }, recorded), [
    { file: JSON_FIXTURE, current: 0, recorded: 2, missing: 2 },
  ]);
  assert.deepEqual(refusePopulationDrop({ [JSON_FIXTURE]: 2, "test/a.test.ts": 1 }, recorded), []);

  // End to end through main(): a recorded fixture file the scan no longer finds blocks the run.
  const logged: string[] = [];
  const execFile = (cmd: string, args: string[]) => {
    if (cmd === "git" && args[0] === "ls-files") return "";
    if (cmd === "node") return JSON.stringify({ staleDays: STALE_DAYS });
    throw new Error(`no base ref in a synthetic run: ${cmd} ${args.join(" ")}`);
  };
  return main({
    execFile,
    listJsonFixtures: () => [],
    readFile: () => "",
    now: () => NOW,
    log: (message: string) => logged.push(message),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: { [JSON_FIXTURE]: 1 },
    env: {},
  }).then((code) => {
    assert.equal(code, 1);
    assert.match(logged.join("\n"), new RegExp(`${JSON_FIXTURE}: measured 0 stamp\\(s\\), recorded 1`));
  });
});
