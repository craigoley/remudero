import assert from "node:assert/strict";
import { test } from "node:test";
import { computedTestFolder, type Plan, type Task } from "#src/lib/plan.js";
import { lintPlan, type LintOpts } from "#src/lib/task-linter.js";

const MAP = "scripts/test-placement/subsystem-map.json";

function placement(files: string[]) {
  const task: Task = {
    id: "W1-T20431", title: "A filed test keeps its folder", repo: "remudero", depends_on: [], type: "implement", verify: "auto",
    risk: "low", status: "queued", attempts: 0, origin: "architect", files,
    acceptance: [{ claim: "The placement is checked", proof: "unit test: filed test placement" }],
  };
  const plan: Plan = { tasks: [task], byId: new Map([[task.id, task]]) };
  const opts: LintOpts = { addedTaskIds: new Set([task.id]), pathExistsAtBase: (path) => path === MAP };
  return lintPlan(plan, () => opts).get(task.id)!.violations.filter((v) => v.check === "placement-divergence");
}

// The three filings that were approved and then refused on 2026-12-31. No declared module and no word of the name points to a folder.
const refused = [
  ["routing", "the-fleet-sign-in-is-written-after-the-staged-one-is-proven"],
  ["deploy", "an-exit-revival-that-waits-behind-the-launcher-lock-records-how-long-it-waited"],
  ["ci", "pin-pre-clock-fix-test-titles"],
] as const;

test("W1-T20431 criterion 1: a filed test that nothing places keeps the known folder its draft chose", () => {
  for (const [folder, slug] of refused) {
    assert.notEqual(computedTestFolder(slug, [], slug), folder, "the computed folder is only the fallback");
    assert.deepEqual(placement([`test/${folder}/${slug}.test.ts`]), [], slug);
  }
});

test("W1-T20431 criterion 2: invariant:evidence-still-decides — a test with evidence, or in no known folder, is still refused", () => {
  const slug = refused[0][1];
  assert.equal(placement(["src/lib/task-linter.ts", "test/inbox/filed-test-placement.test.ts"]).length, 1, "a declared module places it");
  for (const path of [`test/${slug}.test.ts`, `test/no-such-folder/${slug}.test.ts`, `test/deploy/no-such-level/${slug}.test.ts`]) {
    assert.equal(placement([path]).length, 1, path);
  }
});
