import assert from "node:assert/strict";
import { test } from "node:test";
import { selectAffectedSuites } from "#src/lib/affected-suites.js";

const suite = "test/the-triage-claim-runs-git-off-the-daemon-loop.test.ts";
const edges = [
  "src/lib/task-id-reservation.ts",
  "test/a-remote-task-reservation-never-crosses-the-allocation-ceiling.test.ts",
  "test/plan/a-prefixed-w1-mint-ignores-the-burned-sentinel-at-the-allocation-bound.test.ts",
  "src/cli/commands/sweep.ts",
  "src/lib/daemon.ts",
  "src/lib/sweep.ts",
  "test/daemon/a-light-pass-that-is-still-running-names-what-it-waits-on.test.ts",
  "src/lib/parked-pr-remedy.ts",
  "test/sweep/a-held-rebuild-landing-claims-only-records-in-its-tree.test.ts",
  "src/lib/branch-reaper.ts",
  "src/run-task.ts",
  "test/github/a-branch-inside-a-pr-is-reaped-as-that-prs-head.test.ts",
  "test/the-fleet-reviews-plan-prs-on-a-console-product-repository.test.ts",
];

function tree(): Map<string, string> {
  const files = new Map(edges.map((path) => [path, "export {};"]));
  const up = ["..", "src"].join("/");
  const here = [".", "lib"].join("/");
  files.set(suite, `import "${up}/run-task.js";\nimport "${up}/lib/auto-triage.js";`);
  files.set("src/run-task.ts", `import "${here}/new-hop.js";`);
  files.set("src/lib/auto-triage.ts", "export {};");
  files.set("src/lib/new-hop.ts", "export {};");
  return files;
}

test("W1-T17387: the selector structurally covers every recorded edge", () => {
  const files = tree();
  for (const changed of edges) {
    const selection = selectAffectedSuites([changed], { files: new Map([[suite, ""], [changed, ""]]), pathReaders: [], symbolSuites: [] });
    assert.ok(selection.suites.includes(suite), `${changed}: floor`);
  }
  // An unrecorded module one hop behind a module the suite loads needs no new filename edge.
  const selection = selectAffectedSuites(["src/lib/new-hop.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(selection.suites.includes(suite), "structural hop");
});

test("W1-T17387: the structural rule still selects every suite the selector selected before", () => {
  const files = tree();
  const without = new Map(files);
  without.delete(suite);
  const options = { pathReaders: ["test/reader.test.ts"], symbolSuites: ["test/symbol.test.ts"] };
  for (const changed of [...edges, "package.json", "docs/guide.md"]) {
    const before = selectAffectedSuites([changed], { files: without, ...options });
    const after = selectAffectedSuites([changed], { files, ...options });
    assert.equal(after.fullRun, before.fullRun, changed);
    for (const arm of ["suites", "narrow"] as const) {
      for (const s of before[arm] ?? []) assert.ok(after[arm]?.includes(s), `${changed}: ${arm}: ${s}`);
    }
  }
  const unrelated = selectAffectedSuites(["src/isolated.ts"], { files, pathReaders: [], symbolSuites: [] });
  assert.ok(!unrelated.suites.includes(suite));
});
