import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const suite = "test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts";
const recordedEdges = [
  "docs/cli-reference.md",
  "docs/operator-guide.md",
  "src/lib/bakeoff-trigger.ts",
  "src/lib/cash-invoice-reconcile.ts",
  "src/run-task.ts",
  "test/help-renders-a-summary-not-a-paragraph.test.ts",
  "test/routing/an-open-weight-lead-waits-for-a-reconciled-invoice.test.ts",
  "src/cli/commands/review.ts",
  "src/cli/commands/run-task-verb.ts",
  "src/lib/arm-auto-merge.ts",
  "src/lib/gh-read-broker.ts",
  "src/lib/review.ts",
  "src/lib/status.ts",
  "src/lib/task-dispatch-hold.ts",
  "src/lib/tick-read-worker.ts",
  "src/lib/untasked-review.ts",
  "test/arm-outcome-five-sites.test.ts",
  "test/github/a-held-tasks-pr-is-not-mergeable-until-the-operator-releases-it.test.ts",
  "test/github/every-arm-lane-reads-the-task-hold-before-it-arms.test.ts",
  "test/retro-prepublish-validation.test.ts",
  "test/review.test.ts",
  "test/verdict-calibration-join-fraction.test.ts",
  "scripts/write-only-ledger-step-baseline.json",
  "src/lib/redesign-gardener.ts",
  "test/gardeners/the-redesign-architect-reads-ops-catalog-refusal-holds.test.ts",
  "src/lib/drain.ts",
  "src/lib/sweep.ts",
  "test/dispatch/an-expedited-task-is-admitted-past-the-wip-hold.test.ts",
  "src/cli/commands/fix.ts",
  "src/lib/fix-round-rename-dodge.ts",
  "src/lib/gate-gardener.ts",
  "test/fix-lane/a-fix-round-that-renames-a-regex-matched-symbol-is-refused-before-push.test.ts",
  "src/lib/refusal-amendment.ts",
  "test/fix-lane/a-new-path-scope-refusal-becomes-a-plan-amendment.test.ts",
  "src/lib/inbox-bakeoff.ts",
  "src/lib/worker-provider.ts",
  "test/routing/an-interrupted-bakeoff-that-spent-nothing-is-requeued.test.ts",
  "test/routing/the-deployment-bake-off-runs-from-the-cadence.test.ts",
  "src/lib/compaction.ts",
  "src/lib/garden-registry.ts",
  "src/lib/papercuts.ts",
  "src/lib/plan.ts",
  "src/lib/worker.ts",
  "test/gardeners/a-gardener-that-files-a-new-task-reserves-its-id-for-the-sealed-landing.test.ts",
  "test/gardeners/every-machine-shard-generator-passes-the-changed-task-plan-lint.test.ts",
  "test/ledger/a-worker-reports-the-tool-friction-it-hit.test.ts",
  "test/fix-lane/a-fix-round-refreshes-when-main-already-fixes-the-red.test.ts",
] as const;

function input(includeSuite = true) {
  const paths = includeSuite ? [...recordedEdges, suite] : [...recordedEdges];
  const files = new Map(paths.map(path => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  return { files, pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT };
}

test("W1-T16365: the selector structurally covers every recorded edge", () => {
  const selectionInput = input();
  for (const edge of recordedEdges) {
    const selection = selectAffectedSuites([edge], selectionInput);
    assert.equal(selection.fullRun, false, edge);
    assert.ok(selection.suites.includes(suite), `${edge}: floor`);
    assert.ok(selection.narrow?.includes(suite), `${edge}: structural narrow selection`);
  }
});

test("W1-T16365: the structural rule still selects every suite the selector selected before", () => {
  const before = input(false);
  const after = input();
  for (const edge of recordedEdges) {
    const previouslySelected = selectAffectedSuites([edge], before);
    const selected = selectAffectedSuites([edge], after);
    assert.equal(selected.fullRun, false, edge);
    for (const priorSuite of previouslySelected.suites) {
      assert.ok(selected.suites.includes(priorSuite), `${edge}: preserve ${priorSuite}`);
    }
    for (const priorSuite of previouslySelected.narrow ?? []) {
      assert.ok(selected.narrow?.includes(priorSuite), `${edge}: preserve narrow ${priorSuite}`);
    }
  }
});
