/**
 * W1-T17880: a code pass outlives a change to src/lib/task-linter.ts because the review of a code pull request runs nothing
 * in it. `rmd lint-plan` runs it in its own process, for a plan-only pull request. This walk fails when that stops being so.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { reachedUnits } from "#test/helpers/unit-reach.js";

const REVIEW_COMMAND = [["src/run-task.ts", "reviewCommand"], ["src/run-task.ts", "runReview"]] as const;
const LINTER = "src/lib/task-linter.ts";
const inFile = (reached: ReadonlySet<string>, file: string): string[] => [...reached].filter((unit) => unit.startsWith(`${file}#`));

test("W1-T17880 criterion 5: the review command reaches nothing in the plan linter", () => {
  const reached = reachedUnits(REVIEW_COMMAND);
  // Controls: the walk crossed from the command into the verdict and into the plan loader.
  assert.ok(inFile(reached, "src/lib/review.ts").includes("src/lib/review.ts#judgeReview"));
  assert.ok(inFile(reached, "src/lib/plan.ts").length > 20, String(inFile(reached, "src/lib/plan.ts").length));
  assert.ok(inFile(reachedUnits([[LINTER, "lintPlan"]]), LINTER).length > 20, "the plan linter still lives at the path the exception names");
  assert.deepEqual(inFile(reached, LINTER), [],
    "a code pull request's review now runs the plan linter: remove the W1-T17880 exception in src/lib/self-sync.ts");
});

test("W1-T17880 criterion 5 control: the walk sees the plan linter through every kind of import", () => {
  const files: Record<string, string> = {
    "src/run-task.ts": 'import { judge } from "./lib/review.js";\nexport function reviewCommand() { return judge(); }',
    [LINTER]: "export interface Finding { text: string }\nexport const lintTask = () => rules;\nconst rules = [];\nexport const unused = 1;",
    "src/lib/index.ts": 'export * from "./task-linter.js";',
  };
  const walk = (review: string): string[] =>
    inFile(reachedUnits([["src/run-task.ts", "reviewCommand"]], (file) => ({ ...files, "src/lib/review.ts": review })[file]!), LINTER).sort();
  const both = [`${LINTER}#lintTask`, `${LINTER}#rules`];
  const forms = {
    named: 'import { lintTask as lint } from "./task-linter.js";\nexport function judge() { return lint(); }',
    star: 'import { lintTask } from "./index.js";\nexport const judge = () => lintTask();',
    reexport: 'export { lintTask as judge } from "./task-linter.js";',
  };
  for (const [name, review] of Object.entries(forms)) assert.deepEqual(walk(review), both, name);
  for (const [name, review] of Object.entries({
    namespace: 'import * as linter from "./task-linter.js";\nexport const judge = () => linter.lintTask();',
    dynamic: 'export async function judge() { return (await import("./task-linter.js")).lintTask(); }',
  })) assert.ok(both.every((unit) => walk(review).includes(unit)), name);
  assert.deepEqual(walk('import type { Finding } from "./task-linter.js";\nexport const judge = (found?: Finding) => found;'), [], "a type");
  assert.deepEqual(walk('import { lintTask } from "./task-linter.js";\nexport const judge = () => 1;\nexport const other = lintTask;'), [], "a unit nothing calls");
  assert.deepEqual(walk('import { gone } from "./task-linter.js";\nexport const judge = () => gone();'), [`${LINTER}#gone`], "an unresolved name");
});
