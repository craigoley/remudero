// W1-T17906: a daemon whose target is another repository parsed every file of that plan again at each reload (3,439 files,
// about 3 s of CPU for the ops plan), while the daemon of the plan's own repository parsed only what had changed.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { keepsForeignTaskUnseenDependency, loadTargetPlanForReload } from "#src/lib/drain.js";
import { loadPlan, loadPlanKeepingUnseenDependencies, PlanError, planFileParseCountsForTests, type Plan } from "#src/lib/plan.js";

const TARGET = "example/satellite";
const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

const record = (id: string, extra: string[] = [], repo = "satellite"): string =>
  [`- id: ${id}`, `  title: Test task ${id}`, `  repo: ${repo}`, "  type: implement", ...extra.map((line) => `  ${line}`), ""].join("\n");

function planOf(shards: Record<string, string>): { path: string; write(name: string, text: string): void } {
  const root = mkdtempSync(join(tmpdir(), "rmd-t17906-"));
  scratch.push(root);
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), record("W1-T917000"));
  const write = (name: string, text: string): void => writeFileSync(join(root, "plan", "tasks.d", `${name}.yaml`), text);
  for (const [name, text] of Object.entries(shards)) write(name, text);
  return { path: join(root, "plan", "tasks.yaml"), write };
}
function counted(load: () => Plan): { plan: Plan; parsed: number; reused: number } {
  const before = planFileParseCountsForTests();
  const plan = load();
  const now = planFileParseCountsForTests();
  return { plan, parsed: now.parsedBlobs - before.parsedBlobs, reused: now.reusedBlobs - before.reusedBlobs };
}
/** The plan as the daemon's other reads load it: every file parsed. */
const parsedAfresh = (path: string): Plan => loadPlanKeepingUnseenDependencies(path, keepsForeignTaskUnseenDependency(TARGET));
const outcome = (load: () => Plan): unknown => {
  try {
    const plan = load();
    return plan.tasks.map((task) => ({ ...task, invalid: task.expedite_invalid }));
  } catch (error) {
    assert.ok(error instanceof PlanError);
    return error.message;
  }
};

test("W1-T17906 criterion 1: a reload for another repository parses only the files that changed", () => {
  const { path, write } = planOf({ "W1-T917001": record("W1-T917001"), "W1-T917002": record("W1-T917002", ["depends_on: [W1-T999999]"], "remudero") });
  assert.equal(counted(() => loadTargetPlanForReload(path, TARGET)).parsed, 3);
  const again = counted(() => loadTargetPlanForReload(path, TARGET));
  assert.deepEqual([again.parsed, again.reused], [0, 3]);
  write("W1-T917001", record("W1-T917001", ["files: [src/changed.ts]"]));
  const changed = counted(() => loadTargetPlanForReload(path, TARGET));
  assert.deepEqual([changed.parsed, changed.reused], [1, 2]);
  assert.deepEqual(changed.plan.byId.get("W1-T917001")!.files, ["src/changed.ts"]);
  assert.deepEqual(changed.plan.byId.get("W1-T917002")!.depends_on, ["W1-T999999"], "another repository's task keeps its unseen dependency");
});

test("W1-T17906 criterion 2: a reload gives the plan, or the refusal, that parsing every file gives", () => {
  const cases: Record<string, Record<string, string>> = {
    "a plan": { a: record("W1-T917011", ["files: [src/a.ts]", "expedite: [not, a, reason]"]), b: record("W1-T917012", ["depends_on: [W1-T917011]"]) },
    "an unseen dependency of the target's own task": { a: record("W1-T917021", ["depends_on: [W1-T999999]"]) },
    "a depends_on that is no list": { a: record("W1-T917031", ["depends_on: W1-T917000"], "remudero") },
    "a depends_on that names no task": { a: record("W1-T917032", ["depends_on: [soon]"], "remudero") },
    "broken YAML": { a: "- id: W1-T917041\n  title: [unclosed\n" },
    "a duplicate id": { a: record("W1-T917051"), b: record("W1-T917051") },
    "a verify nobody defined": { a: record("W1-T917061", ["verify: later"]) },
  };
  for (const [name, shards] of Object.entries(cases)) {
    const { path } = planOf(shards);
    const want = outcome(() => parsedAfresh(path));
    // The first reload parses, the second reuses; the strict read before them must not hide what only this reader refuses.
    if (name.startsWith("a depends_on")) outcome(() => loadPlan(path));
    for (const when of ["parsed", "reused"]) assert.deepEqual(outcome(() => loadTargetPlanForReload(path, TARGET)), want, `${name}, ${when}`);
  }
  const { path } = planOf({ a: record("W1-T917071", ["files: [src/a.ts]"]) });
  loadTargetPlanForReload(path, TARGET).byId.get("W1-T917071")!.files!.push("src/pushed.ts");
  assert.deepEqual(loadTargetPlanForReload(path, TARGET).byId.get("W1-T917071")!.files, ["src/a.ts"], "one caller's edit never reaches the next");
});
