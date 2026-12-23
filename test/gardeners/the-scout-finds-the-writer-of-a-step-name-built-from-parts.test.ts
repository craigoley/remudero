import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { loadPlanFromYaml } from "#src/lib/plan.js";
import { isScoutInvestigation, scoutShard } from "#src/lib/scout-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** The record the scout drafts for `step` over a repository of these tracked files: its source files, and whether it asks for a fix. */
function draft(t: TestContext, step: string, files: Record<string, string>) {
  const repo = gitRepo({ scope: t, kind: "scout-parts" });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", ".");
  return record(step, repo.dir);
}
function record(step: string, repoRoot: string) {
  const task = loadPlanFromYaml(scoutShard({ step, older: 2, newer: 3, total: 5, files: [] }, "W1-T9001", [5], repoRoot).text, "draft.yaml").tasks[0]!;
  return { files: task.files!.slice(0, -1), investigation: isScoutInvestigation(task) };
}

test("a step whose first part the code adds is traced to the file that writes the rest", (t) => {
  assert.deepEqual(draft(t, "ci-friction.garden_filing_failed", {
    "src/gardener.ts": 'log(`${spec.name}.${repeat ? "skipped" : "garden_filing_failed"}`);',
    "src/other.ts": '// "garden_filing_failed"\nlog(`${name}.garden_filing_failed_twice`);',
  }), { files: ["src/gardener.ts"], investigation: false });
  assert.deepEqual(draft(t, "shadow.review.hosted_ci.unavailable", { "src/review.ts": 'log("review.hosted_ci.unavailable", {});' }),
    { files: ["src/review.ts"], investigation: false });
});

test("of the files that share an ending, the one that names the first part comes first", (t) => {
  assert.deepEqual(draft(t, "config.gardener_failed", {
    "src/a-shared.ts": "log(`${name}.gardener_failed`); log(`${name}.gardener_failed`);",
    "src/config.ts": 'const NAME = "config"; log(`${NAME}.gardener_failed`);',
  }).files, ["src/config.ts", "src/a-shared.ts"]);
});

test("a whole step name still wins over its parts", (t) => {
  assert.deepEqual(draft(t, "fix.push_failed", { "src/fix.ts": 'log("fix.push_failed");', "src/part.ts": 'log("push_failed"); log("push_failed");' }).files, ["src/fix.ts"]);
});

test("a one-word ending or a step list in a data file names no writer, so the record stays an investigation", (t) => {
  assert.deepEqual(draft(t, "widget.failed", { "src/a.ts": 'log("failed");', "src/b.ts": "log(`${name}.failed`);" }), { files: [], investigation: true });
  assert.deepEqual(draft(t, "widget.sync_failed", { "scripts/baseline.json": '["widget.sync_failed"]' }), { files: [], investigation: true });
});

test("the two steps filed only to locate their writer are located in this repository", () => {
  for (const step of ["ci-friction.garden_filing_failed", "shadow.review.hosted_ci.unavailable"]) {
    const { files, investigation } = record(step, REPO_ROOT);
    assert.deepEqual([files.length > 0, investigation], [true, false], step);
  }
});
