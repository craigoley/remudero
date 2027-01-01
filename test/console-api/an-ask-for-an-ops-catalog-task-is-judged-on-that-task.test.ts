// W1-T15105. OBSERVED 2026-11-27 08:00Z in prod: machine-judge:W1-T9939 stayed in the Waiting folder although its task
// was released 24 days earlier. The task moved to the ops catalog on 2026-11-24 (#20632), and the core Inbox judged its
// asks on the public plan alone, so neither the release retirement nor the draft-free release could see the task.
// 70 of the 141 task ids in the Waiting folder were ops-only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { anchorFingerprint, inboxDraftExampleFragmentYaml, updateProposalRegistry, type Proposal } from "#src/lib/inbox.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { askTaskPlan, buildInboxVerbActions, classifyAllProposalsMemo, classifyAllProposalsSliced, projectInboxPlan, readAskTaskPlan,
  type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { parseTasksFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { readBoardCatalogs, type BoardCatalogContext } from "#src/lib/serve-plan-reload.js";
import { catalogTasksForVerb } from "#src/lib/verb-task-lookup.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { writeDaemonTargetRecord } from "#src/lib/repo-location.js";
import { approveCommand, inboxCommand } from "#test/helpers/run-task-test.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const PUBLIC = "W1-T1";
const OPS_PARKED = "W1-T9"; // a queued verify:human task in the ops catalog
const OPS_RELEASED = "W1-T8"; // an ops task the ledger shows released
const task = (id: string, verify: "human" | "auto"): Task => ({ id, title: `Task ${id}`, repo: "remudero", depends_on: [],
  type: "implement", risk: "medium", verify, status: "queued", attempts: 0 });
const plan = (...tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map(t => [t.id, t])) });
const corePlan = plan(task(PUBLIC, "human"));
const combinedPlan = plan(...corePlan.tasks, task(OPS_PARKED, "human"), task(OPS_RELEASED, "auto"));
const ask = (id: string): Proposal => ({ id, summary: `Release ${id}`, evidenceAnchors: [] });
const PARKED_ASK = `verify-human:${OPS_PARKED}`;
const RELEASED_ASK = `machine-judge:${OPS_RELEASED}`;
const PUBLIC_ASK = `verify-human:${PUBLIC}`;

const context = (combined?: Plan): BoardCatalogContext => (combined
  ? Object.assign({ outcome: "ok" as const, observedAt: "2026-11-27T08:00:00.000Z", taskCount: 2 }, { plan: combined, opsIds: new Set<string>() })
  : Object.assign({ outcome: "unreadable" as const, observedAt: "2026-11-27T08:00:00.000Z", reason: "fixture" }, { opsIds: new Set<string>() }));

function fixture(t: TestContext, proposals: Proposal[], catalog: Plan | undefined, wired = true) {
  const root = makeTempDir("rmd-ops-catalog-ask");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  updateProposalRegistry(join(state, "inbox-proposals.json"), () => proposals);
  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(ledgerPath, `${JSON.stringify({ step: "ratify.approved", task_id: OPS_RELEASED, released: "verify-human", run_id: "RELEASE-8" })}\n`);
  const reads = { referent: 0, catalog: 0, plan: 0 };
  const approved: string[] = [];
  const deps: PanelGraphDeps = { root, inboxRoot: root, ledgerPath, planPath: join(root, "plan", "tasks.yaml"),
    statusGithub: fakeGitHub(), github: { prView: () => null },
    ratify: { approve: (id) => { approved.push(id); }, reframe: () => undefined },
    inboxMainSha: () => "a".repeat(40),
    readPlanSnapshot: () => { reads.plan++; return corePlan; },
    readPlanSource: () => ({ state: "loaded", generation: 1, identity: "ref:fixture", observedAt: "2026-11-27T08:00:00.000Z" }),
    ...(wired ? { inboxReferentPlan: () => { reads.referent++; return catalog; } } : {}),
    readInboxCatalog: async () => { reads.catalog++; return context(catalog); },
  };
  return { deps, reads, approved, ledgerPath };
}

const states = (deps: PanelGraphDeps) =>
  new Map(classifyAllProposalsMemo(deps, () => corePlan).classifications.map(c => [c.proposalId, c]));

async function approve(deps: PanelGraphDeps, proposalId: string): Promise<number> {
  let status = 0;
  await buildInboxVerbActions(deps).approve({ proposalId }, { origin: "fixture" }, code => { status = code; });
  return status;
}

test("W1-T15105 criterion 1: an ask whose task is only in the ops catalog is judged on that task", async (t) => {
  const { deps } = fixture(t, [ask(PARKED_ASK), ask(RELEASED_ASK)], combinedPlan);
  const judged = states(deps);
  assert.equal(judged.get(PARKED_ASK)?.state, "ready", "a parked ops verify:human task's ask is its release");
  assert.equal(judged.get(PARKED_ASK)?.releaseTaskId, OPS_PARKED);
  assert.equal(judged.get(RELEASED_ASK)?.state, "retired", "an ask for a released ops task leaves the Inbox");

  // An ops-repo plan merge edits the named ops tasks; the slow lane's catalog hands the next pass the new
  // combined plan while the public plan, the ledger and the ids stay the same. The memo must not reuse.
  let catalog = plan(...corePlan.tasks, task(OPS_PARKED, "auto"), { ...task(OPS_RELEASED, "auto"), dispatch_hold: true });
  const live = { ...fixture(t, [ask(PARKED_ASK), ask(RELEASED_ASK)], combinedPlan).deps, inboxReferentPlan: () => catalog };
  const pass = async () => new Map((await classifyAllProposalsSliced(live, () => corePlan)).classifications.map(c => [c.proposalId, c.state]));
  const before = await pass();
  assert.notEqual(before.get(PARKED_ASK), "ready", "a verify:auto ops task has no release to offer");
  assert.notEqual(before.get(RELEASED_ASK), "retired", "a held ops task's release answers nothing");
  catalog = combinedPlan;
  const after = await pass();
  assert.equal(after.get(PARKED_ASK), "ready", "the ops task edited to parked: its ask is ready as its release");
  assert.equal(after.get(RELEASED_ASK), "retired", "the ops task's hold lifted: its released ask retires");
  assert.equal(states(live).get(PARKED_ASK)?.state, "ready", "the synchronous memo judges the same ops tasks");
});

test("W1-T15105 criterion 2: Approve judges an ops-catalog task's ask as the Inbox that offered it did", async (t) => {
  const world = fixture(t, [ask(PARKED_ASK)], combinedPlan, false);
  const status = await approve(world.deps, PARKED_ASK);
  assert.ok(status >= 200 && status < 300, `approve answered ${status}`);
  assert.equal(world.approved.length, 1, "the release is handed to the approve gateway");
  assert.equal(world.reads.catalog, 1, "the write read the catalog once");
  assert.equal(world.reads.plan, 1, "approve classifies against the same public plan object it checked");
});

test("W1-T15105: Keep classifies an ops-catalog ask with the same task as the Inbox", async (t) => {
  const world = fixture(t, [ask(PARKED_ASK)], combinedPlan, false);
  let status = 0;
  await buildInboxVerbActions(world.deps).keep({ proposalId: PARKED_ASK, kept: true }, { origin: "fixture" }, code => { status = code; });
  assert.ok(status < 300, `keep answered ${status}`);
  assert.equal(world.reads.catalog, 1, "keep reads the catalog once before saving the classification");
  assert.equal(world.reads.plan, 1, "keep classifies against the same public plan object it checked");
});

test("W1-T15105 criterion 3: invariant:public-plan-otherwise — no ok catalog, or an ask naming a public task, is judged exactly as before", async (t) => {
  const unreadable = fixture(t, [ask(PARKED_ASK), ask(RELEASED_ASK)], undefined);
  const judged = states(unreadable.deps);
  assert.notEqual(judged.get(PARKED_ASK)?.state, "ready", "no catalog: the task is unknown, so no release is offered");
  assert.notEqual(judged.get(RELEASED_ASK)?.state, "retired", "no catalog: the release cannot be matched to a task");
  const refused = fixture(t, [ask(PARKED_ASK)], undefined, false);
  assert.equal(await approve(refused.deps, PARKED_ASK), 409, "no ok catalog: the approve refuses");
  assert.deepEqual(refused.approved, []);
  assert.equal(refused.reads.catalog, 1, "the approve read the catalog, found it not ok, and kept the public plan");

  const publicOnly = fixture(t, [ask(PUBLIC_ASK)], combinedPlan);
  const result = classifyAllProposalsMemo(publicOnly.deps, () => corePlan);
  assert.equal(result.classifications[0]?.state, "ready", "a public task's ask is judged on the public plan");
  assert.equal(publicOnly.reads.referent, 0, "an ask naming a public task never reads the catalog");
  const opsNamed = fixture(t, [ask(PARKED_ASK)], combinedPlan);
  assert.deepEqual([...classifyAllProposalsMemo(opsNamed.deps, () => corePlan).projection.keys()], [PUBLIC],
    "the ops task never joins the Inbox's public projection");
  const composed = askTaskPlan(corePlan, [ask(PARKED_ASK)], () => combinedPlan);
  assert.equal(askTaskPlan(corePlan, [ask(PARKED_ASK)], () => combinedPlan), composed,
    "unchanged public plan, combined catalog and named ids preserve the composed Plan identity");
  const publicApprove = fixture(t, [ask(PUBLIC_ASK)], combinedPlan, false);
  assert.ok((await approve(publicApprove.deps, PUBLIC_ASK)) < 300);
  assert.equal(publicApprove.reads.catalog, 0, "an approve naming a public task never reads the catalog");
});

// The review's probe: a catalog holding ops tasks no ask names. Only the named ones may join the plan asks are judged on.
const OPS_UNNAMED = ["W1-T7", "W1-T6"];
const wideCatalog = plan(...corePlan.tasks, task("W1-T7", "auto"), task(OPS_PARKED, "human"), task("W1-T6", "human"));
const ids = (p: Plan) => p.tasks.map(x => x.id);

test("W1-T15105 criterion 3: invariant:public-plan-otherwise — verify-human:W1-T9 adds only W1-T9, not W1-T7 or W1-T6", async (t) => {
  const { deps, reads } = fixture(t, [ask(PARKED_ASK)], wideCatalog);
  const inbox = projectInboxPlan(deps, corePlan, undefined, () => [ask(PARKED_ASK)]);
  assert.deepEqual(ids(inbox.askPlan), [PUBLIC, OPS_PARKED], "the Inbox judges asks on the public plan plus W1-T9 alone");
  assert.deepEqual([...inbox.askProjection.keys()].sort(), [PUBLIC, OPS_PARKED].sort(), "only the named ops task is projected");
  assert.deepEqual([...inbox.projection.keys()], [PUBLIC], "the public projection is unchanged");
  assert.equal(reads.referent, 1, "one catalog read per pass");
  assert.equal(states(deps).get(PARKED_ASK)?.state, "ready", "the named task is still judged: its ask is its release");

  let terminalReads = 0;
  const read = async () => { terminalReads++; return context(wideCatalog); };
  assert.equal(await readAskTaskPlan(corePlan, [ask(PARKED_ASK)], deps.root, read), inbox.askPlan,
    "the terminal composes the very same plan as the Inbox");
  // The terminal approve passes the whole registry, so it composes what the Inbox composes from that registry.
  const registry = [ask(PARKED_ASK), ask("machine-judge:W1-T7")];
  const approving = await readAskTaskPlan(corePlan, registry, deps.root, read, [ask(PARKED_ASK)]);
  assert.deepEqual(ids(approving), [PUBLIC, "W1-T7", OPS_PARKED], "a task another ask names joins; W1-T6, named by none, does not");
  assert.equal(approving, projectInboxPlan(deps, corePlan, undefined, () => registry).askPlan, "terminal and Inbox: one set");
  assert.equal(terminalReads, 2);
  for (const id of OPS_UNNAMED) assert.ok(!inbox.askPlan.byId.has(id), `${id} is named by no ask`);
});

test("W1-T15105 criterion 3: invariant:public-plan-otherwise — an ask naming a task in neither catalog is judged exactly as before", async (t) => {
  const NOWHERE = ask("verify-human:W1-T404");
  const wired = fixture(t, [NOWHERE], wideCatalog);
  const inbox = projectInboxPlan(wired.deps, corePlan, undefined, () => [NOWHERE]);
  assert.equal(inbox.askPlan, corePlan, "no named task is found in the catalog: the public plan object itself");
  assert.equal(inbox.askProjection, inbox.projection, "and the public projection itself");
  assert.equal(askTaskPlan(corePlan, [NOWHERE], () => wideCatalog), corePlan, "no catalog task is projected for it");
  assert.equal(await readAskTaskPlan(corePlan, [NOWHERE], wired.deps.root, async () => context(wideCatalog)), corePlan);
  const judged = (deps: PanelGraphDeps) => classifyAllProposalsMemo(deps, () => corePlan).classifications
    .map(c => ({ id: c.proposalId, state: c.state, reasons: c.reasons, releaseTaskId: c.releaseTaskId }));
  const before = fixture(t, [NOWHERE], undefined, false);
  assert.deepEqual(judged(wired.deps), judged(before.deps), "judged exactly as with no catalog wired");
});

test("W1-T15105 criterion 3: invariant:public-plan-otherwise — an ask naming a public task reads no catalog", async (t) => {
  const registry = [ask(PUBLIC_ASK), ask(PARKED_ASK)];
  let reads = 0;
  const read = async () => { reads++; return context(wideCatalog); };
  assert.equal(await readAskTaskPlan(corePlan, registry, "unused", read, [ask(PUBLIC_ASK)]), corePlan,
    "the terminal approve of a public task keeps the public plan");
  assert.equal(reads, 0, "even beside an ops task's ask in the registry, the terminal read no catalog");
  const serve = fixture(t, registry, wideCatalog, false);
  assert.ok((await approve(serve.deps, PUBLIC_ASK)) < 300);
  assert.equal(serve.reads.catalog, 0, "serve's approve of a public task read no catalog");
  const publicOnly = fixture(t, [ask(PUBLIC_ASK)], wideCatalog);
  assert.equal(projectInboxPlan(publicOnly.deps, corePlan, undefined, () => [ask(PUBLIC_ASK)]).askPlan, corePlan);
  assert.equal(publicOnly.reads.referent, 0, "the Inbox pass read no catalog");
});

// Ops declines now read their dependencies as the verify-human judge does; the verbs still record the summary.
const OPS_DEP = "W1-T5";
const judgedAsk = (deps: 0 | 1): Proposal => ({ id: PARKED_ASK, evidenceAnchors: [],
  summary: `${OPS_PARKED} was filed \`verify: human\`.\nJudge provenance: decision=needs_operator; observed_state=${OPS_PARKED}:deps=${deps}:cited=0.\n\nA parked ask.` });
const dependsOn = (dep: string, status: Task["status"]): Plan => plan(...corePlan.tasks,
  { ...task(OPS_PARKED, "human"), depends_on: [dep] }, { ...task(OPS_DEP, "auto"), status });
const declineRow = (deps: 0 | 1) => `${JSON.stringify({ ts: "2026-11-20T09:00:00.000Z", run_id: "PANEL-9", task_id: PARKED_ASK,
  step: "panel.proposal_declined", origin: "fixture", reason: "not now", observed_state: `${OPS_PARKED}:deps=${deps}:cited=0` })}\n`;
const declinedStates = async (deps: PanelGraphDeps) => [states(deps).get(PARKED_ASK), (await classifyAllProposalsSliced(deps, () => corePlan))
  .classifications.find(c => c.proposalId === PARKED_ASK)].map(c => ({ state: c?.state, reopenedBecause: (c as { reopenedBecause?: string } | undefined)?.reopenedBecause }));
const recordedState = (ledgerPath: string) => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)
  .map(line => JSON.parse(line) as Record<string, unknown>).find(row => row.step === "panel.proposal_declined")?.observed_state;

test("W1-T15105: an ops task's decline follows its dependency flag while the verb records the summary", async (t) => {
  const held = [{ state: "declined", reopenedBecause: undefined }, { state: "declined", reopenedBecause: undefined }];
  for (const [recorded, status] of [[0, "merged"], [1, "queued"], [0, "queued"], [1, "merged"]] as const) {
    const world = fixture(t, [judgedAsk(recorded)], dependsOn(OPS_DEP, status));
    appendFileSync(world.ledgerPath, declineRow(recorded));
    assert.ok(projectInboxPlan(world.deps, corePlan, undefined, () => [judgedAsk(recorded)]).askPlan.byId.has(OPS_PARKED), "the ask is judged on W1-T9");
    const results = await declinedStates(world.deps);
    if (recorded === (status === "merged" ? 1 : 0)) assert.deepEqual(results, held, "an unchanged dependency flag holds");
    else for (const result of results) {
      assert.notEqual(result.state, "declined", `recorded deps=${recorded}, W1-T5 ${status}: the decline lapses`);
      assert.ok(result.reopenedBecause);
    }
  }
  // The decline verb records the state the ask was given on, as main does, and reads no catalog to do it.
  for (const wired of [true, false]) {
    const declining = fixture(t, [judgedAsk(1)], dependsOn(OPS_DEP, "queued"), wired);
    let status = 0;
    await buildInboxVerbActions(declining.deps).decline({ proposalId: PARKED_ASK, reason: "not now" }, { origin: "fixture" }, code => { status = code; });
    assert.equal(status, 200);
    assert.equal(recordedState(declining.ledgerPath), `${OPS_PARKED}:deps=1:cited=0`, `wired=${wired}: the summary's state is recorded`);
    assert.equal(declining.reads.catalog, 0, `wired=${wired}: a decline reads no catalog`);
  }
});

// W1-T15970: `rmd inbox` listed tasks and classified asks on two separate ops-catalog reads.
const HELD_PUBLIC = "W1-T900841";
const HELD_OPS = "W1-T900842";
const heldTask = (id: string, label: string): Task => ({ ...task(id, "human"),
  needs_input: { question: `${label} question`, asked_at: "2026-01-01T00:00:00Z" } });

/** A real inbox host: a public plan holding one held task, a registry with one ask naming an ops-only task. */
function inboxHost(t: TestContext, proposals = [ask(`verify-human:${HELD_OPS}`)]) {
  const root = makeTempDir("rmd-inbox-one-read");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: "fixture/public", kinds: [] }));
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(root, "plan", "tasks.d", `${HELD_PUBLIC}.yaml`), JSON.stringify([{ id: HELD_PUBLIC, title: "public", repo: "public",
    type: "implement", status: "queued", needs_input: { question: "public question", asked_at: "2026-01-01T00:00:00Z" } }]));
  assert.equal(writeDaemonTargetRecord(state, { owner: "fixture", repo: "public", isSelf: false, checkoutRoot: root }).written, true);
  updateProposalRegistry(join(state, "inbox-proposals.json"), () => proposals);
  return { root, config: { root, claudeBin: process.execPath } as never, ledger: join(state, "ledger.ndjson") };
}

function opsApiForTask(calls: string[], taskText: string): OpsCatalogApi {
  const repository = "fixture/public", prefix = `repos/${repository}`;
  const blobSha = createHash("sha1").update(`blob ${Buffer.byteLength(taskText)}\0`).update(taskText).digest("hex");
  const emptySha = createHash("sha1").update("blob 3\0[]\n").digest("hex");
  const blob = { path: `${HELD_OPS}.yaml`, sha: blobSha, type: "blob", mode: "100644" };
  const planTreeSha = "d".repeat(40), tasksTreeSha = "e".repeat(40), rootTreeSha = "f".repeat(40);
  const commitSha = "b".repeat(40);
  const responses = new Map<string, unknown>([
    [prefix, { id: 42, full_name: repository, default_branch: "main" }],
    [`${prefix}/git/ref/heads/main`, { object: { type: "commit", sha: commitSha } }],
    [`${prefix}/git/commits/${commitSha}`, { sha: commitSha, tree: { sha: rootTreeSha } }],
    [`${prefix}/git/trees/${rootTreeSha}`, { sha: rootTreeSha, truncated: false, tree: [{ path: "plan", sha: planTreeSha, type: "tree", mode: "040000" }] }],
    [`${prefix}/git/trees/${planTreeSha}`, { sha: planTreeSha, truncated: false, tree: [
      { path: "tasks.yaml", sha: emptySha, type: "blob", mode: "100644" },
      { path: "tasks.d", sha: tasksTreeSha, type: "tree", mode: "040000" },
    ] }],
    [`${prefix}/git/trees/${tasksTreeSha}`, { sha: tasksTreeSha, truncated: false, tree: [blob] }],
    [`${prefix}/git/blobs/${emptySha}`, { sha: emptySha, encoding: "base64", size: 3, content: Buffer.from("[]\n").toString("base64") }],
    [`${prefix}/git/blobs/${blobSha}`, { sha: blobSha, encoding: "base64", size: Buffer.byteLength(taskText), content: Buffer.from(taskText).toString("base64") }],
  ]);
  return async path => {
    calls.push(path);
    assert.ok(responses.has(path), `unexpected ops catalog request ${path}`);
    return responses.get(path);
  };
}

function invalidDependencyOpsApi(calls: string[]): OpsCatalogApi {
  return opsApiForTask(calls, `- id: ${HELD_OPS}\n  title: ops question\n  repo: remudero\n  type: implement\n  depends_on: [W1-T999999]\n  verify: human\n  status: queued\n  needs_input:\n    question: ops question\n    asked_at: 2026-01-01T00:00:00Z\n`);
}

function writeDependentDrafts(root: string, ...proposals: Proposal[]) {
  const fragmentYaml = inboxDraftExampleFragmentYaml().replace("depends_on: []", `depends_on: [${HELD_OPS}]`);
  writeFileSync(join(root, "state", "inbox-drafts.json"), JSON.stringify(Object.fromEntries(proposals.map(proposal => [proposal.id, {
    proposalId: proposal.id, fragmentYaml, stampLine: "check the empty-input guard", anchorFingerprint: anchorFingerprint([]),
  }]))));
}

function mergedOpsPrerequisite() {
  const mergedPr = { number: 2, url: "https://github.com/fixture/public/pull/2", state: "MERGED" };
  return fakeGitHub({ findMergedByTrailer: id => id === HELD_OPS ? mergedPr : null,
    headRefName: () => `run-${HELD_OPS}-1795499521990`, prBody: () => `Remudero-Task: ${HELD_OPS}` });
}

test("W1-T20628 criterion 1: approve judges a draft dependency against the same catalog-aware plan as the board", async (t) => {
  const proposal = { ...ask("followup:work-fix-dispatch-W1-T1-1795499521990-e76f:2026-11-24T06:02:41.146Z:0"), summary: "Tighten the empty-input guard" };
  const host = inboxHost(t, [proposal]);
  const opsTask = `- id: ${HELD_OPS}\n  title: Merged prerequisite\n  repo: remudero\n  type: implement\n  status: merged\n`;
  const boardCatalog = await readBoardCatalogs(() => corePlan, join(host.root, "state"), opsApiForTask([], opsTask));
  assert.equal(boardCatalog?.outcome, "ok");
  assert.ok(boardCatalog?.opsIds.has(HELD_OPS));

  const github = mergedOpsPrerequisite();
  const cold = fixture(t, [proposal], boardCatalog.plan, false);
  writeDependentDrafts(cold.deps.inboxRoot, proposal);
  assert.equal(await approve({ ...cold.deps, statusGithub: github }, proposal.id), 200);
  assert.deepEqual(cold.approved, [proposal.id]);
  assert.equal(cold.reads.catalog, 1);

  const board = fixture(t, [proposal], boardCatalog.plan);
  writeDependentDrafts(board.deps.inboxRoot, proposal);
  const pending = states(board.deps).get(proposal.id);
  assert.equal(pending?.state, "not_ready");
  assert.deepEqual(pending.reasons.map(reason => reason.predicate), ["deps_merged"]);
  const classification = states({ ...board.deps, statusGithub: github }).get(proposal.id);
  assert.equal(classification?.state, "ready", JSON.stringify(classification?.reasons));

  writeDependentDrafts(host.root, proposal);
  const reachedFiling = new Error("stop before filing the plan PR");
  await assert.rejects(approveCommand([proposal.id], { config: host.config, github,
    taskLookup: { api: opsApiForTask([], opsTask) }, gateway: {
      createRatificationBranch: ({ fragmentYaml }) => {
        assert.deepEqual(parseTasksFromYaml(fragmentYaml, "approved draft")[0]?.depends_on, [HELD_OPS]);
        throw reachedFiling;
      },
      openPlanPr: () => assert.fail("fixture stops before filing"),
    } }), error => error === reachedFiling);
  assert.doesNotMatch(readFileSync(host.ledger, "utf8"), /ratify\.approve_refused/);
});

test("W1-T20628 criterion 2: public task asks retain public-plan classification", async (t) => {
  const publicAsk = { ...ask(PUBLIC_ASK), reframeHistory: [{ feedback: "File the new work", retracted: false }] };
  const combined = plan(...corePlan.tasks, task(HELD_OPS, "auto"), task(OPS_PARKED, "human"));
  const newWork = ask("P25");
  const proposals = [publicAsk, newWork, ask(PARKED_ASK)];
  const cold = fixture(t, proposals, combined, false);
  writeDependentDrafts(cold.deps.inboxRoot, publicAsk, newWork);
  assert.equal(await readAskTaskPlan(corePlan, proposals, cold.deps.root, cold.deps.readInboxCatalog, [publicAsk]), corePlan);
  assert.equal(await approve(cold.deps, PUBLIC_ASK), 409);
  assert.deepEqual(cold.approved, []);
  assert.equal(cold.reads.catalog, 0);

  const board = fixture(t, proposals, combined);
  writeDependentDrafts(board.deps.inboxRoot, publicAsk, newWork);
  const judged = states({ ...board.deps, statusGithub: mergedOpsPrerequisite() });
  assert.equal(judged.get(PARKED_ASK)?.state, "ready");
  const classification = judged.get(PUBLIC_ASK);
  assert.equal(classification?.state, "not_ready");
  assert.ok(classification.reasons.some(reason => reason.detail.includes("[draft-dependency-missing]")));
  assert.equal(judged.get(newWork.id)?.state, "ready", "the same board pass can resolve the sibling draft's catalog prerequisite");
});

async function runInbox(t: TestContext, read: (calls: number) => BoardCatalogContext | undefined) {
  const host = inboxHost(t);
  let calls = 0;
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => lines.push(String(line)));
  try {
    const status = await inboxCommand(["--dry-run"], { config: host.config, github: fakeGitHub(), readInboxCatalog: async () => read(++calls) });
    const classified = readFileSync(host.ledger, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(row => row.step === "inbox.classified" && row.proposal_id === `verify-human:${HELD_OPS}`);
    return { status, calls, output: lines.join("\n"), state: classified.at(-1)?.state };
  } finally {
    log.mock.restore();
  }
}

test("W1-T15970 criterion 1: rmd inbox reads the ops catalog once across task listing and proposal classification", async (t) => {
  const catalog = plan(task(HELD_PUBLIC, "human"), heldTask(HELD_OPS, "ops"));
  const run = await runInbox(t, () => context(catalog));
  assert.equal(run.status, 0);
  assert.equal(run.calls, 1, "the listing and the ask's classification share one catalog read");
  assert.ok(run.output.includes(`  ${HELD_OPS}: ops question`), "the ops task is still listed");
  assert.equal(run.state, "ready", "and the ask naming it is judged on that ops task");

  // Drive the real composition producer: a valid ops shard with an absent dependency is read, then refused.
  // Listing still projects the already-read ops task, while classification keeps the catalog unreadable.
  const host = inboxHost(t);
  const producerCalls: string[] = [];
  const produced = await readBoardCatalogs(() => corePlan, join(host.root, "state"), invalidDependencyOpsApi(producerCalls));
  assert.equal(produced?.outcome, "unreadable");
  assert.equal(produced?.reason, "invalid_cross_catalog_dependency");
  assert.deepEqual(produced?.opsPlan?.tasks.map(task => task.id), [HELD_OPS], "the real producer retains the successfully read ops plan");
  const apiCalls: string[] = [];
  const api = invalidDependencyOpsApi(apiCalls);
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => lines.push(String(line)));
  try {
    const status = await inboxCommand(["--dry-run"], { config: host.config, github: fakeGitHub(), opsCatalogApi: api });
    assert.equal(status, 0);
    assert.equal(apiCalls.filter(path => path === "repos/fixture/public").length, 1,
      `composition refusal must not cause the listing to start a second catalog snapshot: ${apiCalls.join(", ")}`);
    assert.ok(lines.join("\n").includes(`  ${HELD_OPS}: ops question`), `the ops task is still listed after composition refusal: ${lines.join(" | ")}`);
    const rows = readFileSync(host.ledger, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
    const classified = rows.filter(row => row.step === "inbox.classified" && row.proposal_id === `verify-human:${HELD_OPS}`);
    assert.notEqual(classified.at(-1)?.state, "ready", "a refused catalog is not used to classify the ask");
  } finally {
    log.mock.restore();
  }
});

test("W1-T15970: composition refusals keep the already-read ops tasks for listing", async () => {
  const ops = plan(heldTask(HELD_OPS, "ops"));
  let reads = 0;
  const tasks = await catalogTasksForVerb(corePlan, {
    composedRead: true,
    readCatalog: async () => {
      reads++;
      return { outcome: "unreadable", reason: "invalid_cross_catalog_dependency", opsPlan: ops };
    },
    // Without the retained projection, the refused composition falls back to a fresh catalog lookup.
    stateDir: undefined,
  });
  assert.equal(reads, 1);
  assert.deepEqual(tasks.map(task => task.id), [PUBLIC, HELD_OPS]);
});

test("W1-T15970 criterion 2: invariant:inbox-task-scope — rmd inbox keeps the public task listing and ask-scoped classification when the ops catalog is unavailable", async (t) => {
  for (const unavailable of [() => context(), () => undefined]) {
    const run = await runInbox(t, unavailable);
    assert.equal(run.status, 0);
    assert.equal(run.calls, 1);
    assert.ok(run.output.includes(`  ${HELD_PUBLIC}: public question`), "the public listing is unchanged");
    assert.doesNotMatch(run.output, /ops question/);
    assert.notEqual(run.state, "ready", "no ops task is known, so no release is offered");
  }
  // Only tasks the asks name join: an unnamed ops task in the catalog is neither judged nor classified.
  const wide = plan(task(HELD_PUBLIC, "human"), heldTask(HELD_OPS, "ops"), heldTask("W1-T900843", "unnamed"));
  const run = await runInbox(t, () => context(wide));
  assert.equal(run.calls, 1);
  assert.equal(run.state, "ready");
});
