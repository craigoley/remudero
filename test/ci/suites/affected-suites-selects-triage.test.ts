import assert from "node:assert/strict";
import { test } from "node:test";
import { selectAffectedSuites } from "#src/lib/affected-suites.js";

const triage = "test/triage.test.ts";
const recordedDiffs = [
  [
    "src/lib/task-id-reservation.ts",
    "test/a-remote-task-reservation-never-crosses-the-allocation-ceiling.test.ts",
    "test/plan/a-prefixed-w1-mint-ignores-the-burned-sentinel-at-the-allocation-bound.test.ts",
  ],
  [
    "src/cli/commands/sweep.ts",
    "src/lib/daemon.ts",
    "src/lib/sweep.ts",
    "test/daemon/a-light-pass-that-is-still-running-names-what-it-waits-on.test.ts",
  ],
  ["src/lib/parked-pr-remedy.ts", "test/sweep/a-held-rebuild-landing-claims-only-records-in-its-tree.test.ts"],
  [
    "src/lib/branch-reaper.ts",
    "src/run-task.ts",
    "test/github/a-branch-inside-a-pr-is-reaped-as-that-prs-head.test.ts",
  ],
  ["src/lib/sweep.ts", "test/the-fleet-reviews-plan-prs-on-a-console-product-repository.test.ts"],
];

function select(changed: string[], extra: Array<[string, string]> = [], more: object = {}) {
  const files = new Map<string, string>([[triage, "export {};\n"], ...extra]);
  for (const path of changed) if (!files.has(path)) files.set(path, "export {};\n");
  return selectAffectedSuites(changed, { files, pathReaders: [], ...more });
}

test("W1-T17401: the selector structurally covers every recorded edge", () => {
  const paths = [...new Set(recordedDiffs.flat())];
  for (const changed of [...recordedDiffs, ...paths.map((path) => [path])]) {
    const selection = select(changed);
    assert.equal(selection.fullRun, false, changed.join(", "));
    assert.ok(selection.suites.includes(triage), `floor missed ${triage} for ${changed.join(", ")}`);
  }
});

test("W1-T17401: the structural rule still selects every suite the selector selected before", () => {
  const reader = "test/path-reader.test.ts";
  const recent = "test/recent-failure.test.ts";
  const symbol = "test/symbol-reader.test.ts";
  const unrelated = "test/unrelated.test.ts";
  const extra: Array<[string, string]> = [[reader, ""], [recent, ""], [symbol, ""], [unrelated, ""]];
  const selection = select(["src/lib/sweep.ts"], extra, { pathReaders: [reader], recentFailures: [recent], symbolSuites: [symbol] });
  assert.ok(selection.suites.includes(reader));
  assert.ok(selection.suites.includes(recent));
  assert.ok(selection.suites.includes(triage));
  assert.ok(selection.narrow?.includes(symbol));
  assert.ok(!selection.suites.includes(unrelated));
  // A changed suite still selects itself.
  assert.deepEqual(select([unrelated], extra).suites, [unrelated]);
});
