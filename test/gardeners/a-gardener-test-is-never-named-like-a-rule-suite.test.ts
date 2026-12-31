/**
 * OBSERVED 2026-12-31: the fix lane gardener's costliest cause was a refusal by the `census-rename-dodge` rule. It named
 * the new test after that cause, lint-plan read "census" in the file name as a CI rule suite, and refused the record. Two
 * such refusals kept the gardener from filing anything for a day.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { defectEventsOf, FIX_LANE_LADDER } from "#src/lib/fix-lane-gardener.js";
import { draftShard, type FlowAction } from "#src/lib/flow-remedy-gardener.js";
import { loadPlanFromYaml, newTestPath, type Task } from "#src/lib/plan.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { isRuleSuitePath } from "#src/lib/rule-suites.js";
import { scoutShard } from "#src/lib/scout-gardener.js";
import { extractTestFeatures } from "#src/lib/test-placement.js";
import { newShardRuleSuiteViolations, ruleSuitePrecheckScopeViolations } from "#src/lib/task-linter.js";

const NOW = Date.UTC(2026, 11, 31, 18);
const dodge = (reader: string) =>
  `census-rename-dodge: oldName → newName leaves an unchanged reader at ${reader}:12; rewritten src/lib/a.ts:3: newName();`;
const refused = (pr: number, reason: string): LedgerRecord =>
  ({ step: "fix.commit_refused", ts: new Date(NOW - pr * 3_600_000).toISOString(), pr_number: pr, reason });

/** What lint-plan says of a record the base does not hold, for the two rules that read a test's name. */
function suiteRefusals(task: Task): string[] {
  const absent = () => false;
  const fresh = { riskTransition: { baseTask: undefined }, pathExistsAtBase: absent, moduleExists: absent } as never;
  return [...newShardRuleSuiteViolations(task, fresh), ...ruleSuitePrecheckScopeViolations(task, fresh)].map(v => v.check);
}

const taskOf = (yaml: string): Task => loadPlanFromYaml(yaml, "drafted").tasks[0]!;

function fixLaneTask(key: string): Task {
  const action = { class: "draft", target: "x", origin: `fix-lane:${key}`, rung: 1, reason: "r", charges: [], population: [3],
    price: { key, hours: 3, prs: 2, owners: ["fix-lane"] } } as unknown as FlowAction;
  const search = { filesContaining: () => [{ file: "src/lib/sweep.ts", hits: 2 }], fileExists: () => true };
  return taskOf(draftShard(action, "W1-T99004", search, FIX_LANE_LADDER));
}

test("a fix-lane record for a refusal by the census rename rule passes the plan check's rule-suite rules", () => {
  const [event] = defectEventsOf([refused(1, dodge("test/a.test.ts"))], NOW);
  const task = fixLaneTask(event!.key);
  assert.equal(task.origin, "fix-lane:commit-refused:census-rename-dodge");
  assert.deepEqual(suiteRefusals(task), []);
  // The rules still refuse a record that does name a rule suite, so the empty answer above is not a blind check.
  const suite = "test/sweep/a-new-census.test.ts";
  assert.deepEqual(suiteRefusals({ ...task, files: ["src/lib/sweep.ts", suite] }), ["new-shard-rule-suite", "rule-suite-precheck-scope"]);
});

test("the scout's record for a step whose name holds such a word passes them too", () => {
  const scout = scoutShard({ step: "fix.baseline_refused", older: 2, newer: 3, total: 5, files: ["src/lib/review.ts"] }, "W1-T99005", [5]);
  assert.equal(scout.refused, undefined);
  assert.deepEqual(suiteRefusals(taskOf(scout.text)), []);
});

test("a machine-named test swaps only the words that make a rule suite, in any letter case", () => {
  const src = ["src/lib/sweep.ts"];
  const name = (slug: string) => newTestPath(slug, src, "sweep").split("/").at(-1);
  assert.equal(name("a-census-a-Ratchet-and-baselines"), "a-count-a-limit-and-references.test.ts");
  assert.equal(name("a-plain-cause"), "a-plain-cause.test.ts");
  assert.equal(isRuleSuitePath(newTestPath("a-census-a-Ratchet-and-baselines", src, "sweep")), false);
});

test("a plain name does not hide a real rule suite: its folder and its code still show it", () => {
  const task = fixLaneTask("commit-refused:census-rename-dodge");
  assert.deepEqual(suiteRefusals({ ...task, files: ["src/lib/sweep.ts", "test/rules/a-plain-name.test.ts"] }),
    ["new-shard-rule-suite", "rule-suite-precheck-scope"]);
  const path = newTestPath("a-new-census", ["src/lib/sweep.ts"], "sweep");
  // Split, so that this file does not read as a walk of the repository itself.
  const walks = ["execFileSync('git', ['ls-", "files', 'src'], { cwd: REPO_ROOT });"].join("");
  assert.equal(isRuleSuitePath(path), false);
  assert.equal(extractTestFeatures(path, walks).kind, "rule");
});

test("the census rename rule's refusals on different lines are one fix-lane class, and each keeps its evidence", () => {
  const events = defectEventsOf([refused(1, dodge("test/a.test.ts")), refused(2, dodge("test/b.test.ts"))], NOW);
  assert.deepEqual(events.map(e => e.key), ["commit-refused:census-rename-dodge", "commit-refused:census-rename-dodge"]);
  assert.deepEqual(events.map(e => /test\/[ab]\.test\.ts/.exec(e.evidence)?.[0]).sort(), ["test/a.test.ts", "test/b.test.ts"]);
});
