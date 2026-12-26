import assert from "node:assert/strict";
import test from "node:test";
import { workerVisibleRecordPath } from "#test/helpers/run-task-test.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { renderImplementPrompt, renderReconPrompt } from "#src/lib/prompt-render.js";
import { isOpsBlobLabel, opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";

const ID = "W1-T990002";
const LABEL = `tasks.d/${ID}-fixture.yaml`;
const [PARSED] = parseTasksFromYaml(`- id: ${ID}
  title: "An ops task whose recon must see its own contract"
  repo: remudero
  type: implement
  files:
    - src/lib/fixture.ts
  acceptance:
    - claim: "the fixture claim holds"
      proof: "unit test: the fixture case"
  design: |
    Inline the contract.
`, LABEL);
// As a successful ops lookup hands the task over: marked `catalog: "ops"` (task-lookup.ts foundOpsTask).
const OPS_TASK = { ...PARSED!, catalog: "ops" as const };

const CORE_POINTER =
  "YOUR TASK'S OWN RECORD IS AT plan/tasks.d/W1-T990002-fixture.yaml — the design, rationale and acceptance " +
  "criteria for the task above live there, one `Read` away; this recon need not guess them.";

test("W1-T16580 criterion 1: an ops-catalog task's recon brief carries its contract inline and names no tasks.d path", () => {
  const contract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task: OPS_TASK });
  assert.ok(contract);
  assert.equal(isOpsBlobLabel(LABEL), true);
  // The path the dispatch derives from the blob label: nothing.
  const recordPath = workerVisibleRecordPath("/repo/plan/tasks.yaml", LABEL);
  const prompt = renderReconPrompt("PLAN INDEX", "", OPS_TASK, recordPath, contract);
  assert.ok(prompt.includes(renderTaskRecordContext({ taskId: ID, recordPath, contract })));
  assert.ok(prompt.includes(`Title:\n      | ${OPS_TASK.title}`));
  assert.ok(prompt.includes("      | src/lib/fixture.ts"));
  assert.ok(prompt.includes("(a) the fixture claim holds\n        proof: unit test: the fixture case"));
  assert.ok(prompt.includes("Design:\n      | Inline the contract."));
  assert.ok(!prompt.includes("HELD IN THE PRIVATE OPS CATALOG"));
  assert.ok(!prompt.includes("one `Read` away"));
  assert.doesNotMatch(prompt, /tasks\.d/);
  // CONTROL: the same marked task with no contract still gets the held-record notice, no body.
  assert.ok(renderReconPrompt("", "", OPS_TASK, recordPath).includes("HELD IN THE PRIVATE OPS CATALOG"));
});

test("W1-T16580 criterion 2: workerVisibleRecordPath refuses an ops-catalog blob label instead of passing it through", () => {
  for (const label of [LABEL, "tasks.yaml", "tasks.d/x.yaml"]) {
    assert.equal(workerVisibleRecordPath("/repo/plan/tasks.yaml", label), undefined, label);
  }
  // CONTROL: a real tree-relative path still passes through, and so does an absolute in-tree one.
  assert.equal(workerVisibleRecordPath("/repo/plan/tasks.yaml", `plan/${LABEL}`), `plan/${LABEL}`);
  assert.equal(workerVisibleRecordPath("/repo/plan/tasks.yaml", `/repo/plan/${LABEL}`), `plan/${LABEL}`);
  assert.equal(isOpsBlobLabel(`plan/${LABEL}`), false);
});

test("W1-T16580 criterion 3: a core-catalog recon brief keeps its in-tree record sentence byte-identical", () => {
  const core = { id: ID, title: OPS_TASK.title };
  assert.equal(
    renderReconPrompt("", "", core, `plan/${LABEL}`),
    [renderReconPrompt(""), `TASK: ${ID} — ${core.title}`, CORE_POINTER].join("\n\n"),
  );
});

test("W1-T16580 criterion 4: an ops-catalog implement brief keeps its inline contract byte-identical", () => {
  const contract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task: OPS_TASK })!;
  const inline = renderTaskRecordContext({ taskId: ID, recordPath: undefined, contract });
  assert.ok(inline.startsWith(
    "- YOUR TASK'S OWN CONTRACT, verbatim from its ops-catalog record (that record is not in your worktree; " +
      `nothing else in this prompt contains it). [src: plan#${ID}]\n    Title:\n      | ${OPS_TASK.title}\n    Files:\n`));
  const implement = renderImplementPrompt(OPS_TASK, inline, "run-fixture");
  assert.ok(implement.includes(inline));
});
