/**
 * W1-T15349: a dispatch brief names a task-record path only when the worker's own checkout holds that
 * file, names the ops catalog for a record that lives there, and never inlines a holdout criterion.
 * Every test drives `dispatchTaskRecord`, the one decision the dispatch call site builds its briefs from.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { dispatchTaskRecord } from "#src/cli/commands/run-task-verb.js";
import { parseTasksFromYaml, type Task } from "#src/lib/plan.js";
import { renderImplementPrompt, renderReconPrompt } from "#src/lib/prompt-render.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";

const ID = "W1-T990349";
const SHARD = `plan/tasks.d/${ID}-fixture.yaml`;
const RECORD = `- id: ${ID}
  title: "record pointer fixture"
  repo: remudero
  type: implement
  deps: []
  files: [src/lib/fixture.ts]
  acceptance:
    - claim: "the visible claim holds"
      proof: "unit test: the visible case"
    - claim: "private fixture claim"
      proof: "unit test: private fixture proof"
      holdout: true
`;
const ABSENCE =
  `- TASK ${ID}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH. The record is not in the worker's tree. ` +
  "Public task records live in plan/tasks.yaml or plan/tasks.d/<id>-<slug>.yaml on origin/main.";

/** A planner checkout and a worker checkout, laid out the way a dispatch has them. */
function trees(t: TestContext, held: { planner?: boolean; worker?: boolean }) {
  const base = mkdtempSync(join(tmpdir(), "w1t15349-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const planner = join(base, "planner");
  const worktree = join(base, "worker");
  for (const [root, holds] of [[planner, held.planner], [worktree, held.worker]] as const) {
    mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
    if (holds) writeFileSync(join(root, SHARD), RECORD);
  }
  return { base, planner, worktree, planPath: join(planner, "plan", "tasks.yaml") };
}

/** The record as a lookup hands it to the dispatch; `label` stands in for `Task.sourcePath`. */
function record(label: string): Task {
  return parseTasksFromYaml(RECORD, label)[0]!;
}

function opsTask(): Task & { catalog: "ops" } {
  return { ...record("tasks.d/fixture.yaml"), catalog: "ops" };
}

function brief(decision: ReturnType<typeof dispatchTaskRecord>): string {
  return renderTaskRecordContext({ taskId: ID, recordPath: decision.recordPath, contract: decision.recordContract });
}

test("the brief names a record path only when the worker's own tree holds that file", (t) => {
  const held = trees(t, { planner: true, worker: true });
  const present = dispatchTaskRecord(record(join(held.planner, SHARD)), held.planPath, held.worktree);
  assert.equal(present.recordPath, SHARD);
  assert.equal(readFileSync(join(held.worktree, present.recordPath!), "utf8"), RECORD);
  assert.ok(brief(present).startsWith(`- YOUR TASK'S OWN RECORD IS AT ${SHARD} `));

  // The planner's checkout holds the file and the worker's does not: nothing is named.
  const unheld = trees(t, { planner: true, worker: false });
  const absent = dispatchTaskRecord(record(join(unheld.planner, SHARD)), unheld.planPath, unheld.worktree);
  assert.equal(absent.recordPath, undefined);
  assert.doesNotMatch(brief(absent), /OWN RECORD IS AT/);
});

test("an absent record renders the absence line and never an absolute or guessed path", (t) => {
  const { base, planner, planPath, worktree } = trees(t, { planner: true, worker: false });
  const decision = dispatchTaskRecord(record(join(planner, SHARD)), planPath, worktree);
  const rendered = brief(decision);
  assert.ok(rendered.startsWith(`${ABSENCE} The task contract used for dispatch follows. [src: plan#${ID}]`));
  assert.ok(!rendered.includes(base), "no absolute path of either checkout");
  assert.ok(!rendered.includes(SHARD), "no guessed or borrowed filename");
  const recon = renderReconPrompt("", "", record(SHARD), decision.recordPath, decision.opsContract);
  assert.doesNotMatch(recon, /OWN RECORD IS AT/);
});

test("an ops catalog record is named as held in the ops catalog, not as a plan path", (t) => {
  // The worker's tree even holds a same-id file: the ops branch is decided before any path is looked for.
  const { planPath, worktree } = trees(t, { worker: true });
  const fromLookup = opsTaskRecordContract({ outcome: "found", catalog: "ops", task: opsTask() });
  for (const decision of [
    dispatchTaskRecord(opsTask(), planPath, worktree, fromLookup),
    // Marked only by the ops blob label, with no contract from the lookup.
    dispatchTaskRecord(record("tasks.d/fixture.yaml"), planPath, worktree),
    dispatchTaskRecord(record("tasks.yaml"), planPath, worktree),
  ]) {
    assert.equal(decision.recordPath, undefined);
    assert.equal(decision.opsContract?.taskCatalog, "ops");
    const rendered = brief(decision);
    assert.match(rendered, /verbatim from its ops-catalog record \(that record is not in your worktree;/);
    assert.doesNotMatch(rendered, /OWN RECORD IS AT|plan\/tasks/);
    const recon = renderReconPrompt("", "", record(SHARD), decision.recordPath, decision.opsContract);
    assert.match(recon, /ops-catalog record/);
    assert.doesNotMatch(recon, /OWN RECORD IS AT|plan\/tasks/);
  }
});

test("an ops catalog record carries its visible criteria inline and no holdout text", (t) => {
  const { planPath, worktree } = trees(t, {});
  const fromLookup = opsTaskRecordContract({ outcome: "found", catalog: "ops", task: opsTask() });
  assert.equal(fromLookup?.criteria.length, 2, "CONTROL: the lookup's contract still carries the holdout");
  const decision = dispatchTaskRecord(opsTask(), planPath, worktree, fromLookup);
  const context = brief(decision);
  for (const prompt of [
    context,
    renderReconPrompt("", "", record(SHARD), decision.recordPath, decision.opsContract),
    renderImplementPrompt(decision.promptTask, context, "run-fixture"),
  ]) {
    assert.match(prompt, /the visible claim holds/);
    assert.match(prompt, /proof: unit test: the visible case/);
    assert.doesNotMatch(prompt, /private fixture/);
  }
});

test("a core record present in the worker's tree renders byte-identically to before", (t) => {
  const { planner, planPath, worktree } = trees(t, { planner: true, worker: true });
  const task = record(join(planner, SHARD));
  const decision = dispatchTaskRecord(task, planPath, worktree);
  assert.equal(decision.recordContract, undefined);
  assert.equal(decision.promptTask, task, "the implement brief is handed the task itself");
  assert.equal(
    brief(decision),
    `- YOUR TASK'S OWN RECORD IS AT ${SHARD} — READ IT FIRST. It carries the design, rationale and ` +
      "acceptance criteria that recon would otherwise have relayed, and nothing else in this prompt contains " +
      `them. [src: plan#${ID}]`,
  );
});

test("the record renderer never throws on an absent or unresolvable record", (t) => {
  const { base, planner, planPath, worktree } = trees(t, { planner: true });
  const task = record(join(planner, SHARD));
  const broken = join(base, "broken");
  mkdirSync(join(broken, "plan"), { recursive: true });
  writeFileSync(join(broken, "plan", "tasks.yaml"), "- id: [unclosed\n");
  writeFileSync(join(broken, "plan", "tasks.d"), "a file where the shard directory belongs\n");

  for (const [plan, tree] of [
    [planPath, worktree],
    [planPath, broken],
    [planPath, join(base, "no-such-worktree")],
    [join(base, "no-such-plan", "plan", "tasks.yaml"), worktree],
  ] as const) {
    const decision = dispatchTaskRecord({ ...task, acceptance: undefined, files: undefined }, plan, tree);
    assert.equal(decision.recordPath, undefined);
    assert.ok(brief(decision).startsWith(ABSENCE));
  }
  assert.ok(renderTaskRecordContext({ taskId: ID, recordPath: undefined }).startsWith(ABSENCE));
});
