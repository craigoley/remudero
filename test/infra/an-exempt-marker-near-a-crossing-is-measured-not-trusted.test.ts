/**
 * An `expiring-fixture: exempt` marker is a text waiver. Inside the 24 hour tier the census re-runs the
 * marked suite with the clock shifted and prints what it measured. The verdict never blocks.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error The JavaScript census is outside the TypeScript project.
const { main, EXEMPT_MARKER } = (await import("#scripts/expiring-fixture-census.mjs")) as {
  main: (o: Record<string, unknown>) => Promise<number>;
  EXEMPT_MARKER: string;
};

type Measurement = { passed: boolean; pass: number; tests: number };

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-05T06:00:00Z");
const STALE_DAYS = 14;
const NEAR = "test/a-near-case.test.ts";
const FAR = "test/a-far-case.test.ts";
const GREEN = { passed: true, pass: 15, tests: 15 };
const RED = { passed: false, pass: 14, tests: 15 };

/** A fixture stamp that crosses the staleness rung `daysLeft` days from NOW. */
const stamped = (daysLeft: number) => `updated_at: "${new Date(NOW + (daysLeft - STALE_DAYS) * DAY).toISOString()}",\n`;
const marked = (daysLeft: number) => `// ${EXEMPT_MARKER} -- outcome does not depend on age\n${stamped(daysLeft)}`;

async function census(texts: Record<string, string>, runSuite: (file: string, days: number) => Measurement) {
  const calls: Array<[string, number]> = [];
  const output: string[] = [];
  const code = await main({
    execFile: (command: string, args: string[]) => {
      if (command === "node") return JSON.stringify({ staleDays: STALE_DAYS });
      return args[0] === "ls-files" ? Object.keys(texts).join("\n") : "";
    },
    listJsonFixtures: () => [],
    readFile: (path: string) => texts[path],
    now: () => NOW,
    log: (line: string) => output.push(line),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: {},
    env: {},
    runSuite: (file: string, days: number) => {
      calls.push([file, days]);
      return runSuite(file, days);
    },
  });
  return { code, calls, lines: output.join("\n").split("\n") };
}

const exemptLine = (lines: string[], file: string) => lines.find((line) => line.startsWith(`    - ${file}:`));

test("an exempt crossing inside the 24 hour tier is measured by the shifted re-run and its verdict is printed on its exempt line", async () => {
  const result = await census({ [NEAR]: marked(0.5) }, () => GREEN);
  assert.deepEqual(result.calls.map(([file]) => file), [NEAR, NEAR], "one control run, then one shifted run");
  assert.equal(result.calls[1]?.[1], 2, "the shift passes the crossing");
  assert.equal(exemptLine(result.lines, NEAR), `    - ${NEAR}:2  shifted_passed -- 15/15 pass with Date.now shifted +2d`);
  assert.equal(result.code, 0);
});

test("an exempt crossing outside the 24 hour tier triggers no shifted re-run", async () => {
  const alone = await census({ [FAR]: marked(1) }, () => GREEN);
  assert.deepEqual(alone.calls, [], "exactly 24 h is outside the strictly inside tier");
  assert.equal(exemptLine(alone.lines, FAR), `    - ${FAR}:2`);

  const beside = await census({ [NEAR]: marked(0.5), [FAR]: marked(3) }, () => GREEN);
  assert.deepEqual(beside.calls.map(([file]) => file), [NEAR, NEAR], "only the near marker costs a run");
  assert.equal(exemptLine(beside.lines, FAR), `    - ${FAR}:2`);
});

test("a confirmed verdict on an exempt marker is printed and does not block", async () => {
  const result = await census({ [NEAR]: marked(0.5) }, (_file, days) => (days < 1 ? GREEN : RED));
  assert.equal(exemptLine(result.lines, NEAR), `    - ${NEAR}:2  confirmed -- 14/15 pass with Date.now shifted +2d`);
  assert.equal(result.code, 0);
  assert.doesNotMatch(result.lines.join("\n"), /BLOCKED/);
});

test("an exempt suite that reaches no verdict leaves a reported crossing's own verdict intact", async () => {
  const result = await census({ [NEAR]: stamped(0.5), [FAR]: marked(0.5) }, (file) => {
    if (file === FAR) throw new Error("run timed out\n  after 15 minutes");
    return GREEN;
  });
  assert.equal(exemptLine(result.lines, FAR), `    - ${FAR}:2  run_error -- Error: run timed out after 15 minutes`);
  assert.ok(result.lines.includes("    shifted_passed -- 15/15 pass with Date.now shifted +2d"), "the reported row keeps its verdict");
  assert.equal(result.code, 0);
});
