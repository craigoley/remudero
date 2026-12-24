import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { preDispatchContractRevision, terminalPreDispatchRefusalRevisions } from "#src/lib/dispatch-repair.js";
import { taskContractRevision } from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readOpsCatalogSnapshotAsync } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs, type Plan, type Task } from "#src/lib/plan.js";
import { categorizedRefusalRejoin, holdTaskForRefusal, extractRefusal, noPrVerdictRowsFromLedger, REFUSAL_AMENDMENT_STEP, supersededContract } from "#src/lib/refusal-amendment.js";
import { projectPlan, type GitHub } from "#src/lib/status.js";
import { buildSweepEffects, runSweep, type BuildSweepEffectsDeps } from "#src/lib/sweep.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildFixturePlanPrBody } from "#test/helpers/plan-pr-body-fixture.js";
import { setProcessEnv } from "#test/helpers/process-env.js";

const ID = "W1-T910337", SHARD = `plan/tasks.d/${ID}-fixture.yaml`, OPS = "fixture-private/ops";
const HEAD = "0dad88f06".padEnd(40, "0"), FIX_RUN = "DAEMON-1", FIX_SOURCE = `${FIX_RUN}@${HEAD}`, BUILD_RUN = "BUILD-1";
const EXCERPT = "REFUSED:\n1. [needs-operator-input] the criterion and its test ask for opposite things";
const NOW = Date.now();

const yaml = (claim: string, design = "first wording") =>
  `- id: ${ID}\n  title: fixture\n  repo: remudero\n  depends_on: []\n  type: implement\n  risk: high\n  verify: auto\n` +
  `  status: queued\n  attempts: 0\n  files:\n    - src/scout.ts\n  design: ${design}\n  acceptance:\n    - claim: ${claim}\n      proof: "unit test: scout"\n`;
const planOf = (text: string): Plan => mergePlanBlobs([{ label: SHARD, text }]);
const taskOf = (text: string): Task => planOf(text).byId.get(ID)!;
const REFUSED = yaml("fix recurrence without hiding rows"), CORRECTED = yaml("tell recovery apart from failure");

const fixRow = (contract_revision?: unknown): Record<string, unknown> => ({ ts: new Date(NOW).toISOString(), run_id: FIX_RUN, task_id: ID,
  step: "fix.needs_design", reason: "criterion 1", head_sha: HEAD, report_excerpt: EXCERPT, ...(contract_revision === undefined ? {} : { contract_revision }) });
const buildRows = (task: Task, revision: string = preDispatchContractRevision(task)): Record<string, unknown>[] => [
  { ts: new Date(NOW).toISOString(), run_id: BUILD_RUN, task_id: ID, step: "run.start" },
  { ts: new Date(NOW).toISOString(), run_id: BUILD_RUN, task_id: ID, step: "verdict", verdict: "no_pr", report_excerpt: EXCERPT,
    pre_dispatch_contract_revision: revision },
  { ts: new Date(NOW).toISOString(), run_id: BUILD_RUN, task_id: ID, step: "dispatch.blocked_independent", verdict: "no_pr" },
];
const github: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };

/** The production effect and the real sweep pass over real git; only GitHub is faked. `live` is what main holds now. */
function world(t: TestContext, live: string, seed: Record<string, unknown>[], overrides: Partial<BuildSweepEffectsDeps> = {}) {
  const root = ownedFixtureDir(t, "superseded-refusal").dir, state = join(root, "state"), dir = join(root, "remudero");
  const { clone } = originWithClone(dir, { scope: t });
  mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(dir, SHARD), live);
  clone.git("add", "-A"); clone.git("commit", "--quiet", "-m", "seed the plan"); clone.git("push", "--quiet", "origin", "main");
  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(ledgerPath, seed.map(row => `${JSON.stringify(row)}\n`).join(""));
  const now: { plan: Plan | undefined } = { plan: planOf(live) };
  const logged: Record<string, unknown>[] = [];
  const deps: BuildSweepEffectsDeps = {
    owner: "fixture", repo: "remudero", repoRoot: dir, config: { root, claudeBin: "/bin/true" } as Config, ledgerPath,
    runId: "fixture-sweep", plan: planOf(live), reloadPlanForFixImpl: () => now.plan, nowMsImpl: () => NOW,
    log: (step, extra) => logged.push({ step, ...extra }),
    ghJsonImpl: args => args[1] === "create" ? "https://github.com/fixture/remudero/pull/1" : [],
    buildPlanPrBodyImpl: buildFixturePlanPrBody, planPrPreflightImpl: () => ({ ok: true, failures: [], unreadable: [] }),
    ...overrides,
  };
  const effects = buildSweepEffects(deps);
  const rows = () => readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  return {
    state, now, logged, rows, effects, ledgerPath,
    pass: () => withLiveWritesAllowed(() => runSweep([], { arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath,
      runId: "fixture-sweep", draftRefusalAmendments: effects.draftRefusalAmendments, log: deps.log, now: () => NOW })),
    amendments: () => rows().filter(row => row.step === REFUSAL_AMENDMENT_STEP),
    staged: () => existsSync(join(state, "task-files-landing-pending", SHARD)),
    held: () => terminalPreDispatchRefusalRevisions(state).get(ID),
    project: (text: string) => projectPlan(planOf(text), { ledgerPath, github, skipUncreditedBuildWarning: true, now: () => NOW }).get(ID)!,
  };
}

test("W1-T10337: a refusal from a superseded contract is skipped and holds nothing", async t => {
  const refused = taskContractRevision(taskOf(REFUSED)), live = taskContractRevision(taskOf(CORRECTED));
  const w = world(t, CORRECTED, [fixRow(refused)]);
  await w.pass();
  assert.equal(w.held(), undefined, "the corrected task is not held");
  assert.equal(w.staged(), false, "no amendment is drafted");
  const [row] = w.amendments();
  assert.deepEqual([row?.outcome, row?.source_run_id, row?.refused_contract_revision, row?.live_contract_revision, row?.pr_url],
    ["superseded_contract", FIX_SOURCE, refused, live, undefined]);
  await w.pass();
  assert.equal(w.amendments().length, 1, "the source is settled, so a second pass does not judge it again");
});

test("W1-T10337: a refusal on the live contract is still drafted", async t => {
  const task = taskOf(REFUSED);
  for (const [name, seed] of [["fix round", [fixRow(taskContractRevision(task))]], ["build", buildRows(task)],
    ["a fix round older than the recorded revision", [fixRow()]]] as const) {
    const w = world(t, REFUSED, [...seed]);
    await w.pass();
    assert.equal(w.amendments()[0]?.outcome, "drafted", name);
    assert.ok(w.staged(), name);
    assert.equal(w.held(), preDispatchContractRevision(task), `${name}: the hold carries the pre-dispatch revision, never the fix round's`);
  }
});

test("W1-T10337: reworded design prose leaves a fix round's contract live and changes a build's", async t => {
  const reworded = yaml("fix recurrence without hiding rows", "second wording");
  const fix = world(t, reworded, [fixRow(taskContractRevision(taskOf(REFUSED)))]);
  await fix.pass();
  assert.equal(fix.amendments()[0]?.outcome, "drafted");
  const build = world(t, reworded, buildRows(taskOf(REFUSED)));
  await build.pass();
  assert.equal(build.amendments()[0]?.outcome, "superseded_contract");
});

test("W1-T10337: a superseded build refusal rejoins dispatch with no hold to release", async t => {
  const refused = preDispatchContractRevision(taskOf(REFUSED));
  const w = world(t, CORRECTED, buildRows(taskOf(REFUSED)));
  assert.equal(w.project(CORRECTED).independentFailureBlocked, true, "the refusal's own block stands until a pass has judged it");
  await w.pass();
  assert.equal(w.amendments()[0]?.outcome, "superseded_contract");
  assert.equal(existsSync(join(w.state, "dispatch-repair", `${ID}.json`)), false);
  const projected = w.project(CORRECTED);
  assert.equal(projected.independentFailureBlocked, undefined);
  assert.deepEqual(projected.categorizedRefusalRejoin, { sourceRunId: BUILD_RUN, refusedContractRevision: refused,
    contractRevision: preDispatchContractRevision(taskOf(CORRECTED)), receiptRecorded: false });
  assert.equal(w.project(REFUSED).independentFailureBlocked, true, "the refused contract, were it restored, stays blocked");
  assert.equal(categorizedRefusalRejoin(w.state, taskOf(CORRECTED), w.rows().filter(row => row.step !== REFUSAL_AMENDMENT_STEP)), undefined);
});

test("W1-T10337: a hold written before the correction still releases through its own revision", async t => {
  const old = taskOf(REFUSED), w = world(t, CORRECTED, buildRows(old));
  holdTaskForRefusal(w.state, old, extractRefusal(EXCERPT), BUILD_RUN, preDispatchContractRevision(old));
  await w.pass();
  assert.equal(w.held(), preDispatchContractRevision(old), "the pass leaves the earlier hold as it was");
  assert.equal(w.project(CORRECTED).categorizedRefusalRejoin?.refusedContractRevision, preDispatchContractRevision(old));
  assert.equal(w.project(REFUSED).independentFailureBlocked, true);
});

test("W1-T10337: a revision that cannot be read is never superseded", async t => {
  // A recorded value of another shape is no recorded revision, so the refusal is drafted as an older row is.
  for (const seed of [[fixRow("unread")], [fixRow(7)], buildRows(taskOf(REFUSED), "revision-1")]) {
    const w = world(t, CORRECTED, seed);
    await w.pass();
    assert.equal(w.amendments()[0]?.outcome, "drafted", JSON.stringify(seed));
  }
  // The stall remedy's candidate names the other kind of revision in this field, so it is never compared as a build's.
  const candidate = { taskId: ID, runId: "stall-1", reportExcerpt: EXCERPT };
  assert.equal(supersededContract({ ...candidate, contractRevision: taskContractRevision(taskOf(REFUSED)) }, taskOf(CORRECTED)), undefined);
  // The live plan could not be read again: its last copy may be older than the refusal, so a later pass asks again.
  const w = world(t, REFUSED, [fixRow(taskContractRevision(taskOf(CORRECTED)))]);
  w.now.plan = undefined;
  await w.pass();
  assert.deepEqual(w.amendments(), []);
  assert.equal(w.held(), undefined);
  const error = w.logged.find(row => row.step === "sweep.refusal_amendment.error");
  assert.deepEqual([error?.outcome, error?.code], ["lookup_unreadable", "live-contract-unread"]);
  w.now.plan = planOf(CORRECTED);
  await w.pass();
  assert.equal(w.amendments()[0]?.outcome, "drafted");
});

test("W1-T10337: an ops record from the last good snapshot never proves a refusal superseded", async t => {
  const sha = (text: string) => createHash("sha1").update(text).digest("hex"), base = `repos/${OPS}`;
  const commit = sha("commit"), tree = sha("tree"), planTree = sha("plan"), blob = sha(`blob ${Buffer.byteLength(CORRECTED)}\0${CORRECTED}`);
  const routes: Record<string, unknown> = {
    [base]: { id: 28, full_name: OPS, default_branch: "main" },
    [`${base}/git/ref/heads/main`]: { object: { type: "commit", sha: commit } },
    [`${base}/git/commits/${commit}`]: { sha: commit, tree: { sha: tree } },
    [`${base}/git/trees/${tree}`]: { sha: tree, truncated: false, tree: [{ path: "plan", sha: planTree, type: "tree", mode: "040000" }] },
    [`${base}/git/trees/${planTree}`]: { sha: planTree, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] },
    [`${base}/git/blobs/${blob}`]: { sha: blob, encoding: "base64", size: Buffer.byteLength(CORRECTED), content: Buffer.from(CORRECTED).toString("base64") },
  };
  const seed = [fixRow(taskContractRevision(taskOf(REFUSED)))];
  const outcome = async (w: ReturnType<typeof world>) => {
    writeFileSync(join(w.state, "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: [] }));
    const [candidate] = noPrVerdictRowsFromLedger(w.rows(), NOW);
    const [result] = await withLiveWritesAllowed(() => w.effects.draftRefusalAmendments!([{ ...candidate!, refusals: extractRefusal(EXCERPT) }]));
    return [result?.outcome, result?.code];
  };
  assert.deepEqual(await outcome(world(t, "[]\n", seed, { readJsonImpl: async args => routes[args[1]!] })), ["superseded_contract", undefined]);
  // The default reader keeps its last accepted snapshot in the instance's state directory, and `gh` now refuses every read.
  const w = world(t, "[]\n", seed), home = ownedFixtureDir(t, "superseded-home").dir;
  const gh = ghShim([{ when: "api", stderr: "gh: HTTP 502", exit: 1 }], { parent: home });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root: dirname(w.state) }));
  setProcessEnv(t, { HOME: home, PATH: `${gh.dir}:${process.env.PATH}` });
  assert.equal((await readOpsCatalogSnapshotAsync({ repository: OPS }, async path => routes[path], { stateDir: w.state })).outcome, "ok");
  assert.deepEqual(await outcome(w), ["lookup_unreadable", "live-contract-unread"]);
  assert.ok(gh.calls().length > 0, "the fresh read was tried and refused");
});

test("W1-T10337: each nominated row keeps the kind of revision its writer recorded", () => {
  const task = taskOf(REFUSED), fix = taskContractRevision(task), build = preDispatchContractRevision(task);
  const [round] = noPrVerdictRowsFromLedger([{ ...fixRow(fix), pre_dispatch_contract_revision: build }], NOW);
  assert.deepEqual([round?.fixContractRevision, round?.contractRevision], [fix, undefined]);
  const [verdict] = noPrVerdictRowsFromLedger(buildRows(task).map(row => ({ ...row, contract_revision: fix })), NOW);
  assert.deepEqual([verdict?.fixContractRevision, verdict?.contractRevision], [undefined, build]);
});
