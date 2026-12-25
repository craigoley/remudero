import assert from "node:assert/strict";
import { test } from "node:test";
import { selectAffectedSuites } from "#src/lib/affected-suites.js";

const suite = "test/every-env-name-a-source-file-reads-is-registered.test.ts";
// This suite came with a pull request that has not merged, so no rule can name it: every hard-coded path must
// resolve at head (W1-T9869). Its recorded diff is covered by the source files that changed with it.
const suiteNotOnMain = "test/ci/suites/a-spawner-reaps-the-static-record-of-its-own-exited-writer.test.ts";
const recordedDiffs = [
  [
    "src/lib/board-worker.ts",
    "src/lib/child-entry-argv.ts",
    "src/lib/read-model-slow-lane.ts",
    "src/lib/read-model-worker.ts",
    "src/lib/serve.ts",
    "src/lib/status.ts",
    "src/lib/worker-heaps.ts",
    "test/serve-starts-its-workers-from-current-worker-bundles.test.ts",
  ],
  [
    "scripts/write-only-ledger-step-baseline.json",
    "src/lib/commit-message.ts",
    "src/lib/test-slot.ts",
    "src/lib/typecheck-run.ts",
    suiteNotOnMain,
  ],
];

function select(changed: string[], extra: Array<[string, string]> = [], more: object = {}) {
  const files = new Map<string, string>([[suite, "export {};\n"], ...extra]);
  for (const path of changed) if (!files.has(path)) files.set(path, "export {};\n");
  return selectAffectedSuites(changed, { files, pathReaders: [], ...more });
}

test("W1-T18961: the selector structurally covers every recorded edge", () => {
  const paths = [...new Set(recordedDiffs.flat())].filter((path) => path !== suiteNotOnMain);
  for (const changed of [...recordedDiffs, ...paths.map((path) => [path])]) {
    const selection = select(changed);
    assert.equal(selection.fullRun, false, changed.join(", "));
    assert.ok(selection.suites.includes(suite), `missed ${suite} for ${changed.join(", ")}`);
  }
  // Structural: a src file never recorded still selects it.
  assert.ok(select(["src/lib/never-recorded-before.ts"]).suites.includes(suite));
});

test("W1-T18961: the structural rule still selects every suite the selector selected before", () => {
  const reader = "test/path-reader.test.ts";
  const unrelated = "test/unrelated.test.ts";
  const extra: Array<[string, string]> = [[reader, ""], [unrelated, ""]];
  const selection = select(["src/lib/serve.ts"], extra, { pathReaders: [reader] });
  assert.ok(selection.suites.includes(reader));
  assert.ok(selection.suites.includes(suite));
  assert.ok(!selection.suites.includes(unrelated));
  assert.deepEqual(select([unrelated], extra).suites, [unrelated]);
});
