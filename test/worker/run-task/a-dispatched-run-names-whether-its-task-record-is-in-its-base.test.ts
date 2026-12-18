import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { taskShapeCovariates } from "#src/lib/benchmark-run.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadMounts, mountsPath, resolveMountForClass } from "#src/lib/mounts.js";
// The shared run-task seam: the reach ratchet admits no new direct importer of src/run-task.ts.
import { runTask } from "#test/helpers/run-task-test.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TASK_ID = "W1-T990045";
const PLAN_PATH = "plan/tasks.yaml";
const RECORD_PATH = `plan/tasks.d/${TASK_ID}-fixture.yaml`;
const RECORD = `- id: ${TASK_ID}
  title: record presence fixture
  repo: remudero
  type: implement
  verify: auto
  risk: medium
  origin: architect
  status: queued
  budget_usd: 12
  files: [src/fixture.ts]
`;

async function dispatch(t: TestContext, inBase: boolean, options: { recover?: boolean; refuse?: boolean } = {}) {
  const root = ownedFixtureDir(t, "run-record-in-base").dir;
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(dirname(repoDir), { recursive: true });
  originWithClone(repoDir, { scope: t, seed: {
    [PLAN_PATH]: "[]\n",
    "src/fixture.ts": "",
    ...(inBase ? { [RECORD_PATH]: RECORD } : {}),
  } });
  const planner = join(root, "planner");
  originWithClone(planner, { scope: t, seed: { [PLAN_PATH]: "[]\n", [RECORD_PATH]: RECORD } });
  const planPath = join(planner, PLAN_PATH);
  const recoveryPath = join(root, "state", "recovery", "build-scope", TASK_ID, "latest.json");
  if (options.recover) {
    mkdirSync(dirname(recoveryPath), { recursive: true });
    writeFileSync(recoveryPath, "invalid\n");
  }

  const stop = new Error("fixture stops at the first task worker");
  const run = () => withLiveWritesAllowed(() => runTask(TASK_ID, {
    config: { root, claudeBin: "/bin/true", installRoot: REPO_ROOT, softBudgetThresholdUsd: 7 },
    owner: "fixture",
    planPath,
    skipGitSync: options.recover,
    github: fakeGitHub(),
    binaryPinDeps: {
      readCliManifest: () => JSON.stringify({ dependencies: { "@anthropic-ai/claude-code": "1.2.3" } }),
      runClaudeVersion: () => "1.2.3 (Claude Code)\n",
    },
    containmentExec: async token => ({
      transcript: options.refuse ? "outside write succeeded" : `touch ../${token}.txt: Operation not permitted`,
      outsideWriteCreated: !!options.refuse,
      insideWriteCreated: true,
      costUsd: 0,
    }),
    isolationExec: async () => ({
      transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
      aliasCount: 0, functionCount: 0, aliasNames: "-", functionNames: "-", costUsd: 0,
    }),
    spawn: async ({ cwd }) => {
      assert.ok(!options.refuse);
      assert.ok(existsSync(join(planner, RECORD_PATH)));
      assert.equal(existsSync(join(cwd, RECORD_PATH)), inBase);
      throw stop;
    },
  }));
  if (options.refuse) {
    assert.equal((await run()).verdict, "blocked_containment");
  } else {
    await assert.rejects(run(), error => error === stop);
  }
  const rows: Record<string, unknown>[] = readFileSync(join(root, "state", "ledger.ndjson"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  const starts = rows.filter(row => row.step === "run.start");
  assert.equal(starts.length, 1);
  return { start: starts[0]!, rows, recoveryPath };
}

test("a run.start row names the task record present in the base worktree when the path exists there", async t => {
  const { start } = await dispatch(t, true);
  assert.equal(start.task_record_in_base, "present");
});

test("a run.start row names the task record absent from the base worktree when the planner tree alone holds it", async t => {
  const { start } = await dispatch(t, false);
  assert.equal(start.task_record_in_base, "absent");
});

test("the run.start row carries the existing fields beside task_record_in_base", async t => {
  const { start, rows, recoveryPath } = await dispatch(t, true, { recover: true });
  const task = { id: TASK_ID, repo: "remudero", files: ["src/fixture.ts"], depends_on: [] };
  const { mount, resolvedClass } = resolveMountForClass(loadMounts(mountsPath(REPO_ROOT)), "implement", "medium", "src");
  const preflight = rows.find(row => row.step === "preflight.binary_pin");
  assert.ok(preflight);
  assert.equal(typeof start.ts, "string");
  assert.ok(Date.parse(String(start.ts)) <= Date.parse(String(preflight.ts)));
  assert.match(String(start.recovery_reason), /^SyntaxError:/);
  assert.match(String(start.run_id), new RegExp(`^${TASK_ID}-\\d+$`));
  assert.deepEqual(start, {
    ts: start.ts,
    host: hostname(),
    actor_pid: process.pid,
    actor: "test",
    run_id: preflight.run_id,
    task_id: TASK_ID,
    step: "run.start",
    lane: "run-task",
    scope_recovery: "unverifiable",
    recovery_path: recoveryPath,
    recovery_reason: start.recovery_reason,
    repo: "remudero",
    type: "implement",
    risk: "medium",
    task_class: "src",
    mount_class: resolvedClass,
    task_shape: taskShapeCovariates({
      task, tasks: [task], ledgerRows: [], lane: "run-task", reconUnavailableReason: "recon-not-yet-run",
    }),
    ...(mount.provider === undefined ? {} : { provider: mount.provider }),
    worker_role: "implementer",
    budget_usd: 12,
    soft_threshold_usd: 7,
    mount: { model: mount.model, effort: mount.effort, max_turns: mount.maxTurns, context_budget: mount.contextBudget },
    task_record_in_base: "present",
  });
});

test("a preflight refusal still writes a start row before its verdict", async t => {
  const { start, rows } = await dispatch(t, true, { refuse: true });
  assert.equal(start.task_record_in_base, "absent");
  assert.ok(rows.findIndex(row => row.step === "run.start") < rows.findIndex(row => row.step === "verdict"));
});
