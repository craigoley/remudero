import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Main = (deps: Record<string, unknown>) => number;
// A static import of an untyped .mjs script is a TS7016.
const script = (name: string): Promise<unknown> => import(pathToFileURL(join(REPO_ROOT, "scripts", name)).href);
const { main: aggregate } = (await script("clock-sweep-aggregate.mjs")) as { main: Main };
const { parseNewDrift } = (await script("clock-sweep-deliver.mjs")) as { parseNewDrift: (report: string) => { suite: string; fuse: number | null }[] };
const { isProbeArtifact, main: sweep, SWEEP_SHIFT_DAYS } = (await script("clock-sweep.mjs")) as {
  isProbeArtifact: (row: { fuse: number | null; cause: string | undefined }) => boolean; main: Main; SWEEP_SHIFT_DAYS: number;
};

const TAP = "not ok 1 - the child is still at work\n  ---\n  error: 'the run was idle'\n";

/** One unsharded sweep over suites that start to fail at the given number of days ahead. */
function swept(fuses: Record<string, number>, ceiling = 0): { code: number; report: string } {
  const lines: string[] = [];
  const code = sweep({
    argv: [], derive: () => Object.keys(fuses), allSuites: () => Object.keys(fuses), readSuite: () => "", touchedAt: () => new Map(),
    run: (suite: string, days: number) => ({ failed: days >= fuses[suite]!, output: TAP }), ceiling, recorded: [], artifacts: new Map(),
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
  assert.equal(isProbeArtifact({ fuse: 1, cause: "clock-mismatch" }), true);
  assert.equal(isProbeArtifact({ fuse: 1, cause: undefined }), true);
  assert.equal(isProbeArtifact({ fuse: 1, cause: "date-literal" }), false);
  assert.equal(isProbeArtifact({ fuse: 0, cause: undefined }), false);
  assert.equal(isProbeArtifact({ fuse: null, cause: undefined }), false);
});

test("the merged report of a sharded sweep sets the same artifacts aside", () => {
  const row = (suite: string, fuse: number) => ({ suite, fuse, titles: ["t"], detail: "" });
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
