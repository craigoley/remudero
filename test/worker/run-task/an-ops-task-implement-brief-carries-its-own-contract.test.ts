import assert from "node:assert/strict";
import test from "node:test";
import { anchorReinjections, outputContractLines, renderAnchorBlock } from "#src/lib/compaction.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { renderImplementPromptWithParts } from "#src/lib/prompt-render.js";
import { lintPrompt } from "#src/lib/provenance.js";
import {
  absentPublicTaskRecordContract, opsTaskRecordContract, renderTaskRecordContext, taskRecordDelivery,
} from "#src/lib/task-record-context.js";

// An ops-catalog record as the private reader hands it over: its sourcePath is the blob label
// "tasks.d/<file>", relative to the ops repo's plan/, so it names no file in the worker's tree.
const OPS_ID = "W1-T990001";
const OPS_LABEL = `tasks.d/${OPS_ID}-fixture.yaml`;
const OPS_YAML = `- id: ${OPS_ID}
  title: "A fixture ops task whose worker must see its own contract"
  repo: remudero
  type: implement
  verify: auto
  risk: low
  status: queued
  attempts: 0
  files:
    - src/lib/fixture-one.ts
    - test/worker/run-task/fixture-two.test.ts
  acceptance:
    - claim: "the first fixture claim holds"
      proof: "grep: ${OPS_ID} criterion 1 in test/worker/run-task/fixture-two.test.ts"
    - claim: "the second fixture claim holds"
      proof: "unit test: fixture-two second case"
  design: |
    1. Build the fixture module.
    - a bullet line the provenance linter would split on

    ## a heading line that would end the CONTEXT block
  falsifier: |
    Remove the fixture module and criterion 1 goes red.
    The failing proof must name the missing module.
`;

function opsLookup() {
  const [task] = parseTasksFromYaml(OPS_YAML, OPS_LABEL, undefined, {}, "preserve-external");
  return { outcome: "found" as const, task: { ...task!, catalog: "ops" as const }, catalog: "ops" as const, commit: "a".repeat(40) };
}

test("W1-T14795 criterion 1: an ops task's rendered context carries its whole contract inline, never a tasks.d/ pointer", () => {
  const lookup = opsLookup();
  const contract = opsTaskRecordContract(lookup);
  assert.ok(contract, "an ops-catalog lookup yields a contract");
  const task = lookup.task;
  const rendered = renderTaskRecordContext({ taskId: OPS_ID, recordPath: OPS_LABEL, criteria: [], contract });

  assert.ok(rendered.includes(task.title), "the title is inline");
  assert.equal(task.files?.length, 2);
  for (const file of task.files ?? []) assert.ok(rendered.includes(file), `files: entry ${file} is inline`);
  assert.equal(task.acceptance?.length, 2);
  for (const criterion of task.acceptance ?? []) {
    assert.ok(rendered.includes(criterion.claim), `claim is inline: ${criterion.claim}`);
    assert.ok(rendered.includes(`proof: ${criterion.proof}`), `exact proof text is inline: ${criterion.proof}`);
  }
  assert.ok(rendered.includes("Build the fixture module."), "the design is inline");
  assert.ok(rendered.includes("a bullet line the provenance linter would split on"), "every design line is inline");
  assert.ok(rendered.includes("Remove the fixture module and criterion 1 goes red."), "the falsifier is inline");
  assert.ok(rendered.includes(`[src: plan#${OPS_ID}]`), "the block cites plan#<id>");
  assert.ok(
    rendered.includes(`\`grep: ${OPS_ID} criterion N in <test>\``) && rendered.includes(`"${OPS_ID} criterion N: ..."`),
    "the block names the proof labels a grep proof expects",
  );
  assert.ok(!rendered.includes("RECORD IS AT"), "no record pointer");
  assert.ok(!rendered.includes(OPS_LABEL), "the dead tasks.d/ path is not named");

  // The same task with no contract: W1-T16344 says the record was not readable, and names neither the label nor a proof.
  const unreadable = renderTaskRecordContext({ taskId: OPS_ID, recordPath: OPS_LABEL });
  assert.ok(unreadable.includes(`TASK ${OPS_ID}'S OWN RECORD lives in the ops catalog and was not readable in this worktree.`));
  assert.ok(!unreadable.includes(OPS_LABEL) && !unreadable.includes("RECORD IS AT"));
  for (const criterion of task.acceptance ?? []) assert.ok(!unreadable.includes(criterion.proof));
});

test("the inline contract passes the provenance gate as one cited claim", () => {
  const contract = opsTaskRecordContract(opsLookup());
  const rendered = renderTaskRecordContext({ taskId: OPS_ID, recordPath: OPS_LABEL, criteria: [], contract });
  const prompt = `CONTEXT\n${rendered}\n- a later claim stays its own block [src: recon#${OPS_ID}]\n\n## TASK\nbody`;
  assert.deepEqual(lintPrompt(prompt), { ok: true, violations: [] });
  // The later claim is still inside CONTEXT: no design line ended the block early.
  assert.ok(lintPrompt(`CONTEXT\n${rendered}\n- an uncited later claim\n\n## TASK\n`).violations.length === 1);
});

test("only an ops-catalog lookup yields an inline contract", () => {
  const lookup = opsLookup();
  assert.equal(opsTaskRecordContract({ ...lookup, catalog: "public" as const }), undefined);
  assert.equal(opsTaskRecordContract({ outcome: "absent" as const }), undefined);
  const contract = opsTaskRecordContract(lookup);
  assert.equal(contract?.taskTitle, lookup.task.title);
  assert.equal(contract?.taskCatalog, "ops");
  assert.deepEqual(contract?.taskDeclaredFiles, lookup.task.files);
});

// Frozen copies of origin/main's taskRecordContextLine output (5dd612361e), typed out, not imported.
const PUBLIC_ID = "W1-T990002";
const PUBLIC_PATH = "plan/tasks.d/w1-t990002-fixture.yaml";
const FROZEN_POINTER =
  "- YOUR TASK'S OWN RECORD IS AT plan/tasks.d/w1-t990002-fixture.yaml — READ IT FIRST. It carries the design, " +
  "rationale and acceptance criteria that recon would otherwise have relayed, and nothing else in this prompt " +
  "contains them. [src: plan#W1-T990002]";
const FROZEN_POINTER_WITH_CRITERIA = FROZEN_POINTER +
  "\n    Acceptance criteria, verbatim from that record:" +
  "\n    (a) the public claim holds\n        proof: unit test: public case one" +
  "\n    (b) the second public claim holds\n        proof: grep: W1-T990002 criterion 2 in test/x.test.ts";
const FROZEN_ABSENCE_WITH_CRITERIA =
  "- TASK W1-T990002'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH, so no design, rationale or acceptance criteria " +
  "from it are in this prompt. Look for it inside your own worktree, in plan/tasks.yaml or in " +
  "plan/tasks.d/<id>-<slug>.yaml, and read it before you build. [src: plan#W1-T990002]" +
  "\n    Acceptance criteria, as dispatched:" +
  "\n    (a) the public claim holds\n        proof: unit test: public case one" +
  "\n    (b) the second public claim holds\n        proof: grep: W1-T990002 criterion 2 in test/x.test.ts";
const PUBLIC_CRITERIA = [
  { claim: "the public claim holds", proof: "unit test: public case one" },
  { claim: "the second public claim holds", proof: "grep: W1-T990002 criterion 2 in test/x.test.ts" },
];

test("W1-T14795 criterion 2: a public-catalog task's context is byte-identical to origin/main's, with and without criteria", () => {
  assert.equal(renderTaskRecordContext({ taskId: PUBLIC_ID, recordPath: PUBLIC_PATH }), FROZEN_POINTER);
  assert.equal(renderTaskRecordContext({ taskId: PUBLIC_ID, recordPath: PUBLIC_PATH, criteria: [] }), FROZEN_POINTER);
  assert.equal(renderTaskRecordContext({ taskId: PUBLIC_ID, recordPath: PUBLIC_PATH, criteria: PUBLIC_CRITERIA }),
    FROZEN_POINTER_WITH_CRITERIA);
  // W1-T15536: a record that cannot be located is said aloud, where origin/main rendered nothing at all.
  assert.equal(renderTaskRecordContext({ taskId: PUBLIC_ID, recordPath: undefined, criteria: PUBLIC_CRITERIA }),
    FROZEN_ABSENCE_WITH_CRITERIA);
  // A contract that is not from the ops catalog keeps the pointer too.
  const publicContract = { ...opsTaskRecordContract(opsLookup())!, taskCatalog: "public" as const };
  assert.equal(renderTaskRecordContext({ taskId: PUBLIC_ID, recordPath: PUBLIC_PATH, criteria: PUBLIC_CRITERIA, contract: publicContract }),
    FROZEN_POINTER_WITH_CRITERIA);
});

// origin/main's record sentence (77b6c1a979d), typed out, not imported.
const FROZEN_RECORD_SENTENCE =
  "- BEFORE EDITING, open your task record and, using Read and Grep at this HEAD: (a) re-verify\n" +
  "  every file:line it cites — cited lines drift, and a record that names a symbol that no longer\n" +
  "  exists is premise-rotted (REFUSED, class `premise-rotted`); (b) check whether each acceptance\n" +
  "  proof already passes on origin/main — if every one does, the exit is ALREADY_SATISFIED (below).\n" +
  "  Then act on what you found.\n";

/** The turn-zero prompt and the post-compaction anchor, each cut to its OUTPUT CONTRACT. */
function renderedContracts(delivery: "pointer" | "inline" | undefined, harnessCommits: boolean): string[] {
  const task = opsLookup().task;
  const { prompt } = renderImplementPromptWithParts(
    task, "", "RUN-1", "", "", "", "", harnessCommits, "", "", "", delivery,
  );
  return [prompt, renderAnchorBlock(task, "RUN-1", "", harnessCommits, delivery)]
    .map((text) => text.slice(text.indexOf("# OUTPUT CONTRACT")));
}

function assertNamesInlineContract(delivery: "pointer" | "inline"): void {
  for (const harnessCommits of [false, true]) {
    for (const contract of renderedContracts(delivery, harnessCommits)) {
      const bullet = contract.slice(contract.indexOf("- BEFORE EDITING"), contract.indexOf("\n- Make ONLY")).replace(/\s+/g, " ");
      assert.match(bullet, /read the task contract given inline in CONTEXT: it is your task record/);
      assert.doesNotMatch(contract, /open your task record/);
      // The scope-time checks stay.
      assert.match(bullet, /Read and Grep at this HEAD: \(a\) re-verify every file:line it cites/);
      assert.match(bullet, /each acceptance proof already passes on origin\/main .* ALREADY_SATISFIED/);
    }
  }
}

test("W1-T18822 criterion 1: an ops task's output contract names the inline contract and no record file", () => {
  assertNamesInlineContract(taskRecordDelivery(opsTaskRecordContract(opsLookup())));
});

test("W1-T18822 criterion 2: a record-absent public task's output contract names the inline contract", () => {
  assertNamesInlineContract(taskRecordDelivery(absentPublicTaskRecordContract(opsLookup().task)));
});

test("W1-T18822 criterion 3: a worktree-record task keeps the record sentence byte for byte", () => {
  assert.equal(taskRecordDelivery(undefined), "pointer", "a record in the worktree has no inline contract");
  for (const delivery of ["pointer", undefined] as const) {
    for (const contract of renderedContracts(delivery, false)) {
      assert.ok(contract.startsWith(`# OUTPUT CONTRACT\n${FROZEN_RECORD_SENTENCE}`));
    }
  }
});

test("W1-T18822 criterion 4: the other output contract lines are unchanged for every delivery", () => {
  for (const harnessCommits of [false, true]) {
    const pointer = outputContractLines(OPS_ID, harnessCommits);
    const inline = outputContractLines(OPS_ID, harnessCommits, "inline");
    const rest = (lines: string[]) => lines.slice(lines.findIndex((line) => line.startsWith("  every file:line it cites")));
    assert.ok(rest(pointer).length > 20);
    assert.deepEqual(rest(inline), rest(pointer));
    assert.equal(inline[0], pointer[0]);
  }
});

function compactedOpsAnchor() {
  const lookup = opsLookup();
  const contract = opsTaskRecordContract(lookup);
  const delivery = taskRecordDelivery(contract);
  const inlineContract = renderTaskRecordContext({ taskId: OPS_ID, recordPath: OPS_LABEL, contract });
  const [anchor] = anchorReinjections([
    { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 150000 } },
  ], renderAnchorBlock(lookup.task, "RUN-1", "", true, delivery, inlineContract));
  assert.ok(anchor, "the recorded boundary yields an anchor");
  return { anchor, inlineContract };
}

test("W1-T18823 criterion 1: an ops task's anchor carries its design verbatim", () => {
  const { anchor, inlineContract } = compactedOpsAnchor();
  const design = [
    "    Design:",
    "      | 1. Build the fixture module.",
    "      | - a bullet line the provenance linter would split on",
    "      |",
    "      | ## a heading line that would end the CONTEXT block",
  ].join("\n");
  assert.ok(anchor.includes(design), "every design line survives compaction");
  assert.ok(anchor.includes(`\n## INLINE TASK CONTRACT\n${inlineContract}\n\n# OUTPUT CONTRACT`));
});

test("W1-T18823 criterion 2: an ops task's anchor carries its falsifier verbatim", () => {
  const { anchor } = compactedOpsAnchor();
  const falsifier = "    Falsifier:\n      | Remove the fixture module and criterion 1 goes red.\n" +
    "      | The failing proof must name the missing module.";
  assert.ok(anchor.includes(falsifier), "every falsifier line survives compaction");
});
