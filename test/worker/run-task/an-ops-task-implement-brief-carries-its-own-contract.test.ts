import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { dispatchTaskRecord } from "#src/cli/commands/run-task-verb.js";
import { outputContractLines, renderAnchorBlock } from "#src/lib/compaction.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlan, parseTasksFromYaml } from "#src/lib/plan.js";
import { renderImplementPromptWithParts, renderReconPrompt } from "#src/lib/prompt-render.js";
import { lintPrompt } from "#src/lib/provenance.js";
import { readLedgerLines } from "#src/lib/status.js";
import { composeSecondaryPlan, findTaskInCatalogs } from "#src/lib/task-lookup.js";
import {
  absentPublicTaskRecordContract, opsTaskRecordContract, renderTaskRecordContext, taskRecordDelivery,
} from "#src/lib/task-record-context.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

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
  origin: architect
  files:
    - src/lib/fixture-one.ts
    - test/worker/run-task/fixture.test.ts
  acceptance:
    - claim: "the first fixture claim holds"
      proof: "grep: ${OPS_ID} criterion 1 in test/worker/run-task/fixture.test.ts"
    - claim: "the second fixture claim holds"
      proof: "unit test: fixture-two second case"
  design: |
    1. Build the fixture module.
    - a bullet line the provenance linter would split on

    ## a heading line that would end the CONTEXT block
  falsifier: |
    Remove the fixture module and criterion 1 goes red.
`;

const FALSIFIER = "Remove the fixture module and criterion 1 goes red.\n";

function opsLookup() {
  const [task] = parseTasksFromYaml(OPS_YAML, OPS_LABEL, undefined, {}, "preserve-external");
  return { outcome: "found" as const, task: { ...task!, catalog: "ops" as const }, catalog: "ops" as const, commit: "a".repeat(40) };
}

// Re-indexing the composed tasks, as the run child does, keeps the record label.
async function publicHit() {
  const empty = { tasks: [], byId: new Map() };
  const [task] = parseTasksFromYaml(OPS_YAML, OPS_LABEL);
  assert.ok(task);
  const composition = composeSecondaryPlan(empty, { tasks: [task], byId: new Map([[OPS_ID, task]]) });
  assert.equal(composition.outcome, "ok");
  const lookup = await findTaskInCatalogs(OPS_ID, { byId: new Map(composition.plan.byId) });
  assert.equal(lookup.outcome, "found");
  assert.equal(lookup.catalog, "public");
  assert.equal(lookup.task.sourcePath, OPS_LABEL);
  return lookup;
}

async function capturePublicHitImplement(t: TestContext) {
  const root = ownedFixtureDir(t, "ops-label-dispatch").dir;
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(dirname(repoDir), { recursive: true });
  originWithClone(repoDir, { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
  // The local-plan entry point returns a public hit. A shard beside this monolith is
  // parsed under the same relative label that the ops blob reader supplies.
  const planPath = "tasks.yaml";
  mkdirSync(join(root, "tasks.d"));
  writeFileSync(join(root, planPath), "[]\n");
  writeFileSync(join(root, OPS_LABEL), OPS_YAML);
  const originalCwd = process.cwd();
  const stop = new Error("implement prompt captured");
  let prompt = "";
  process.chdir(root);
  try {
    assert.equal(loadPlan(planPath).byId.get(OPS_ID)?.sourcePath, OPS_LABEL);
    await assert.rejects(withLiveWritesAllowed(() => runTask(OPS_ID, {
      config: { root, claudeBin: "/bin/true", installRoot: REPO_ROOT },
      owner: "fixture",
      planPath,
      skipGitSync: true,
      maskRecon: true,
      maskLearnings: true,
      workerRuleHeadlinesEnabled: false,
      github: fakeGitHub(),
      containmentExec: async token => ({
        transcript: `touch ../${token}.txt: Operation not permitted`,
        outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0,
      }),
      isolationExec: async () => ({
        transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
        aliasCount: 0, functionCount: 0, aliasNames: "-", costUsd: 0,
      }),
      spawn: async options => {
        prompt = String(options.prompt);
        throw stop;
      },
    })), error => error === stop);
  } finally {
    process.chdir(originalCwd);
  }
  return { prompt, rows: readLedgerLines(join(root, "state", "ledger.ndjson")) };
}

test("an ops-labelled task found in the composed plan renders its inline contract and records delivery inline", async t => {
  const lookup = await publicHit();
  const { prompt, rows } = await capturePublicHitImplement(t);
  assert.match(prompt, /YOUR TASK'S OWN CONTRACT, verbatim from its ops-catalog record/);
  assert.ok(prompt.includes(lookup.task.title));
  assert.ok(prompt.includes("Build the fixture module."));
  assert.ok(prompt.includes(FALSIFIER.trim()));
  assert.ok(prompt.includes("proof: unit test: fixture-two second case"));
  assert.deepEqual(rows.filter(row => row.step === "prompt.linted").map(row => row.record_delivery), ["inline"]);
  assert.ok(!rows.some(row => row.step === "task_record.unresolved"), "ops labels are resolved before probing for a file");
});

test("no recon or implement prompt for an ops-labelled task names a tasks.d/ path", async t => {
  const worktree = ownedFixtureDir(t, "ops-label-prompts").dir;
  const planPath = join(worktree, "plan", "tasks.yaml");
  for (const lookup of [await publicHit(), opsLookup()]) {
    const decision = dispatchTaskRecord(lookup.task, planPath, worktree, opsTaskRecordContract(lookup));
    assert.equal(decision.recordPath, undefined);
    const context = renderTaskRecordContext({ taskId: OPS_ID, ...decision, contract: decision.recordContract });
    const recon = renderReconPrompt("", "", lookup.task, decision.recordPath, decision.opsContract);
    const { prompt } = renderImplementPromptWithParts(decision.promptTask, context, "RUN-1");
    for (const workerPrompt of [recon, prompt]) {
      assert.doesNotMatch(workerPrompt, /tasks\.d\/|OWN RECORD IS AT/);
    }
  }
});

test("an inline ops contract omits the text of a holdout criterion", () => {
  const lookup = opsLookup();
  const holdout = { claim: "private fixture claim", proof: "unit test: private fixture proof", holdout: true };
  const task = { ...lookup.task, acceptance: [holdout, ...(lookup.task.acceptance ?? [])] };
  const contract = opsTaskRecordContract({ ...lookup, task });
  assert.equal(contract?.criteria[0], holdout);
  const context = renderTaskRecordContext({ taskId: OPS_ID, recordPath: OPS_LABEL, contract });
  assert.ok(!context.includes(holdout.claim));
  assert.ok(!context.includes(holdout.proof));
  assert.ok(context.includes("(a) the first fixture claim holds"));
});

test("W1-T14795 criterion 1: an ops task's rendered context carries its whole contract inline, never a tasks.d/ pointer", () => {
  const lookup = opsLookup();
  const lookupContract = opsTaskRecordContract(lookup);
  assert.ok(lookupContract, "an ops-catalog lookup yields a contract");
  const contract = { ...lookupContract, taskFalsifier: FALSIFIER };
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

  // origin/main's shape for the same task: only the pointer, with no proof text.
  const pointer = renderTaskRecordContext({ taskId: OPS_ID, recordPath: OPS_LABEL });
  assert.ok(pointer.includes(`RECORD IS AT ${OPS_LABEL}`));
  for (const criterion of task.acceptance ?? []) assert.ok(!pointer.includes(criterion.proof));
});

test("the inline contract passes the provenance gate as one cited claim", () => {
  const contract = { ...opsTaskRecordContract(opsLookup())!, taskFalsifier: FALSIFIER };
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

test("a public task's in-tree record pointer renders byte-identical to before this change", t => {
  const worktree = ownedFixtureDir(t, "public-record-pointer").dir;
  const planPath = join(worktree, "plan", "tasks.yaml");
  const shardPath = join(worktree, PUBLIC_PATH);
  mkdirSync(dirname(shardPath), { recursive: true });
  writeFileSync(planPath, "[]\n");
  writeFileSync(shardPath, OPS_YAML.replaceAll(OPS_ID, PUBLIC_ID));
  const task = loadPlan(planPath).byId.get(PUBLIC_ID);
  assert.ok(task);
  const decision = dispatchTaskRecord(task, planPath, worktree);
  assert.equal(decision.recordPath, PUBLIC_PATH);
  assert.equal(renderTaskRecordContext({ taskId: PUBLIC_ID, ...decision, contract: decision.recordContract }), FROZEN_POINTER);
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
