import assert from "node:assert/strict";
import test from "node:test";

import { harnessCommitForShellLessWorker } from "#test/helpers/run-task-commit-seam.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T19516: the symptom is still recorded when its failure occurs", async () => {
  const rows: { step: string; extra?: Record<string, unknown> }[] = [];
  const refusals: string[] = [];
  const report = "REPORT:\nThe worker saved edits but omitted its commit subject.";
  const count = await harnessCommitForShellLessWorker({
    harnessOwnsGit: true,
    commitCount: 0,
    report,
    worktreePath: REPO_ROOT,
    declaredPaths: ["src/run-task.ts"],
    leftEdits: () => true,
    log: (step, extra) => { rows.push({ step, extra }); },
    onRefusal: (reason) => { refusals.push(reason); },
    say: () => {},
  });

  const reason = "no anchored COMMIT_MESSAGE line in the report";
  assert.equal(count, 0);
  assert.deepEqual(refusals, [reason]);
  assert.deepEqual(rows, [{
    step: "implement.harness_commit_refused",
    extra: { reason, report_tail: report },
  }]);
});
