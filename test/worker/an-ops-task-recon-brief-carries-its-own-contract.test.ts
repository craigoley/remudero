import assert from "node:assert/strict";
import test from "node:test";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { renderReconPrompt } from "#src/lib/prompt-render.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";

const RECORD_PATH = "tasks.d/W1-T990001-recon-fixture.yaml";
const [TASK] = parseTasksFromYaml(`- id: W1-T990001
  title: "An ops task whose recon must see its contract"
  repo: remudero
  type: implement
  files:
    - src/lib/recon-fixture.ts
    - test/worker/recon-fixture.test.ts
  acceptance:
    - claim: "the first recon claim holds"
      proof: "grep: W1-T990001 criterion 1 in test/worker/recon-fixture.test.ts"
    - claim: "the second recon claim holds"
      proof: "unit test: second recon case"
  design: |
    1. Deliver the contract to recon.
    - Preserve this bullet.

    ## Preserve this heading too.
`, RECORD_PATH, undefined, {}, "preserve-external");

function opsContract() {
  const contract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task: TASK! });
  assert.ok(contract);
  return contract;
}

test("W1-T14812 criterion 1: an ops recon prompt carries title, files, every exact claim and proof, and design inline", () => {
  const task = TASK!;
  const contract = opsContract();
  // Dispatch suppresses recordPath for ops tasks; also reject a stale pointer supplied by a caller.
  for (const recordPath of [undefined, RECORD_PATH]) {
    const prompt = renderReconPrompt("PLAN INDEX", "OPERATOR NOTES", task, recordPath, contract);
    const record = renderTaskRecordContext({ taskId: task.id, recordPath, contract });
    assert.ok(prompt.includes(record), "the shared renderer's whole cited block reaches recon");
    assert.ok(prompt.includes(`Title:\n      | ${task.title}`));
    assert.equal(task.files?.length, 2);
    for (const file of task.files!) assert.ok(prompt.includes(`      | ${file}`));
    assert.equal(task.acceptance?.length, 2);
    for (const [i, criterion] of task.acceptance!.entries()) {
      assert.ok(prompt.includes(`(${String.fromCharCode(97 + i)}) ${criterion.claim}\n        proof: ${criterion.proof}`));
    }
    assert.equal(task.design, "1. Deliver the contract to recon.\n- Preserve this bullet.\n\n## Preserve this heading too.\n");
    assert.ok(prompt.includes("Design:\n      | 1. Deliver the contract to recon.\n      | - Preserve this bullet.\n      |\n      | ## Preserve this heading too."));
    assert.ok(!prompt.includes("RECORD IS AT"));
    assert.ok(!prompt.includes(RECORD_PATH));
    assert.ok(prompt.endsWith("PLAN INDEX\n\nOPERATOR NOTES"));
  }
  const pointer = renderReconPrompt("", "", task, RECORD_PATH);
  assert.ok(pointer.includes(`RECORD IS AT ${RECORD_PATH}`));
  for (const criterion of task.acceptance!) assert.ok(!pointer.includes(criterion.proof));
});

// Frozen from renderReconPrompt at 0441a6190391d0752e2c49d851a49c5d759e9b93.
const FROZEN_INSTRUCTIONS =
  "You are a RECON worker. Do NOT modify anything. Inspect the current git " +
  "repository READ-ONLY and report what you observe: its remote, its recent commit " +
  "history, and the shape of the working tree. Use whichever of your available tools " +
  "does that — do not assume a shell. Output one report:\n" +
  "RECON REPORT\nOBSERVED: <commands + key output>\nINFERRED: <conclusions>\n" +
  "COULDN'T-VERIFY: <unconfirmed>\n" +
  "Optionally, after the report, add a '## Follow-ups' section — one typed entry\n" +
  "per line, its own one-line why inline: `research: <what, why>` | `task: <what, why>` |\n" +
  "`action: <what, why>` — for anything discovered that is out of THIS recon's scope.";
const FROZEN_TASK_LINE = "TASK: W1-T990001 — An ops task whose recon must see its contract";
const FROZEN_POINTER =
  "YOUR TASK'S OWN RECORD IS AT tasks.d/W1-T990001-recon-fixture.yaml — the design, rationale and acceptance " +
  "criteria for the task above live there, one `Read` away; this recon need not guess them.";

test("W1-T14812 criterion 2: public recon prompts without a contract keep origin/main's exact bytes", () => {
  assert.equal(renderReconPrompt(""), FROZEN_INSTRUCTIONS);
  for (const index of ["", "PLAN INDEX\n- a heading"]) {
    for (const notes of ["", "OPERATOR NOTES\n- a note"]) {
      for (const task of [undefined, TASK]) {
        for (const recordPath of [undefined, RECORD_PATH]) {
          const expected = [
            FROZEN_INSTRUCTIONS,
            ...(task ? [FROZEN_TASK_LINE] : []),
            ...(task && recordPath ? [FROZEN_POINTER] : []),
            ...[index, notes].filter((part) => part.length > 0),
          ].join("\n\n");
          assert.equal(renderReconPrompt(index, notes, task, recordPath), expected);
          const publicContract = { ...opsContract(), taskCatalog: "public" as const };
          assert.equal(renderReconPrompt(index, notes, task, recordPath, publicContract), expected);
        }
      }
    }
  }
});
