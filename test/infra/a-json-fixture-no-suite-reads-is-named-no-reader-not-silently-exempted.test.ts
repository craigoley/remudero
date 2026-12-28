import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error The JavaScript census is outside the TypeScript project.
const { main, EXEMPT_MARKER } = (await import("#scripts/expiring-fixture-census.mjs")) as {
  main: (options: Record<string, unknown>) => Promise<number>;
  EXEMPT_MARKER: string;
};

const NOW = Date.parse("2026-10-05T06:00:00Z");
const STALE_DAYS = 14;
const FIXTURE = "test/fixtures/synthetic/no-reader.json";
const READER = "test/synthetic-reader.test.ts";
const NO_READER = "no_reader -- no suite in the census file list reads this fixture";
const stamp = new Date(NOW - (STALE_DAYS - 0.5) * 86_400_000).toISOString();

async function census(reader?: string) {
  const texts: Record<string, string> = {
    [FIXTURE]: JSON.stringify({ updated_at: stamp }, null, 2),
    ...(reader === undefined ? {} : { [READER]: reader }),
  };
  const calls: Array<[string[], number]> = [];
  const output: string[] = [];
  const code = await main({
    execFile: (command: string, args: string[]) => {
      if (command === "node") return JSON.stringify({ staleDays: STALE_DAYS });
      assert.equal(command, "git");
      if (args[1] === "test/*.test.ts") return reader === undefined ? "" : READER;
      assert.deepEqual(args, ["ls-files", "-z", "--", "test/**/*.json", "contracts/*-fixtures.json"]);
      return `${FIXTURE}\0`;
    },
    listJsonFixtures: () => [FIXTURE],
    readFile: (file: string) => file === "scripts/json-fixture-iso-classification.json" ? "[]" : texts[file],
    now: () => NOW,
    log: (line: string) => output.push(line),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: {},
    env: { CENSUS_MAIN_BRANCH_RUN: "1" },
    runSuites: (files: string[], days: number) => {
      calls.push([files, days]);
      return new Map(files.map(file => [file, { passed: true, pass: 1, tests: 1 }]));
    },
  });
  return { code, calls, report: output.join("\n") };
}

test("W1-T19067 criterion 1: a JSON fixture with no reader suite prints no_reader on its exempt line", async () => {
  for (const reader of [undefined, 'readFileSync("test/fixtures/other.json", "utf8");']) {
    const { report } = await census(reader);
    const line = report.split("\n").find(line => line.startsWith(`    - ${FIXTURE}:2`));
    assert.equal(line, `    - ${FIXTURE}:2  updated_at="${stamp}"  --  goes red 2026-10-05  ${NO_READER}`);
    assert.match(report, /1 fixture stamp\(s\) unread:/);
    assert.doesNotMatch(report, /exempted by marker/);
  }
});

test("W1-T19067 criterion 2: a no_reader JSON fixture starts no run and the census exits 0", async () => {
  const { code, calls, report } = await census();
  assert.ok(report.includes(NO_READER));
  assert.equal(code, 0);
  assert.deepEqual(calls, []);
  assert.match(report, /OK -- 1 fixture stamp\(s\) measured/);
  assert.doesNotMatch(report, /BLOCKED|shifted_passed|confirmed/);
});

test("W1-T19067 criterion 3: a JSON fixture whose reader carries the marker stays exempt and exits 0", async () => {
  const { code, calls, report } = await census(`// ${EXEMPT_MARKER} -- shape only\nreadFileSync("${FIXTURE}", "utf8");`);
  assert.equal(code, 0);
  assert.match(report, /1 fixture\(s\) exempted by marker/);
  assert.ok(report.includes(`    - ${FIXTURE}:2  shifted_passed -- 1/1 pass with Date.now shifted +2d`));
  assert.deepEqual(calls, [[[READER], 0.001], [[READER], 2]]);
  assert.doesNotMatch(report, /no_reader|unread:/);
});
