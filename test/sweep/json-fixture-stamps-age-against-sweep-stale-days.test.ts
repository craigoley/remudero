import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { loadDefaultPolicy } from "#src/lib/policy.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Crossing = { file: string; line: number; field: string; stamp: string; daysLeft: number; expiresAt: number; inherited?: boolean };
type Census = {
  population: number; populationByFile: Record<string, number>;
  reported: Crossing[]; exempt: Crossing[]; unread: Crossing[]; alreadyExpired: Crossing[];
};
type SuiteRunner = (files: string[], days: number) => Map<string, { passed: boolean; pass: number; tests: number }>;
// @ts-expect-error The executable JavaScript gate has no declaration file.
const { censusExpiringFixtures, EXEMPT_MARKER, formatReport, isBlocked, main, RECORDED_POPULATION_BY_FILE } = await import("#scripts/expiring-fixture-census.mjs") as {
  censusExpiringFixtures: (input: {
    files: string[]; sourceFiles?: string[]; readFile: (file: string) => string; now: number; thresholdDays: number;
    readBaseFile?: (file: string) => string | undefined;
  }) => Census;
  EXEMPT_MARKER: string;
  formatReport: (result: Census) => string;
  isBlocked: (result: Census) => boolean;
  RECORDED_POPULATION_BY_FILE: Readonly<Record<string, number>>;
  main: (options: {
    now: () => number; log: (message: string) => void; env: NodeJS.ProcessEnv;
    execFile?: (command: string, args: string[]) => string;
    listJsonFixtures?: () => string[];
    listSourceFiles?: () => string[];
    readFile?: (file: string) => string; assertAged?: () => void; assertComplete?: () => void;
    recordedPopulationByFile?: Record<string, number>;
    runSuites?: SuiteRunner;
  }) => Promise<number>;
};

const DAY = 86_400_000;
const NOW = Date.parse("2026-08-10T12:00:00Z");
const STALE_DAYS = loadDefaultPolicy().values.sweep.staleDays;
const FIXTURE = "test/fixtures/rest-pulls-list/pulls-state-closed.json";
const READER = "test/rest-list-merged-at.test.ts";
const read = (file: string) => readFileSync(join(REPO_ROOT, file), "utf8");
const freshStamp = (daysLeft: number) => new Date(NOW - (STALE_DAYS - daysLeft) * DAY).toISOString();

function census(tree: Record<string, string>, now = NOW): Census {
  return censusExpiringFixtures({ files: Object.keys(tree), readFile: file => tree[file], now, thresholdDays: STALE_DAYS });
}

async function cli(tree: Record<string, string>, now = NOW, runSuites?: SuiteRunner) {
  const output: string[] = [];
  const code = await main({
    execFile: (command, args) => {
      if (command === "node") return JSON.stringify({ staleDays: STALE_DAYS });
      assert.equal(command, "git");
      assert.equal(args[0], "ls-files");
      assert.deepEqual(args, ["ls-files", "test/*.test.ts"]);
      return Object.keys(tree).filter(file => file.endsWith(".test.ts")).join("\n");
    },
    listJsonFixtures: () => Object.keys(tree).filter(file => file.startsWith("test/fixtures/") && file.endsWith(".json")),
    listSourceFiles: () => Object.keys(tree).filter(file => /\.(?:tsx?|mjs|c?js)$/.test(file)),
    readFile: file => tree[file], now: () => now, log: message => output.push(message),
    assertAged: () => {}, assertComplete: () => {}, recordedPopulationByFile: {},
    env: { CENSUS_MAIN_BRANCH_RUN: "1" },
    runSuites: runSuites ?? (() => { throw new Error("a JSON file is not a test suite"); }),
  });
  return { code, report: output.join("\n") };
}

test("W1-T19078 criterion 1: a JSON fixture read only by a test helper is reported, not unread", async () => {
  const tree = {
    [FIXTURE]: JSON.stringify({ updated_at: freshStamp(2) }),
    "test/helpers/read-pulls.ts": `export const readPulls = () => readFileSync("${FIXTURE}", "utf8");`,
  };
  const result = census(tree);
  assert.deepEqual(result.unread, []);
  assert.deepEqual(result.exempt, []);
  assert.deepEqual(result.reported.map(({ file, expiresAt }) => ({ file, expiresAt })), [
    { file: FIXTURE, expiresAt: NOW + 2 * DAY },
  ]);
  const output = await cli(tree);
  assert.equal(output.code, 1);
  assert.match(output.report, /BLOCKED/);
  assert.doesNotMatch(output.report, /unread:/);
});

test("W1-T19078 criterion 2: a basename-only reader in scripts/ keeps the JSON stamp strict", async () => {
  for (const root of ["scripts", "src", "contracts", "test/helpers"]) {
    for (const extension of ["ts", "tsx", "mjs", "js", "cjs"]) {
      const tree = {
        [FIXTURE]: JSON.stringify({ updated_at: freshStamp(2) }),
        [`${root}/read-pulls.${extension}`]: `readFileSync(join(fixtureDir, "${basename(FIXTURE)}"), "utf8");`,
      };
      const output = await cli(tree);
      assert.equal(output.code, 1, `${root}/read-pulls.${extension}: the basename reader must keep the crossing strict`);
      assert.doesNotMatch(output.report, /unread:/);
    }
  }
});

test("W1-T19078 criterion 3: a literal-path reader's marker still decides its JSON stamp", async () => {
  const tree = {
    [FIXTURE]: JSON.stringify({ updated_at: freshStamp(2) }),
    [READER]: `readFileSync("${FIXTURE}", "utf8");`,
  };
  assert.equal(census(tree).reported.length, 1);
  assert.equal((await cli(tree)).code, 1);
  tree[READER] = `// ${EXEMPT_MARKER} -- shape only\n${tree[READER]}`;
  const marked = census(tree);
  assert.deepEqual(marked.unread, []);
  assert.deepEqual(marked.reported, []);
  assert.equal(marked.exempt.length, 1);
  assert.equal((await cli(tree)).code, 0);

  const withHelper = { ...tree, "test/helpers/strict-reader.ts": `loadJson("${basename(FIXTURE)}");` };
  assert.equal(census(withHelper).reported.length, 1, "the literal reader's marker cannot waive another reader");
  assert.equal((await cli(withHelper)).code, 1);
});

test("W1-T19078 criterion 4: a TypeScript fixture stamp is measured exactly as before the reader pool widened", () => {
  for (const extension of ["ts", "mjs"]) {
    const fixture = `test/fixtures/stamps.${extension}`;
    const tree = {
      [fixture]: `const rows = [\n{ updated_at: "${freshStamp(2)}" },\n// ${EXEMPT_MARKER} -- shape only\n{ updatedAt: "${freshStamp(3)}" },\n{ lastActivityAt: "${freshStamp(-1)}" },\n];`,
    };
    const before = census(tree);
    assert.equal(before.population, 3);
    assert.equal(before.reported.length, 1);
    assert.equal(before.exempt.length, 1);
    assert.equal(before.alreadyExpired.length, 1);
    const helper = "test/helpers/strict-reader.ts";
    const texts: Record<string, string> = {
      ...tree, [FIXTURE]: JSON.stringify({ updated_at: freshStamp(4) }),
      [helper]: `loadJson("${basename(FIXTURE)}");\nconst ownStamp = { updated_at: "${freshStamp(1)}" };`,
    };
    const after = censusExpiringFixtures({
      files: [...Object.keys(tree), FIXTURE], sourceFiles: [helper], readFile: file => texts[file],
      now: NOW, thresholdDays: STALE_DAYS,
    });
    assert.equal(after.reported.filter(row => row.file === FIXTURE).length, 1, "the wider reader pool is active");
    assert.equal(after.population, 4, "reader-only source stamps are not added to the measured population");
    assert.deepEqual(after.populationByFile, { ...before.populationByFile, [FIXTURE]: 1 });
    for (const bucket of ["reported", "exempt", "unread", "alreadyExpired"] as const) {
      assert.deepEqual(after[bucket].filter(row => row.file === fixture), before[bucket]);
    }
  }
});

test("the CLI discovers a JSON fixture's helper through the default source-file walk", async () => {
  const dir = mkdtempSync(join(REPO_ROOT, "test/.tmp-w1-t19078-probe-"));
  try {
    mkdirSync(join(dir, "nested"));
    const fixtureName = `${basename(dir)}.json`;
    const fixture = `test/fixtures/${fixtureName}`;
    writeFileSync(join(dir, fixtureName), JSON.stringify({ updated_at: freshStamp(2) }));
    writeFileSync(join(dir, "notes.txt"), `// ${EXEMPT_MARKER}\n${fixtureName}`);
    const output: string[] = [];
    const run = () => main({
      execFile: command => command === "node" ? JSON.stringify({ staleDays: STALE_DAYS }) : "",
      listJsonFixtures: () => [fixture], now: () => NOW, log: message => output.push(message),
      readFile: file => file === fixture
        ? readFileSync(join(dir, fixtureName), "utf8")
        : readFileSync(join(REPO_ROOT, file), "utf8"),
      assertAged: () => {}, assertComplete: () => {}, recordedPopulationByFile: {},
      env: { CENSUS_MAIN_BRANCH_RUN: "1" },
    });
    assert.equal(await run(), 0, "a text file naming the fixture is not a source reader");
    assert.match(output.join("\n"), /1 fixture stamp\(s\) unread:/);
    output.length = 0;
    writeFileSync(join(dir, "nested/reader.cjs"), `readFileSync(join(fixtureDir, "${fixtureName}"), "utf8");`);
    assert.equal(await run(), 1);
    assert.ok(output.join("\n").includes(`${fixture}:1`));
    assert.doesNotMatch(output.join("\n"), /unread:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T19077 criterion 1: a JSON fixture no suite reads is reported as unread, not as an exemption", () => {
  const tree = {
    [FIXTURE]: JSON.stringify({
      updated_at: freshStamp(2), updatedAt: freshStamp(3), lastActivityAt: freshStamp(4),
      settled: { updated_at: freshStamp(-1) }, later: { updated_at: freshStamp(8) },
    }, null, 2),
    [READER]: 'readFileSync("test/fixtures/other.json", "utf8");',
  };
  const result = census(tree);
  assert.equal(result.population, 5, "all stamps remain in the population");
  assert.deepEqual(result.populationByFile, { [FIXTURE]: 5 });
  assert.deepEqual(result.unread.map(({ file, line, field, stamp, expiresAt }) => ({ file, line, field, stamp, expiresAt })), [
    { file: FIXTURE, line: 2, field: "updated_at", stamp: freshStamp(2), expiresAt: NOW + 2 * DAY },
    { file: FIXTURE, line: 3, field: "updatedAt", stamp: freshStamp(3), expiresAt: NOW + 3 * DAY },
    { file: FIXTURE, line: 4, field: "lastActivityAt", stamp: freshStamp(4), expiresAt: NOW + 4 * DAY },
  ]);
  assert.deepEqual(result.exempt, []);
  assert.deepEqual(result.reported, []);
  assert.equal(result.alreadyExpired.length, 1, "settled unread stamps stay alreadyExpired");
  assert.equal(result.alreadyExpired[0].stamp, freshStamp(-1));
});

test("W1-T19077 criterion 2: the report names each unread JSON stamp with its file, line and red date", () => {
  const result = census({
    [FIXTURE]: JSON.stringify({ updated_at: freshStamp(2), updatedAt: freshStamp(3) }, null, 2),
    [READER]: `// ${EXEMPT_MARKER} -- shape only\nconst row = { updated_at: "${freshStamp(2)}" };`,
  });
  const report = formatReport(result);
  assert.ok(report.startsWith("expiring-fixture-census: OK -- 3 fixture stamp(s) measured, none crossing within 7 day(s)."));
  assert.ok(report.includes("2 fixture stamp(s) unread:"));
  assert.ok(report.includes(`${FIXTURE}:2  updated_at="${freshStamp(2)}"  --  goes red 2026-08-12`));
  assert.ok(report.includes(`${FIXTURE}:3  updatedAt="${freshStamp(3)}"  --  goes red 2026-08-13`));
  assert.equal(report.split("no suite reads this file -- delete it, or read it from a suite.").length - 1, 2);
  assert.ok(report.indexOf("exempted by marker") < report.indexOf("fixture stamp(s) unread:"));
});

test("W1-T19077 criterion 3: an unread JSON stamp alone does not block the census run", async () => {
  const tree = { [FIXTURE]: JSON.stringify({ updated_at: freshStamp(0.25) }) };
  let suiteRuns = 0;
  const result = await cli(tree, NOW, () => { suiteRuns++; return new Map(); });
  assert.equal(result.code, 0);
  assert.equal(suiteRuns, 0, "unread JSON never enters a shifted suite batch");
  assert.ok(result.report.includes("1 fixture stamp(s) unread:"));
  assert.doesNotMatch(result.report, /exempted by marker|BLOCKED/);
});

test("W1-T19077 criterion 4: a JSON stamp whose only reader carries the marker stays exempt, not unread", async () => {
  const tree = {
    [FIXTURE]: JSON.stringify({ updated_at: freshStamp(0.25) }),
    [READER]: `// ${EXEMPT_MARKER} -- shape only\nreadFileSync("${FIXTURE}", "utf8");`,
  };
  const result = census(tree);
  assert.deepEqual(result.unread, []);
  assert.equal(result.exempt.length, 1);
  assert.equal(result.exempt[0].file, FIXTURE);
  assert.deepEqual(result.reported, []);
  const output = await cli(tree);
  assert.equal(output.code, 0);
  assert.match(output.report, /1 fixture\(s\) exempted by marker/);
  assert.doesNotMatch(output.report, /unread:|no suite reads/);
});

test("W1-T19077 criterion 5: a JSON stamp read by an unmarked suite still blocks the run", async () => {
  const tree = {
    [FIXTURE]: JSON.stringify({ updated_at: freshStamp(0.25) }),
    [READER]: `readFileSync("${FIXTURE}", "utf8");`,
  };
  const result = census(tree);
  assert.deepEqual(result.unread, []);
  assert.deepEqual(result.exempt, []);
  assert.equal(result.reported.length, 1);
  assert.equal(result.reported[0].file, FIXTURE);
  const output = await cli(tree);
  assert.equal(output.code, 1);
  assert.match(output.report, /BLOCKED/);
  assert.doesNotMatch(output.report, /unread:|no suite reads/);
});

test("the census measures a dated updated_at stamp inside a JSON fixture", async () => {
  const tree: Record<string, string> = {
    [FIXTURE]: JSON.stringify([{ updated_at: freshStamp(2) }]),
    [READER]: 'JSON.parse(readFileSync(new URL("./fixtures/rest-pulls-list/pulls-state-closed.json", import.meta.url), "utf8"));',
  };
  const measured = census(tree);
  assert.equal(measured.population, 1);
  assert.deepEqual(measured.reported.map(({ file, field, expiresAt }) => ({ file, field, expiresAt })), [
    { file: FIXTURE, field: "updated_at", expiresAt: NOW + 2 * DAY },
  ]);
  const inherited = censusExpiringFixtures({
    files: Object.keys(tree), readFile: file => tree[file], now: NOW, thresholdDays: STALE_DAYS,
    readBaseFile: file => tree[file],
  });
  assert.equal(inherited.reported[0].inherited, true, "JSON stamps retain the existing base attribution");
  const result = await cli(tree);
  assert.equal(result.code, 1, "the CLI must discover the JSON input and refuse its crossing");
  assert.match(result.report, /pulls-state-closed\.json:1.*updated_at=.*sweep\.staleDays/);
});

test("a JSON fixture stamp inside the margin is refused unless its reading suite is exempt", async () => {
  const otherReader = "test/sweep/another-reader.test.ts";
  const reads = 'readFileSync("test/fixtures/rest-pulls-list/pulls-state-closed.json", "utf8");';
  const tree = {
    [FIXTURE]: JSON.stringify([{ updated_at: freshStamp(0.5) }, { updated_at: freshStamp(2), updatedAt: freshStamp(3), nested: { lastActivityAt: freshStamp(4) } }]),
    [READER]: `// ${EXEMPT_MARKER} -- this suite only checks the REST shape\n${reads}`,
    [otherReader]: reads,
  };
  assert.equal(census(tree).reported.length, 4, "a marker on one reader cannot exempt another reader");
  assert.equal((await cli(tree)).code, 1, "even a sub-day JSON crossing requires the reader's marker");
  tree[otherReader] = `// ${EXEMPT_MARKER} -- the outcome is independent of age\n${reads}`;
  const exempt = census(tree);
  assert.equal(exempt.population, 4, "compact nested JSON keeps repeated activity keys in the population");
  assert.equal(exempt.exempt.length, 4);
  assert.equal(exempt.reported.length, 0);
  assert.equal((await cli(tree)).code, 0);
  tree[READER] = reads;
  assert.equal((await cli(tree)).code, 1, "removing either reader's exemption restores refusal");
});

test("near TypeScript crossings keep their shifted proof while JSON crossings remain refused", async () => {
  const source = `updated_at: "${freshStamp(0.5)}",\nreadFileSync("${FIXTURE}", "utf8");`;
  const tree = { [READER]: source, [FIXTURE]: JSON.stringify({ updated_at: freshStamp(0.25) }) };
  for (const shiftedPasses of [true, false]) {
    const calls: Array<{ files: string[]; days: number }> = [];
    const runner: SuiteRunner = (files, days) => {
      calls.push({ files, days });
      const passed = days < 1 || shiftedPasses;
      return new Map(files.map(file => [file, { passed, pass: Number(passed), tests: 1 }]));
    };
    const mixed = await cli(tree, NOW, runner);
    assert.equal(calls.length, 2, "the TypeScript crossing gets a control and a future run");
    assert.deepEqual(calls.map(call => call.files), [[READER], [READER]], "JSON never enters the suite runner");
    assert.ok(calls[0].days > 0 && calls[0].days < 1, "the control precedes the crossing");
    assert.equal(calls[1].days, 2, "the future run crosses the TypeScript fixture's threshold");
    const proof = shiftedPasses
      ? /shifted_passed -- 1\/1 pass with Date.now shifted \+2d/
      : /confirmed -- 0\/1 pass with Date.now shifted \+2d/;
    assert.match(mixed.report, proof, "main attaches the measured verdict to the TypeScript crossing");
    assert.match(mixed.report, /pulls-state-closed\.json:1.*sweep\.staleDays/);
    assert.equal(mixed.code, 1, "the JSON crossing blocks even when the TypeScript proof stays green");

    const suiteOnly = await cli({ [READER]: source }, NOW, runner);
    assert.match(suiteOnly.report, proof);
    assert.equal(suiteOnly.code, shiftedPasses ? 0 : 1, "without JSON, the shifted verdict decides refusal");
  }
});

test("the recorded fixture population of every test file still matches its measured count", async () => {
  const files = Object.keys(RECORDED_POPULATION_BY_FILE);
  assert.ok(files.length > 0, "positive control: the recorded test population is nonempty");
  const before = censusExpiringFixtures({ files, readFile: read, now: NOW, thresholdDays: STALE_DAYS });
  const after = censusExpiringFixtures({ files: [...files, READER, FIXTURE], readFile: read, now: NOW, thresholdDays: STALE_DAYS });
  assert.equal(after.populationByFile[FIXTURE], 6, "JSON measurement is additional to the test-file ledger");
  for (const [file, recorded] of Object.entries(RECORDED_POPULATION_BY_FILE)) {
    assert.equal(after.populationByFile[file] ?? 0, before.populationByFile[file] ?? 0, `${file}: JSON scanning changed its count`);
    assert.ok((after.populationByFile[file] ?? 0) >= recorded, `${file}: its recorded stamps must remain measured`);
  }
  const tree = Object.fromEntries([...files, READER, FIXTURE].map(file => [file, read(file)]));
  const result = await cli(tree, Date.parse("2100-01-01T00:00:00Z"));
  assert.equal(result.code, 0);
  assert.match(result.report, new RegExp(`OK -- ${after.population} fixture stamp`));
});

test("a JSON fixture stamp already past its crossing is reported and never refused", async () => {
  const settledNow = Date.parse("2100-01-01T00:00:00Z");
  const tree = { [FIXTURE]: read(FIXTURE), [READER]: read(READER) };
  const result = census(tree, settledNow);
  assert.equal(result.population, 6);
  assert.equal(result.alreadyExpired.length, 6);
  assert.equal(result.reported.length, 0);
  assert.equal(isBlocked(result), false);
  assert.match(formatReport(result), /6 stamp\(s\) are already past their threshold/);

  const output: string[] = [];
  const code = await main({
    now: () => settledNow, log: message => output.push(message), env: { CENSUS_MAIN_BRANCH_RUN: "1" },
    readFile: file => file.endsWith(".test.ts") && file !== READER ? "" : read(file),
    assertComplete: () => {}, recordedPopulationByFile: {},
  });
  assert.equal(code, 0, "the real CLI reads tracked JSON and the real sweep policy without refusing settled stamps");
  assert.match(output.join("\n"), /OK -- 6 fixture stamp/);
});
