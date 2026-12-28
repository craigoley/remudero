// @source-text-subject: the subject is which predicate src/lib/inbox.ts and src/lib/draft-repair.ts bind. The verdicts are the same before
// and after the reuse, so only the import and the absent local copy tell a shared predicate from a second one.
//
// drain.ts re-exports workflowPaths from task-linter.ts, and inbox.ts imports it from that defining module:
// drain.ts already reaches inbox.ts (through sweep.ts and bakeoff-trigger.ts), so an inbox -> drain import
// would close a cycle. This suite does NOT claim drain's closure excludes inbox.ts.
// draft-repair.ts also binds workflowPaths from task-linter.ts, which it already imports for other checks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";

import { workflowPaths } from "#src/lib/drain.js";
import { repairDraftedFragment, type DraftRepairFacts } from "#src/lib/draft-repair.js";
import { inboxDraftExampleFragmentYaml, lintDraftedFragment } from "#src/lib/inbox.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { workflowPaths as definedWorkflowPaths } from "#src/lib/task-linter.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function humanAskVerdict(file: string): { blocked: boolean; workflow: boolean } {
  const [task] = parseTasksFromYaml(inboxDraftExampleFragmentYaml(), "shared workflow predicate fixture");
  task.files = [file];
  task.verify = "human";
  const [parsed] = parseTasksFromYaml(stringify([task]), "shared workflow predicate fixture");
  const violations = lintDraftedFragment(stringify([task]), "followup:shared-predicate", undefined,
    new Set(["remudero", "none"]), () => false, undefined, () => false);
  return {
    blocked: violations.some((v) => v.check === "draft-human-ask-repeated"),
    workflow: workflowPaths(parsed).length > 0,
  };
}

/** Every module depcruise reaches from `entry`, `entry` included. */
function importClosure(entry: string): string[] {
  const cruise = spawnSync(join(REPO_ROOT, "node_modules", ".bin", "depcruise"),
    [entry, "--config", ".dependency-cruiser.cjs", "--output-type", "json"],
    { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert.equal(cruise.status, 0, cruise.stderr);
  return (JSON.parse(cruise.stdout) as { modules: Array<{ source: string }> }).modules.map((m) => m.source);
}

test("inbox reuses the workflowPaths export from drain without an import cycle", () => {
  assert.equal(workflowPaths, definedWorkflowPaths, "drain's export is task-linter's function, not a copy");

  const inbox = readFileSync(join(REPO_ROOT, "src", "lib", "inbox.ts"), "utf8");
  assert.match(inbox, /^import \{[^}]*\bworkflowPaths\b[^}]*\} from "\.\/task-linter\.js";$/m);
  assert.doesNotMatch(inbox, /declaresWorkflowPath/, "inbox keeps no local copy of the predicate");

  const closure = importClosure("src/lib/task-linter.ts");
  assert.ok(closure.includes("src/lib/task-linter.ts") && closure.length > 1, "the cruise saw the graph");
  assert.ok(!closure.includes("src/lib/inbox.ts"), "the module inbox imports from never leads back to inbox");

  for (const [file, workflow] of [
    [".github/workflows/ci.yml", true],
    ["./.github/workflows/ci.yml", true],
    [" .github/workflows/ci.yml ", true],
    ["docs/.github/workflows/ci.yml", false],
    [".github/workflows.md", false],
    ["src/lib/plan.ts", false],
  ] as const) {
    assert.deepEqual(humanAskVerdict(file), { blocked: !workflow, workflow }, JSON.stringify(file));
  }
});

test("W1-T18922 criterion 1: draft-repair imports the shared workflowPaths predicate from task-linter", () => {
  const repair = readFileSync(join(REPO_ROOT, "src", "lib", "draft-repair.ts"), "utf8");
  assert.match(repair, /^import \{[^}]*\bworkflowPaths\b[^}]*\} from "\.\/task-linter\.js";$/m);
  assert.doesNotMatch(repair, /\b(?:function|const|let|var)\s+workflowPaths\b/);
});

test("W1-T18922 criterion 2: draft-repair keeps no declaresWorkflowPath helper or stale inbox.ts reference", () => {
  const repair = readFileSync(join(REPO_ROOT, "src", "lib", "draft-repair.ts"), "utf8");
  assert.doesNotMatch(repair, /declaresWorkflowPath|inbox\.ts/);
});

test("W1-T18922 criterion 3: a workflow path still repairs to verify human and a docs path to verify auto", () => {
  const [task] = parseTasksFromYaml(inboxDraftExampleFragmentYaml(), "shared workflow repair fixture");
  for (const [file, verify] of [
    [".github/workflows/ci.yml", "human"],
    ["./.github/workflows/ci.yml", "human"],
    [" .github/workflows/ci.yml ", "human"],
    ["docs/.github/workflows/ci.yml", "auto"],
    [".github/workflows.md", "auto"],
    ["src/lib/plan.ts", "auto"],
  ] as const) {
    const dirty = stringify([{ ...task, files: [file], verify: "manual" }]);
    const facts: DraftRepairFacts = {
      pathExists: (path) => path === file,
      expectedTestPath: (title) => `test/plan/${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.test.ts`,
    };
    const fixed = repairDraftedFragment(dirty, [{ check: "shard-shape" }], facts);
    assert.deepEqual(fixed.repaired, [`verify:${task.id}`], file);
    const [repaired] = parseTasksFromYaml(fixed.fragmentYaml, "shared workflow repair fixture");
    assert.equal(repaired.verify, verify, file);
    assert.deepEqual(repaired.files, [file]);
  }
});
