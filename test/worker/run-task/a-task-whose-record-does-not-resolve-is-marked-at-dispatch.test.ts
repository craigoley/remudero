import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runTask } from "#src/run-task.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { renderReconPrompt } from "#src/lib/prompt-render.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TASK = { id: "T-RECORD-MARKER", title: "record marker fixture" };
const RECORD = `plan/tasks.d/${TASK.id}.yaml`;
const PLAN = `- id: ${TASK.id}
  title: ${TASK.title}
  repo: remudero
  type: implement
  verify: auto
  status: queued
  risk: low
  origin: architect
  files: [src/fixture.ts]
  acceptance:
    - claim: the fixture dispatches
      proof: "unit test: fixture dispatch"
`;
const NOTICE = `YOUR TASK'S RECORD COULD NOT BE LOCATED IN THIS TREE: no plan file holds ${TASK.id}. ` +
  "Say so under COULDN'T-VERIFY and do not guess its design or criteria.";

function workerResult(overrides: Partial<WorkerResult>): WorkerResult {
  return {
    sessionId: "record-marker-fixture", costUsd: 0, numTurns: 0, text: "", blocks: [], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
    model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, ...overrides,
  };
}

async function dispatch(t: TestContext, present: boolean) {
  const root = ownedFixtureDir(t, "dispatch-task-record").dir;
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(join(root, "repos"), { recursive: true });
  originWithClone(repoDir, {
    scope: t,
    seed: { "plan/tasks.yaml": "[]\n", "src/fixture.ts": "", ...(present ? { [RECORD]: PLAN } : {}) },
  });
  const planPath = join(root, "plan", "tasks.yaml");
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(planPath, PLAN);
  const prompts: string[] = [];
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const rows = (): Array<Record<string, unknown>> => readFileSync(ledgerPath, "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  let rowsAtRecon: Array<Record<string, unknown>> = [];
  const result = await withGhShim([{ when: "", exit: 97 }], () => withLiveWritesAllowed(() => runTask(TASK.id, {
    config: { root, claudeBin: "/bin/true", installRoot: REPO_ROOT },
    owner: "fixture", planPath, skipGitSync: true, maskLearnings: true, workerRuleHeadlinesEnabled: false,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    containmentExec: async token => ({
      transcript: `touch ../${token}.txt: Operation not permitted`,
      outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0,
    }),
    isolationExec: async () => ({
      transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
      aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0,
    }),
    spawn: async ({ cwd, prompt }) => {
      assert.equal(existsSync(join(cwd, RECORD)), present);
      prompts.push(String(prompt));
      if (prompts.length === 1) {
        rowsAtRecon = rows();
        return workerResult({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
      }
      return workerResult({ subtype: "error_max_budget_usd", isError: true });
    },
  })), { parent: root });
  assert.equal(prompts.length, 2, "both recon and implement were dispatched");
  return { result, prompts, ledger: rows(), rowsAtRecon };
}

test("a task whose record does not resolve is marked absent at dispatch", async t => {
  const { result, rowsAtRecon } = await dispatch(t, false);
  const markers = rowsAtRecon.filter(row => row.step === "dispatch.task_record");
  assert.equal(markers.length, 1, "the marker exists before recon starts");
  assert.equal(markers[0].task_id, TASK.id);
  assert.equal(markers[0].record, "absent");
  assert.equal(markers[0].run_id, result.runId);
});

test("a task whose record resolves is marked present at dispatch", async t => {
  const { result, rowsAtRecon } = await dispatch(t, true);
  const markers = rowsAtRecon.filter(row => row.step === "dispatch.task_record");
  assert.equal(markers.length, 1);
  assert.equal(markers[0].task_id, TASK.id);
  assert.equal(markers[0].record, "present");
  assert.equal(markers[0].run_id, result.runId);
});

test("the recon prompt says a task's record could not be located when none resolves", () => {
  const prompt = renderReconPrompt("(plan index)", "", TASK);
  assert.equal(prompt.split("\n").filter(line => line === NOTICE).length, 1);
  assert.equal(NOTICE.includes("/"), false);
  assert.equal(renderReconPrompt("(plan index)").includes("COULD NOT BE LOCATED"), false);
});

test("a resolvable record renders the recon prompt unchanged", () => {
  const prompt = renderReconPrompt("(plan index)", "(operator notes)", TASK, RECORD);
  // Captured from 37909dec57866b7d952c14a0e2a908c60515d27f before editing the renderer.
  assert.equal(createHash("sha256").update(prompt).digest("hex"),
    "a734fb67d7e07173c812c4edc291ebf5ceea710ef570c126ebb09a1f31d3d5fe");
});

test("a task whose record is missing still dispatches to a verdict", async t => {
  const { result, prompts, ledger } = await dispatch(t, false);
  assert.equal(result.verdict, "blocked_budget");
  assert.equal(ledger.find(row => row.step === "dispatch.task_record")?.record, "absent");
  assert.equal(prompts[0].split("\n").filter(line => line === NOTICE).length, 1);
  assert.equal(ledger.find(row => row.step === "verdict")?.verdict, result.verdict);
  assert.equal(ledger.find(row => row.step === "verdict")?.stage, "implement");
});
