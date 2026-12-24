import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error untyped .mjs script
import * as aggregateScript from "#scripts/clock-sweep-aggregate.mjs";
// @ts-expect-error untyped .mjs script
import * as deliverScript from "#scripts/clock-sweep-deliver.mjs";
// @ts-expect-error untyped .mjs script
import * as sweepScript from "#scripts/clock-sweep.mjs";

type Main = (deps: Record<string, unknown>) => number;
const { main: aggregate } = aggregateScript as unknown as { main: Main };
const { parseNewDrift } = deliverScript as unknown as { parseNewDrift: (report: string) => { suite: string; fuse: number | null }[] };
const { isProbeArtifact, main: sweep, SWEEP_SHIFT_DAYS } = sweepScript as unknown as {
  isProbeArtifact: (row: { fuse: number | null; dateLiteral: boolean | undefined }) => boolean; main: Main; SWEEP_SHIFT_DAYS: number;
};

const TAP = "not ok 1 - the child is still at work\n  ---\n  error: 'the run was idle'\n";
const CHILD = `test("the child is still at work", () => { execFileSync("node", ["child.mjs"]); assert.ok(Date.now() - startedAt < 60_000); });`;

/** One unsharded sweep over suites that start to fail at the given number of days ahead. */
function swept(fuses: Record<string, number>, ceiling = 0, source = CHILD, output = TAP): { code: number; report: string } {
  const lines: string[] = [];
  const code = sweep({
    argv: [], derive: () => Object.keys(fuses), allSuites: () => Object.keys(fuses), readSuite: () => source, touchedAt: () => new Map(),
    run: (suite: string, days: number) => ({ failed: days >= fuses[suite]!, output }), ceiling, recorded: [], artifacts: new Map(),
    log: (line: string) => lines.push(line), write: () => true,
  });
  return { code, report: lines.join("\n") };
}

test("a suite that fails one day ahead is listed as a probe artifact, pages no one and does not fail the sweep", () => {
  const { code, report } = swept({ "a-child-with-its-own-clock": 1, "an-immune-suite": SWEEP_SHIFT_DAYS + 1 });
  assert.equal(code, 0);
  assert.match(report, /PROBE ARTIFACTS — 1 suite\(s\)[^\n]*\n {2}test\/a-child-with-its-own-clock\.test\.ts/);
  assert.match(report, /PASS — 1 suite\(s\) immune at \+400d; 1 failing only on the probe's own clock\./);
  assert.deepEqual(parseNewDrift(report), []);
});

test("a suite that passes one day ahead and fails later is still new drift, beside an artifact", () => {
  const { code, report } = swept({ "a-child-with-its-own-clock": 1, "a-dated-fixture": 7 }, 5);
  assert.equal(code, 1);
  assert.deepEqual(parseNewDrift(report).map(({ suite, fuse }) => ({ suite, fuse })), [{ suite: "a-dated-fixture", fuse: 7 }]);
  assert.match(report, /WALL-CLOCK DRIFT — 1 suite\(s\)/, "an artifact takes no place under the ceiling");
});

test("a date literal that expires tomorrow, and a suite that fails with no shift, are not probe artifacts", () => {
  const pages = (source: string, output = TAP) => {
    const { code, report } = swept({ "a-dated-suite": 1 }, 5, source, output);
    assert.deepEqual(parseNewDrift(report).map(({ suite, fuse }) => ({ suite, fuse })), [{ suite: "a-dated-suite", fuse: 1 }], source);
    assert.doesNotMatch(report, /PROBE ARTIFACTS/);
    assert.equal(code, 1);
  };
  const dated = `assert.ok(Date.now() < Date.parse("2026-12-23T00:00:00Z"));`;
  pages(`test("the child is still at work", () => { ${dated} });`);
  // A child process beside the date does not explain the date away.
  pages(`test("the child is still at work", () => { execFileSync("node", ["child.mjs"]); ${dated} });`);
  // Nor does another failing test that only waits on a child, however many failures the report prints.
  const others = [2, 3, 4, 5, 6].map((n) => `child ${n}`);
  pages([CHILD, ...others.map((title) => `test("${title}", () => { execFileSync("node"); });`), `test("a date", () => { ${dated} });`].join("\n"),
    [TAP, ...others.map((title) => `not ok 2 - ${title}\n`), "not ok 7 - a date\n"].join(""));
  // The date may sit outside the failing test, or the failing test may have a computed title.
  pages(`const EXPIRES = "2026-12-23T00:00:00Z";\ntest("the child is still at work", () => { execFileSync("node"); assert.ok(Date.now() < Date.parse(EXPIRES)); });`);
  pages(`for (const n of [1]) test(\`case \${n}\`, () => { execFileSync("node"); ${dated} });`);
  // Source that cannot be read shows no evidence either way, so the suite stays drift.
  pages("");
  pages(`test("the child is still at work", () => {`);

  assert.equal(isProbeArtifact({ fuse: 1, dateLiteral: false }), true);
  assert.equal(isProbeArtifact({ fuse: 0, dateLiteral: false }), false);
  assert.equal(isProbeArtifact({ fuse: null, dateLiteral: false }), false);
});

test("the merged report of a sharded sweep sets the same artifacts aside", () => {
  const row = (suite: string, fuse: number) => ({ suite, fuse, titles: ["t"], detail: "", dateLiteral: false });
  const shard = {
    version: 1, shard: 1, of: 1, candidates: 2, runnable: 2, order: "name", elapsedMs: 1, ran: ["a-child", "a-date"], unreached: [],
    results: [{ suite: "a-child", failed: true, ms: 1 }, { suite: "a-date", failed: true, ms: 1 }], drift: [row("a-child", 1), row("a-date", 14)],
  };
  const lines: string[] = [];
  const code = aggregate({
    argv: ["--dir", "d", "--shards", "1"], readFile: () => JSON.stringify(shard), derive: () => ["a-child", "a-date"], readSuite: () => "",
    ceiling: 5, recorded: [], log: (line: string) => lines.push(line),
  });
  assert.equal(code, 1);
  assert.match(lines.join("\n"), /PROBE ARTIFACTS — 1 suite\(s\)[^\n]*\n {2}test\/a-child\.test\.ts/);
  assert.deepEqual(parseNewDrift(lines.join("\n")).map((d) => d.suite), ["a-date"]);
});
