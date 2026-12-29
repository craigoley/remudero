import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import * as verb from "#src/cli/commands/run-task-verb.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { createOpsCatalogShadowSource } from "#src/lib/ops-catalog-source.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { renderImplementPrompt } from "#src/lib/prompt-render.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";
import { findTaskInCatalogs } from "#src/lib/task-lookup.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { cleanIsolationExec, holdingContainmentExec, runTaskBody, type RunTaskContext, workerResult } from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

const ID = "W1-T990210";
const RECORD = `- id: ${ID}
  title: record absence fixture
  repo: remudero
  type: implement
  verify: auto
  risk: medium
  origin: architect
  files: [src/fixture.ts]
`;
const SHARD = `plan/tasks.d/${ID}.yaml`;
const REPOSITORY = "fixture/ops-record-absence";

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "w1t17210").dir;
  const planPath = join(root, "planner", "plan", "tasks.yaml");
  mkdirSync(dirname(planPath), { recursive: true });
  writeFileSync(planPath, "[]\n");
  const options = { config: { root, claudeBin: "/bin/true", installRoot: REPO_ROOT }, owner: "fixture", planPath,
    skipGitSync: true, github: fakeGitHub() };
  const ledgerPath = join(root, "state", "ledger.ndjson");
  return { root, planPath, options, ledgerPath };
}

function absenceRows(ledgerPath: string): Record<string, unknown>[] {
  return readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(row => row.step === "task_record.absent");
}

test("W1-T17210 criterion 1: an unresolved record writes one task_record.absent row naming the task and an absent resolver", async t => {
  const fx = fixture(t);
  assert.deepEqual(await findTaskInCatalogs(ID, { byId: new Map(), stateDir: join(fx.root, "state") }), { outcome: "absent" });
  await assert.rejects(() => withLiveWritesAllowed(() => runTask(ID, fx.options)), /no task with id/);
  assert.deepEqual(absenceRows(fx.ledgerPath).map(({ task_id, resolver, reason }) => ({ task_id, resolver, reason })),
    [{ task_id: ID, resolver: "absent", reason: undefined }]);
});

test("W1-T17210 criterion 2: an unreadable ops catalog is recorded as unreadable, never as an absent record", async t => {
  const fx = fixture(t);
  mkdirSync(join(fx.root, "state"), { recursive: true });
  writeFileSync(join(fx.root, "state", "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: [] }));
  await withGhShim([{ when: "", stderr: "HTTP 403: fixture catalog read denied", exit: 1 }], async shim => {
    await assert.rejects(() => withLiveWritesAllowed(() => runTask(ID, fx.options)), /task catalog unreadable \(ops-unreadable\)/);
    assert.ok(shim.calls().some(call => call.includes(`api repos/${REPOSITORY}`)), "the default ops transport was attempted");
    assert.equal(shim.calls().filter(call => call === `api repos/${REPOSITORY}`).length, 1, "logging does not re-read the catalog");
  }, { parent: fx.root });
  assert.deepEqual(absenceRows(fx.ledgerPath).map(({ task_id, resolver, reason }) => ({ task_id, resolver, reason })),
    [{ task_id: ID, resolver: "unreadable", reason: "ops-unreadable" }]);
});

async function opsPlan(stateDir: string): Promise<Plan> {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: [] }));
  const commit = "a".repeat(40), rootTree = "b".repeat(40), planTree = "c".repeat(40);
  const blob = createHash("sha1").update(`blob ${Buffer.byteLength(RECORD)}\0${RECORD}`).digest("hex");
  const base = `repos/${REPOSITORY}`;
  const routes = new Map<string, unknown>([
    [base, { id: 42, full_name: REPOSITORY, default_branch: "main" }],
    [`${base}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${base}/git/commits/${commit}`, { sha: commit, tree: { sha: rootTree } }],
    [`${base}/git/trees/${rootTree}`, { sha: rootTree, truncated: false, tree: [{ path: "plan", sha: planTree, type: "tree", mode: "040000" }] }],
    [`${base}/git/trees/${planTree}`, { sha: planTree, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }],
    [`${base}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(RECORD), content: Buffer.from(RECORD).toString("base64") }],
  ]);
  const snapshot = await createOpsCatalogShadowSource({ repository: REPOSITORY }, async path => {
    assert.ok(routes.has(path), `unexpected catalog read ${path}`);
    return routes.get(path);
  }, { stateDir }).refresh();
  assert.equal(snapshot.outcome, "ok");
  assert.ok(snapshot.plan);
  return snapshot.plan;
}

test("W1-T17210 criterion 3: a resolvable or ops-inline record renders as before and writes no task_record.absent row", async t => {
  const missing = fixture(t);
  await assert.rejects(() => withLiveWritesAllowed(() => runTask(ID, missing.options)), /no task with id/);
  assert.equal(absenceRows(missing.ledgerPath)[0]?.resolver, "absent", "positive control: missing records are logged");
  for (const catalog of ["public", "ops"] as const) {
    const fx = fixture(t);
    const repoDir = join(fx.root, "repos", "remudero");
    mkdirSync(dirname(repoDir), { recursive: true });
    originWithClone(repoDir, { scope: t, seed: { "plan/tasks.yaml": "[]\n", [SHARD]: RECORD, "src/fixture.ts": "" } });
    const planPath = join(repoDir, "plan", "tasks.yaml");
    const plan = catalog === "ops" ? await opsPlan(join(fx.root, "state")) : loadPlan(planPath);
    const lookup = await findTaskInCatalogs(ID, { byId: plan.byId, stateDir: join(fx.root, "state"), allowOpsSourceLabelLookup: true });
    assert.equal(lookup.outcome, "found");
    assert.equal(lookup.catalog, catalog);
    const stop = new Error("fixture reached the task worker");
    let rendered = "";
    await assert.rejects(() => withLiveWritesAllowed(() => runTask(ID, {
      ...fx.options, planPath, skipGitSync: false, planSnapshot: () => ({ plan, staleDispatch: false }),
      binaryPinDeps: { readCliManifest: () => JSON.stringify({ dependencies: { "@anthropic-ai/claude-code": "1.2.3" } }), runClaudeVersion: () => "1.2.3 (Claude Code)\n" },
      containmentExec: async token => ({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, aliasNames: "-", functionNames: "-", costUsd: 0 }),
      spawn: async ({ cwd, prompt }) => {
        if (String(prompt).startsWith("You are a RECON")) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
        const decision = verb.dispatchTaskRecord(lookup.task!, planPath, cwd, opsTaskRecordContract(lookup));
        rendered = renderTaskRecordContext({ taskId: ID, recordPath: decision.recordPath, contract: decision.opsContract });
        assert.ok(String(prompt).includes(rendered));
        assert.ok(renderImplementPrompt(decision.promptTask, rendered, "fixture").includes(rendered));
        throw stop;
      },
    })), error => error === stop);
    assert.ok(rendered.includes(catalog === "ops" ? "verbatim from its ops-catalog record" : `OWN RECORD IS AT ${SHARD}`));
    assert.deepEqual(absenceRows(fx.ledgerPath), []);
  }
});

test("W1-T17210 criterion 4: a failing ledger append on the absent path is attempted and does not fail the dispatch", async t => {
  const fx = fixture(t);
  writeFileSync(fx.planPath, RECORD + `  acceptance:
    - claim: the worker receives the fixture contract
      proof: "unit test: the worker receives the fixture contract"
`);
  const repoDir = join(fx.root, "repos", "remudero");
  mkdirSync(dirname(repoDir), { recursive: true });
  originWithClone(repoDir, { scope: t, seed: { "plan/tasks.yaml": "[]\n", "src/fixture.ts": "" } });
  const plan = loadPlan(fx.planPath);
  let attempts = 0;
  const diagnostics: string[] = [];
  let implementPrompt = "";
  const ctx: RunTaskContext = {
    config: fx.options.config, github: fx.options.github, owner: "fixture", plan, planPath: fx.planPath,
    task: plan.byId.get(ID)!, taskId: ID, runId: `${ID}-fixture`, repoRoot: REPO_ROOT,
    ledgerPath: fx.ledgerPath, isMerged: () => false, openTaskIds: new Set([ID]), spawnInjected: true,
    taskRecordLookup: await findTaskInCatalogs(ID, { byId: plan.byId, stateDir: join(fx.root, "state") }),
    opts: { containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec },
    fetchPrBodyFn: async () => { throw Error("fixture never opens a PR"); },
    runReviewFn: async () => { throw Error("fixture never reaches review"); },
    recordDecisionFn: () => ({ landed: false, files: [] }),
    workerStateSensor: { observer: () => {}, startPolling: () => () => {}, setRunawayBound: () => {} },
    log: (step, fields) => {
      if (step === "task_record.absent") attempts++;
      appendLedger(step === "task_record.absent" ? fx.root : fx.ledgerPath,
        { task_id: ID, run_id: `${ID}-fixture`, step, ...fields });
    },
    say: message => diagnostics.push(message),
    spawn: async ({ prompt }) => {
      if (String(prompt).startsWith("You are a RECON")) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
      implementPrompt = String(prompt);
      return workerResult({ subtype: "error_max_budget_usd", isError: true });
    },
  };
  const result = await withLiveWritesAllowed(() => runTaskBody(ctx));
  assert.equal(result.verdict, "blocked_budget");
  assert.ok(implementPrompt.includes(`TASK ${ID}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH`));
  assert.equal(attempts, 1);
  const failures = diagnostics.filter(message => message.startsWith("task record absence: ledger append failed"));
  assert.equal(failures.length, 1);
  assert.match(failures[0]!, /EISDIR/);
  assert.equal(renderTaskRecordContext({ taskId: ID, recordPath: undefined }),
    `- TASK ${ID}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH. The record is not in the worker's tree. ` +
    `Public task records live in plan/tasks.yaml or plan/tasks.d/<id>-<slug>.yaml on origin/main. [src: plan#${ID}]`);
});

test("W1-T17210 criterion 5: the live ledger-step ratchet finds task_record.absent read or recorded with a reason", async t => {
  const fx = fixture(t);
  await assert.rejects(() => withLiveWritesAllowed(() => runTask(ID, fx.options)), /no task with id/);
  assert.equal(absenceRows(fx.ledgerPath)[0]?.resolver, "absent", "positive control: the live writer emits the new resolver");
  const baselinePath = "scripts/write-only-ledger-step-baseline.json";
  const baseline = JSON.parse(readFileSync(join(REPO_ROOT, baselinePath), "utf8"));
  assert.ok(baseline.recordOnly["task_record.absent"]?.trim());
  const output = execFileSync(process.execPath, [join(REPO_ROOT, "scripts/write-only-ledger-step-ratchet.mjs")],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 180_000 });
  assert.match(output, /^write-only-ledger-step: [1-9][0-9]* step\(s\) emitted/m);
  assert.match(output, /^OK —/m);
});
