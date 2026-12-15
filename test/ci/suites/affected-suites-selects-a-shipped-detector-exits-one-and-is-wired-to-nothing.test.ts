import assert from "node:assert/strict";
import { test } from "node:test";
import { selectAffectedSuites } from "#src/lib/affected-suites.js";

const detector = "test/a-shipped-detector-exits-one-and-is-wired-to-nothing.test.ts";
const edges = [
  "src/lib/ledger.ts",
  "src/lib/operator-interventions.ts",
  "src/lib/replay-harness.ts",
  "src/lib/run-child.ts",
  "src/run-child-main.ts",
  "src/run-task.ts",
  "test/a-build-run-executes-in-a-detached-child.test.ts",
  "test/run-child-shadow-a-probe-child-records-what-a-run-child-costs.test.ts",
  "src/lib/proof-missing-export.ts",
  "test/review/subpath-missing-export.test.ts",
  "src/cli/commands/fix.ts",
  "src/lib/fix-routing-learner.ts",
  "test/fix-lane-routing-learns-from-commit-acceptance.test.ts",
  "test/fix-lane/fix-routing-evidence-is-read-from-rotation-digests.test.ts",
];

function tree(): Map<string, string> {
  const files = new Map(edges.map(path => [path, "export {};"]));
  files.set(detector, "export {};");
  // Model the production dependency shape: a scanned test imports code, possibly through a helper.
  files.set("test/helpers/consumer.ts", edges.filter(path => path.startsWith("src/"))
    .map(path => `import "#${path.replace(/\.ts$/, ".js")}";`).join("\n"));
  files.set("test/consumer.test.ts", 'import "#test/helpers/consumer.js";\nconst env = { ...process.env, NODE_V8_COVERAGE: "" };');
  return files;
}

test("W1-T15307: the selector structurally covers every recorded edge", () => {
  const files = tree();
  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], { files, pathReaders: [], symbolSuites: [] });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(detector), `${changed}: floor`);
    assert.ok(selection.narrow?.includes(detector), `${changed}: narrow`);
  }
  // Unrecorded members of the same population must work without another filename edge.
  for (const changed of ["test/new-consumer.test.ts", "test/helpers/new-helper.ts", "src/new-dependency.ts"]) {
    const expanded = new Map(files);
    expanded.set(changed, "export {};");
    expanded.set("test/new-consumer.test.ts", `import "#${changed.replace(/\.ts$/, ".js")}";\nconst env = { ...process.env, NODE_V8_COVERAGE: "" };`);
    const selection = selectAffectedSuites([changed], { files: expanded, pathReaders: [], symbolSuites: [] });
    assert.ok(selection.suites.includes(detector), `${changed}: structural floor`);
    assert.ok(selection.narrow?.includes(detector), `${changed}: structural narrow`);
  }
});

test("W1-T15307: the structural rule still selects every suite the selector selected before", () => {
  const files = tree();
  const withoutDetector = new Map(files);
  withoutDetector.delete(detector);
  const options = { pathReaders: ["test/reader.test.ts"], symbolSuites: ["test/symbol.test.ts"],
    recentFailures: ["test/recent.test.ts"] };
  for (const changed of [...edges, "package.json", "docs/guide.md"]) {
    const before = selectAffectedSuites([changed], { files: withoutDetector, ...options });
    const after = selectAffectedSuites([changed], { files, ...options });
    assert.equal(after.fullRun, before.fullRun, changed);
    for (const arm of ["suites", "narrow"] as const) {
      assert.ok((before[arm]?.length ?? 0) > 0 || before.fullRun, `${changed}: populated control`);
      for (const suite of before[arm] ?? []) assert.ok(after[arm]?.includes(suite), `${changed}: ${arm}: ${suite}`);
    }
  }
  // The pre-existing eight explicit edges remain valid even without a graph importer.
  for (const changed of edges.slice(0, 8)) {
    const sparse = new Map([[detector, ""], [changed, ""]]);
    assert.ok(selectAffectedSuites([changed], { files: sparse, pathReaders: [] }).suites.includes(detector));
  }
  const unrelated = selectAffectedSuites(["src/isolated.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(!unrelated.suites.includes(detector));
});
