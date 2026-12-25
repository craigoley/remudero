import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { selectAffectedSuites, selectorEdgeFilePath } from "#src/lib/affected-suites.js";
import { repoRoot } from "#test/helpers/repo-root.js";

const suite = "test/a-diff-coverage-red-on-the-prs-own-lines-takes-a-strike-not-a-refresh.test.ts";
// The recorded edges, from the file the production reader loads.
const edgeFile = selectorEdgeFilePath(suite);
const edgeText = readFileSync(join(repoRoot(), edgeFile), "utf8");
const selectorEdges = new Map([[edgeFile, edgeText]]);
const edges = (JSON.parse(edgeText) as { edges: Array<{ path: string }> }).edges.map((edge) => edge.path);

function tree(): Map<string, string> {
  const files = new Map(edges.map((path) => [path, "export {};"]));
  const up = ["..", "src"].join("/");
  const here = [".", "lib"].join("/");
  files.set(suite, `import "${up}/run-task.js";\nimport "${up}/lib/sweep.js";`);
  files.set("src/run-task.ts", `import "${here}/new-hop.js";`);
  files.set("src/lib/sweep.ts", "export {};");
  files.set("src/lib/new-hop.ts", "export {};");
  return files;
}

test("W1-T17286: the selector structurally covers every recorded edge", () => {
  assert.ok(edges.length >= 3, "the recorded edges were read");
  // No import leads from this suite to the edge, so only its recorded edge can select it.
  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], {
      files: new Map([[suite, ""], [changed, "export {};"]]), pathReaders: [], symbolSuites: [], selectorEdges,
    });
    assert.equal(selection.fullRun, false, changed);
    assert.ok(selection.suites.includes(suite), `${changed}: floor`);
    assert.ok(selection.narrow?.includes(suite), `${changed}: narrow`);
  }
  // The modules the suite loads, and one hop behind them, reach the narrow arm with no recorded filename.
  for (const changed of ["src/run-task.ts", "src/lib/sweep.ts", "src/lib/new-hop.ts"]) {
    const selection = selectAffectedSuites([changed], { files: tree(), pathReaders: [], symbolSuites: [] });
    assert.ok(selection.narrow?.includes(suite), `${changed}: structural`);
  }
});

test("W1-T17286: the structural rule still selects every suite the selector selected before", () => {
  const files = tree();
  const without = new Map(files);
  without.delete(suite);
  const options = {
    selectorEdges: new Map<string, string>(), pathReaders: ["test/reader.test.ts"], symbolSuites: ["test/symbol.test.ts"], recentFailures: ["test/recent.test.ts"],
  };
  for (const changed of [...edges, "src/run-task.ts", "src/lib/new-hop.ts", "package.json", "docs/guide.md"]) {
    const before = selectAffectedSuites([changed], { files: without, ...options });
    const after = selectAffectedSuites([changed], { files, ...options });
    assert.equal(after.fullRun, before.fullRun, changed);
    for (const arm of ["suites", "narrow"] as const) {
      for (const s of before[arm] ?? []) assert.ok(after[arm]?.includes(s), `${changed}: ${arm}: ${s}`);
    }
  }
  // The repair only adds: the narrow arm now holds this suite where it did not before.
  assert.ok(selectAffectedSuites(["src/lib/new-hop.ts"], { files, ...options }).narrow?.includes(suite));
  const unrelated = selectAffectedSuites(["src/isolated.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(!unrelated.suites.includes(suite));
});
