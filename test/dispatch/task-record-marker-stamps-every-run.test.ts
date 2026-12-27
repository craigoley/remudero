import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { opsTaskRecordContract } from "#src/lib/task-record-context.js";
import { taskRecordMarker } from "#src/lib/task-record-marker.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { cleanIsolationExec, holdingContainmentExec, OFFLINE_GITHUB, readLedger, runTask, workerResult } from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TASK_ID = "W1-T990462";
const PLAN_PATH = "plan/tasks.yaml";
const PLAN = `- id: ${TASK_ID}
  title: stamp the record delivered to the worker
  repo: remudero
  type: implement
  verify: auto
  files: [README.md]
  origin: test
`;

async function dispatch(t: TestContext, pointerPresent: boolean, retry = false) {
  const { dir: root } = ownedFixtureDir(t, "task-record-marker");
  const planPath = join(root, PLAN_PATH);
  mkdirSync(dirname(planPath), { recursive: true });
  writeFileSync(planPath, PLAN);
  originWithClone(join(root, "repos", "remudero"), {
    scope: t,
    seed: { "README.md": "seed\n", ...(pointerPresent ? { [PLAN_PATH]: PLAN } : {}) },
  });
  const prompts: string[] = [];
  const reconAttempts = retry ? 2 : 1;
  await withLiveWritesAllowed(() => runTask(TASK_ID, {
    config: { root, claudeBin: "/bin/true", installRoot: REPO_ROOT },
    owner: "acme",
    planPath,
    skipGitSync: true,
    github: OFFLINE_GITHUB,
    containmentExec: holdingContainmentExec,
    isolationExec: cleanIsolationExec,
    spawn: async ({ cwd, prompt }) => {
      assert.equal(existsSync(join(cwd, PLAN_PATH)), pointerPresent);
      prompts.push(String(prompt));
      if (retry && prompts.length === 1) {
        return workerResult({ subtype: "error_max_turns", isError: true });
      }
      return prompts.length <= reconAttempts
        ? workerResult({ text: "RECON REPORT\nOBSERVED: the checkout has a README.md\n" })
        : workerResult({ subtype: "error_max_budget_usd", isError: true });
    },
  }));
  assert.equal(prompts.length, reconAttempts + 1);
  const rows = readLedger(root);
  const linted = rows.filter(row => row.step === "prompt.linted");
  assert.equal(linted.length, 1);
  return { rows, linted: linted[0]!, prompts, implementPrompt: prompts.at(-1)! };
}

test("taskRecordMarker stamps absent for an unresolved record and present for a resolved one", () => {
  const task = parseTasksFromYaml(PLAN, PLAN_PATH)[0]!;
  const contract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task });
  assert.ok(contract);
  assert.deepEqual(taskRecordMarker(undefined, undefined), { task_record: "absent" });
  assert.deepEqual(taskRecordMarker(PLAN_PATH, undefined), { task_record: "present" });
  assert.deepEqual(taskRecordMarker(undefined, contract), { task_record: "present" });
  assert.deepEqual(taskRecordMarker(PLAN_PATH, contract), { task_record: "present" });
});

test("the prompt.linted payload carries task_record beside its prompt_template_hash", async t => {
  const { linted, implementPrompt, rows } = await dispatch(t, true);
  assert.equal(linted.task_record, "present");
  assert.equal(linted.prompt_template_hash, createHash("sha256").update(implementPrompt).digest("hex"));
  const recon = rows.filter(row => row.step === "recon.done");
  assert.equal(recon.length, 1);
  assert.equal(recon[0]!.task_record, "present");
});

test("the recon.done payload carries task_record for a run whose record is absent", async t => {
  const { rows, prompts } = await dispatch(t, false, true);
  // A missing worker-tree record now travels inline: presence counts that delivery too.
  const recon = rows.filter(row => row.step === "recon.done");
  assert.deepEqual(recon.map(row => ({ attempt: row.attempt, task_record: row.task_record })), [
    { attempt: 1, task_record: "present" },
    { attempt: 2, task_record: "present" },
  ]);
  for (const prompt of prompts) {
    assert.match(prompt, /The task contract used for dispatch follows\./);
    assert.match(prompt, /stamp the record delivered to the worker/);
  }
});

test("the prompt.linted payload keeps provenance, prompt_template_hash and record_delivery unchanged", async t => {
  for (const pointerPresent of [true, false]) {
    const { linted, implementPrompt } = await dispatch(t, pointerPresent);
    assert.equal(linted.task_record, "present");
    assert.deepEqual({
      provenance: linted.provenance,
      prompt_template_hash: linted.prompt_template_hash,
      record_delivery: linted.record_delivery,
    }, {
      provenance: "clean",
      prompt_template_hash: createHash("sha256").update(implementPrompt).digest("hex"),
      record_delivery: pointerPresent ? "pointer" : "inline",
    });
  }
});
