import assert from "node:assert/strict";
import test from "node:test";
import { stringify } from "yaml";
import { operatorReleaseContractChanged, operatorReleasePin, releaseContractPins, releasePinMatches } from "#src/lib/operator-release.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";

const FALSIFIER = "Remove the fixture change and its acceptance test fails.\n\n- Check the failing assertion.\n";
const DESIGN = "Build the fixture change.\n";

function loadTask(fields: Record<string, unknown> = {}) {
  const plan = loadPlanFromYaml(stringify([{
    id: "TEST-T1",
    title: "A fixture task",
    repo: "remudero",
    type: "implement",
    design: DESIGN,
    ...fields,
  }]), "tasks.d/fixture.yaml");
  return plan.byId.get("TEST-T1")!;
}

test("W1-T14811 criterion 1: the loader retains string falsifiers and ignores absent or non-string values", () => {
  for (const falsifier of [FALSIFIER, ""]) {
    assert.equal(loadTask({ falsifier }).falsifier, falsifier);
  }
  const omitted = loadTask();
  assert.equal(omitted.falsifier, undefined);
  for (const falsifier of [null, 0, false, [], { text: FALSIFIER }]) {
    const task = loadTask({ falsifier });
    assert.equal(task.falsifier, undefined);
    assert.deepEqual(task, omitted, "invalid falsifiers leave existing task fields unchanged");
  }
});

test("W1-T14811 criterion 2: the loaded ops falsifier reaches the inline contract beside its design", () => {
  const task = loadTask({ falsifier: FALSIFIER });
  const contract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task });
  assert.ok(contract);
  assert.equal(contract.taskFalsifier, FALSIFIER);
  const rendered = renderTaskRecordContext({ taskId: task.id, recordPath: task.sourcePath, contract });
  assert.ok(rendered.includes(
    "    Design:\n      | Build the fixture change.\n" +
    "    Falsifier:\n      | Remove the fixture change and its acceptance test fails.\n" +
    "      |\n      | - Check the failing assertion.",
  ));

  const absentTask = loadTask();
  const absentContract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task: absentTask });
  assert.ok(absentContract);
  assert.equal(absentContract.taskFalsifier, undefined);
  const absentRendered = renderTaskRecordContext({ taskId: absentTask.id, recordPath: absentTask.sourcePath, contract: absentContract });
  assert.ok(absentRendered.includes("    Design:\n      | Build the fixture change."));
  assert.ok(!absentRendered.includes("    Falsifier:"));
});

test("a release pinned before the loader kept falsifier still covers the record, and a pinned falsifier stays a term", () => {
  const loaded = loadTask({ falsifier: FALSIFIER });
  const { falsifier: _falsifier, ...unloaded } = loaded;
  const before = operatorReleasePin(unloaded);
  assert.notEqual(operatorReleasePin(loaded), before, "the loaded falsifier is part of the hashed record");
  assert.equal(releasePinMatches(loaded, before), true, "a pin recorded before the loader kept falsifier still matches");
  assert.equal(releaseContractPins([loaded]).matches?.(loaded.id, before), true);
  const released = { ...loaded, status: "merged", risk_ruling: { operator_release_pin: before } };
  assert.equal(operatorReleaseContractChanged(released), false, "loading the falsifier voids no recorded release");
  const pinned = operatorReleasePin(loaded);
  const edited = loadTask({ falsifier: "A different falsifier.\n" });
  assert.equal(releasePinMatches(edited, pinned), false, "a release that pinned one falsifier does not cover another");
  assert.equal(releaseContractPins([edited]).matches?.(edited.id, pinned), false);
});
