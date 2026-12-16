import assert from "node:assert/strict";
import { test } from "node:test";

import { buildReadMap, selectAffectedSuites, type AffectedSuitesInput } from "#src/lib/affected-suites.js";
import { IMPACT_MAP_FORMAT } from "#src/lib/test-impact-map.js";

const census = "test/no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts";
const walker = "test/helpers/daemon-loop-walk.ts";
const legacyTest = "test/deploy-run-freshness-exempt.test.ts";
const edges = [
  ["src/run-task.ts", legacyTest],
  ["src/cli/commands/fix.ts", "src/lib/ci-remedy-execution.ts",
    "test/fix-lane/a-fix-round-never-edits-source-to-answer-a-base-inherited-red-step.test.ts"],
  ["src/cli/commands/fix.ts", "src/lib/fix-learnings-shadow.ts", "src/lib/learnings.ts", "src/lib/ledger-steps.ts",
    "src/lib/ledger.ts", "test/learning/a-fix-round-records-the-learnings-its-failure-would-match.test.ts"],
  ["docs/proof-dialect.md", "scripts/write-only-ledger-step-baseline.json", "src/lib/check-proof.ts",
    "src/lib/file-state-proof.ts", "src/lib/main-health-rung.ts", "src/lib/main-repair-acceptance.ts",
    "src/lib/proof-grammar.ts", "src/lib/review.ts", "src/lib/task-linter.ts", "src/run-task.ts",
    "test/a-main-repair-pr-carries-a-dispatcher-written-acceptance-block.test.ts",
    "test/a-main-repair-proof-is-the-red-suite-never-a-comment-line.test.ts",
    "test/a-red-main-repairs-itself-fix-pr-then-revert-pr.test.ts", "test/check-proof-base.test.ts",
    "test/proof-grammar.test.ts", "test/review/a-repair-proof-that-passes-at-the-base-is-replaced.test.ts"],
  ["src/lib/check-proof.ts", "src/lib/draft-repair.ts", "src/lib/inbox.ts", "src/lib/review.ts", "src/lib/task-linter.ts",
    "test/review/a-grep-proof-may-target-a-tracked-extensionless-file.test.ts"],
  ["src/cli/commands/run-task-verb.ts", "src/lib/block-reason.ts", "src/lib/prompt-render.ts", "src/lib/review.ts",
    "test/worker/a-build-without-its-data-stops-instead-of-inventing-it.test.ts"],
];
const edgePaths = [...new Set(edges.flat())];
const reader = "test/path-reader.test.ts";
const importer = "test/importer.test.ts";
const recent = "test/recent.test.ts";
const symbolic = "test/symbolic.test.ts";
const unrelated = "test/unrelated.test.ts";
const isolatedSource = "src/lib/new-daemon-callee.ts";

function fixture(): AffectedSuitesInput {
  const files = new Map(edgePaths.map((path) => [path, "export {};"]));
  files.set(walker, "export function loopCensusFunctions() {}");
  files.set(census, 'import { loopCensusFunctions } from "#test/helpers/daemon-loop-walk.js"; loopCensusFunctions();');
  files.set(importer, ["import", '"#src/lib/ci-remedy-execution.js";'].join(" "));
  files.set(unrelated, "");
  files.set(isolatedSource, "export function newDaemonCallee() {}");
  const suites = [...files.keys()].filter((path) => path.endsWith(".test.ts"));
  const drift = { distance: 0, changedSinceMap: [] };
  return {
    files, pathReaders: [reader], symbolSuites: [symbolic], recentFailures: [recent],
    readMap: { map: buildReadMap(suites.map((suite) => ({ suite, reads: [], listed: [] })), { sha: "base" }), drift },
    impact: {
      map: { format: IMPACT_MAP_FORMAT, sha: "base", suites, orphanReports: 0, files: {} },
      diffText: `diff --git a/${isolatedSource} b/${isolatedSource}\n--- /dev/null\n+++ b/${isolatedSource}\n@@ -0,0 +1 @@\n+${files.get(isolatedSource)}\n`,
      drift,
    },
  };
}

test("W1-T16415: the selector structurally covers every recorded edge", () => {
  const input = fixture();
  // A new source file can change the name-based walk even before any module imports it.
  for (const changed of [...edges, ...[...edgePaths, isolatedSource, walker].map((path) => [path])]) {
    const selection = selectAffectedSuites(changed, input);
    const label = changed.join(", ");
    assert.equal(selection.fullRun, false, label);
    assert.ok(selection.suites.includes(census), `${label}: floor`);
    if (changed[0] === isolatedSource) assert.equal(selection.impactFallback, undefined, label);
    assert.ok(selection.narrow?.includes(census), `${label}: narrow`);
    assert.ok(selection.impact?.includes(census), `${label}: impact`);
  }
  assert.ok(!selectAffectedSuites([unrelated], input).suites.includes(census));
});

test("W1-T16415: the structural rule still selects every suite the selector selected before", () => {
  const input = fixture();
  const files = new Map(input.files);
  files.delete(census);
  for (const path of [...edgePaths, unrelated, "Makefile"]) {
    // Supply the previous rule's contribution for its two original triggers.
    const pathReaders = path === "src/run-task.ts" || path === legacyTest ? [reader, census] : [reader];
    const before = selectAffectedSuites([path], { ...input, files, pathReaders });
    const after = selectAffectedSuites([path], input);
    assert.equal(after.fullRun, before.fullRun, path);
    assert.ok(before.suites.includes(reader) || before.fullRun, `${path}: path reader control`);
    if (path === "src/lib/ci-remedy-execution.ts") assert.ok(before.suites.includes(importer));
    for (const arm of ["suites", "narrow", "impact"] as const) {
      for (const suite of before[arm] ?? []) assert.ok(after[arm]?.includes(suite), `${path}: ${arm} lost ${suite}`);
    }
  }
});
