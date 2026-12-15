import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { selectAffectedSuites } from "#src/lib/affected-suites.js";
import { IMPACT_MAP_FORMAT } from "#src/lib/test-impact-map.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const contract = "test/the-prerequisite-split-contract-has-no-optional-seam.test.ts";
const renamed = "test/renamed-type-contract.test.ts";
const recordedDiffs = [
  [
    "src/lib/parked-pr-remedy.ts",
    "src/lib/sweep.ts",
    "test/sweep/a-pr-whose-only-red-main-fixed-takes-main-before-a-rebuild.test.ts",
  ],
  [
    "src/cli/commands/fix.ts",
    "src/lib/refusal-amendment.ts",
    "src/lib/sweep.ts",
    "test/a-fix-rounds-refused-criterion-becomes-a-plan-amendment.test.ts",
    "test/fix-lane/a-new-path-scope-refusal-becomes-a-plan-amendment.test.ts",
  ],
];

test("W1-T15370: the selector structurally covers every recorded edge", () => {
  const paths = [...new Set(recordedDiffs.flat())];
  const files = new Map([...paths, contract].map(path => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  files.set(renamed, files.get(contract)!);

  for (const changed of [...recordedDiffs, ...paths.map(path => [path])]) {
    const selection = selectAffectedSuites(changed, {
      files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT,
      impact: {
        map: { format: IMPACT_MAP_FORMAT, sha: "main", suites: [renamed, contract], orphanReports: 0, spawnCredited: [0, 1], files: {} },
        diffText: changed.map(path => `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-export {};\n+export { x };\n`).join(""),
        drift: { distance: 0, changedSinceMap: [] },
      },
    });
    const context = changed.join(", ");
    assert.equal(selection.fullRun, false, context);
    assert.equal(selection.impactFallback, undefined, context);
    for (const suite of [contract, renamed]) {
      assert.ok(selection.suites.includes(suite), `floor missed ${suite} for ${context}`);
      assert.ok(selection.narrow?.includes(suite), `narrow missed ${suite} for ${context}`);
      assert.ok(selection.impact?.includes(suite), `impact missed ${suite} for ${context}`);
    }
  }
});

test("W1-T15370: the structural rule still selects every suite the selector selected before", () => {
  const compilerProbe = readFileSync(join(REPO_ROOT, contract), "utf8");
  const promptRender = "test/prompt-render.test.ts";
  const reader = "test/path-reader.test.ts";
  const symbol = "test/symbol-reader.test.ts";
  const recent = "test/recent-failure.test.ts";
  const commented = "test/commented-out-compiler-probe.test.ts";
  const files = new Map([
    [contract, compilerProbe],
    [renamed, compilerProbe],
    [promptRender, ""],
    [commented, compilerProbe.split("\n").map(line => `// ${line}`).join("\n")],
  ]);
  const input = { files, pathReaders: [reader], recentFailures: [recent], symbolSuites: [symbol] };
  const selection = selectAffectedSuites([contract], input);
  // The changed test, legacy prompt-render edge, path reader and recent failure all ran before.
  const previousFloor = [contract, promptRender, reader, recent];
  assert.deepEqual(selection.suites, [...previousFloor, renamed].sort());
  assert.deepEqual(selection.narrow, [...previousFloor, symbol, renamed].sort());
  assert.deepEqual(selection.recentOnly, { floor: [recent], narrow: [recent] });
});
