import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadPlan, type Task } from "#src/lib/plan.js";
import { lintTask, VERB_REGISTRY_FILES, verbRegistryFilesViolations } from "#src/lib/task-linter.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function task(over: Partial<Task>): Task {
  return {
    id: "W1-T99999",
    title: "a fixture task",
    repo: "remudero",
    depends_on: [],
    type: "implement",
    verify: "auto",
    risk: "medium",
    status: "queued",
    attempts: 0,
    origin: "architect",
    acceptance: [{ claim: "does the thing", proof: "unit test: does the thing" }],
    ...over,
  };
}

const checkOf = (t: Task) => lintTask(t).violations.filter((v) => v.check === "verb-registry-files");

test("W1-T13382 criterion 1: a task adding a COMMANDS verb without the registry files is warned, naming each path", () => {
  const byDesign = task({ design: "Add a new `rmd frobnicate` verb that frobs the plan.", files: ["src/run-task.ts"] });
  const byDirectInvocation = task({
    design: "Add `rmd judge-replay --model <id> --corpus <name>` and document its flag behavior.",
    files: ["src/run-task.ts"],
  });
  const byCriterion = task({
    files: ["src/run-task.ts"],
    acceptance: [{ claim: "A COMMANDS entry registers the new frobnicate verb", proof: "unit test: frobnicate" }],
  });
  for (const t of [byDesign, byDirectInvocation, byCriterion]) {
    const found = checkOf(t);
    assert.equal(found.length, 1);
    assert.equal(found[0]!.severity, "warn");
    for (const path of VERB_REGISTRY_FILES) assert.ok(found[0]!.message.includes(path), `message names ${path}`);
  }
  assert.equal(VERB_REGISTRY_FILES.length, 5);
  const partial = task({ design: "Add a new `rmd frobnicate` verb.", files: VERB_REGISTRY_FILES.slice(0, 3) });
  const message = checkOf(partial)[0]!.message;
  assert.ok(message.includes(VERB_REGISTRY_FILES[3]!) && message.includes(VERB_REGISTRY_FILES[4]!));
  assert.ok(!message.includes(VERB_REGISTRY_FILES[0]!));
});

test("W1-T13382 criterion 2: a task with no new verb, or declaring the files, is silent and never fails", () => {
  assert.deepEqual(checkOf(task({ design: "Add a flag to `rmd drain` that limits the batch.", files: ["src/lib/drain.ts"] })), []);
  assert.deepEqual(checkOf(task({ design: "Rename a helper in the linter.", files: ["src/lib/task-linter.ts"] })), []);
  // Explicit prohibitions mention the same invocation and registry noun, but do not add a verb.
  assert.deepEqual(
    checkOf(task({
      design: "Do NOT add `rmd pr open`, a COMMANDS row.",
      files: ["src/lib/task-linter.ts"],
    })),
    [],
  );
  assert.deepEqual(
    checkOf(task({ design: "Do not add a COMMANDS entry for `rmd pr open`.", files: ["src/lib/task-linter.ts"] })),
    [],
  );
  assert.deepEqual(
    checkOf(task({ design: "Add a new `rmd frobnicate` verb.", files: ["src/run-task.ts", ...VERB_REGISTRY_FILES] })),
    [],
  );
  assert.deepEqual(verbRegistryFilesViolations(task({ status: "done", design: "Add a new `rmd frobnicate` verb." })), []);
  // The warning never flips a lint result: no real task fails because of this check.
  const plan = loadPlan(join(REPO_ROOT, "plan", "tasks.yaml"));
  for (const t of plan.tasks) for (const v of verbRegistryFilesViolations(t)) assert.equal(v.severity, "warn");
  assert.equal(lintTask(task({ design: "Add a new `rmd frobnicate` verb." })).ok, lintTask(task({})).ok);
});
