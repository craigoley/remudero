import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { draftAttemptKey, needsDraftBeforeApprove, parseProposalRegistry, updateProposalRegistry, type Proposal, type RatifyGateway } from "#src/lib/inbox.js";
import { buildPanelWriteRoutes, classifyAllProposalsMemo, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { loadPlan } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { approveCommand, reframeCommand } from "#test/helpers/run-task-test.js";

const ask: Proposal = { id: "P-draft-failed", summary: "Write the retry runbook", evidenceAnchors: [] };
const lane = { leadDeployment: "lead", effort: "high" as const };
const fragment = "- id: W1-T19700-FIXTURE\n  title: fixture drafted task\n  repo: remudero\n  type: implement\n  verify: auto\n  origin: architect\n  files: [src/lib/plan.ts]\n  design: |\n    NO-INVARIANTS: one new fixture task.\n  acceptance:\n    - claim: the fixture task is filed\n      proof: 'unit test: the fixture task is filed'\n";

function fixture(t: TestContext, failed = true) {
  const root = makeTempDir("rmd-w1-t19700-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const planPath = join(root, "tasks.yaml"), ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(planPath, "[]\n");
  writeFileSync(ledgerPath, "");
  updateProposalRegistry(join(state, "inbox-proposals.json"), () => [ask]);
  if (failed) writeFileSync(join(state, "inbox-draft-attempts.json"), JSON.stringify({ [ask.id]: draftAttemptKey(ask, lane) }));
  const started: string[] = [];
  const deps: PanelGraphDeps = { root, inboxRoot: root, planPath, ledgerPath,
    github: { prView: () => null }, statusGithub: fakeGitHub(), inboxMainSha: () => "fixture",
    readPlanSnapshot: () => loadPlan(planPath),
    readPlanSource: () => ({ state: "loaded", generation: 1, identity: "ref:fixture", observedAt: new Date().toISOString() }),
    ratify: { approve: id => { started.push(id); }, queueApproval: id => { started.push(id); return { outcome: "queued" }; }, reframe: () => assert.fail("unexpected reframe") },
  };
  return { root, state, planPath, ledgerPath, deps, started, config: { root, claudeBin: "/bin/true" } };
}

function classification(deps: PanelGraphDeps) {
  const value = classifyAllProposalsMemo(deps).classifications.find(c => c.proposalId === ask.id);
  assert.ok(value);
  return value;
}

async function consoleApprove(deps: PanelGraphDeps) {
  const route = buildPanelWriteRoutes(deps).find(r => r.path === "/v1/inbox/approve")!;
  const request = Readable.from([Buffer.from(JSON.stringify({ proposalId: ask.id }))]) as IncomingMessage;
  request.headers = { "content-type": "application/json" };
  let status = 0;
  let body: { error?: string; detail?: string; started?: boolean } = {};
  const response = { writeHead: (code: number) => { status = code; }, end: (text: string) => { body = JSON.parse(text); } } as unknown as ServerResponse;
  await route.handler(request, response, { params: {} });
  return { status, body };
}

test("W1-T19700 criterion 1: a draft-failed ask is not approvable into a fresh draft", async t => {
  for (const attemptLane of [lane, { leadDeployment: "other-lead", effort: "medium" as const }]) {
    const f = fixture(t);
    writeFileSync(join(f.state, "inbox-draft-attempts.json"), JSON.stringify({ [ask.id]: draftAttemptKey(ask, attemptLane) }));
    const c = classification(f.deps);
    assert.ok(c.reasons.some(r => r.detail.startsWith("draft-failed:")), "production classification supplies the failure reason");
    assert.equal(needsDraftBeforeApprove(ask, c), false);
    const batches: Proposal[][] = [], calls: string[] = [];
    const code = await approveCommand([ask.id], { config: f.config, planPath: f.planPath,
      github: fakeGitHub(),
      draftBatch: async batch => { batches.push(batch); return []; },
      gateway: {
        createRatificationBranch: () => { calls.push("branch"); return "run-fixture"; },
        openPlanPr: () => { calls.push("pr"); return "https://github.com/craigoley/remudero/pull/999999"; },
      },
    });
    assert.equal(code, 1);
    assert.deepEqual(batches, [], "terminal approve must not redraft unchanged failed input on any lane");
    assert.deepEqual(calls, [], "terminal approve must not publish a failed ask");
    const rows = readFileSync(f.ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const refused = rows.filter(row => row.step === "ratify.approve_refused" && row.task_id === ask.id);
    assert.equal(refused.length, 1);
    assert.match(refused[0].reason, /draft-failed:.*decline it or ask for changes/);
    assert.equal(rows.some(row => row.step === "ratify.approved"), false);
    assert.deepEqual(parseProposalRegistry(readFileSync(join(f.state, "inbox-proposals.json"), "utf8")), [ask]);
  }
});

test("W1-T19700 criterion 2: console approve refuses a draft-failed ask with 409 and starts nothing", async t => {
  const f = fixture(t);
  const answer = await consoleApprove(f.deps);
  assert.equal(answer.status, 409);
  assert.equal(answer.body.error, "not_ready");
  assert.match(answer.body.detail!, /draft-failed:/);
  assert.deepEqual(f.started, []);
  assert.equal(readFileSync(f.ledgerPath, "utf8"), "");
});

async function approveAndFile(f: ReturnType<typeof fixture>, expected: Proposal) {
  const batches: Proposal[][] = [], calls: string[] = [];
  const gateway: RatifyGateway = {
    createRatificationBranch: () => { calls.push("branch"); return "run-fixture"; },
    openPlanPr: () => { calls.push("pr"); return "https://github.com/craigoley/remudero/pull/999999"; },
  };
  await assert.rejects(() => approveCommand([ask.id], { config: f.config, planPath: f.planPath, gateway,
    draftBatch: async batch => {
      batches.push(batch);
      return batch.map(p => ({ proposalId: p.id, ok: true as const, candidate: { proposalId: p.id,
        fragmentYaml: fragment, stampLine: `- ${p.id} (plan) — RATIFIED -> W1-T19700-FIXTURE.`, anchorFingerprint: "" } }));
    },
  }), /gateway reported success but never created a ratification branch/);
  assert.deepEqual(batches, [[expected]]);
  assert.deepEqual(calls, ["branch", "pr"]);
  assert.deepEqual(parseProposalRegistry(readFileSync(join(f.state, "inbox-proposals.json"), "utf8")), []);
  const rows = readFileSync(f.ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.filter(row => row.step === "ratify.approved" && row.task_id === ask.id).length, 1);
}

test("W1-T19700 criterion 3: an undrafted operator-only ask is still drafted by approve and filed", async t => {
  const f = fixture(t, false);
  const c = classification(f.deps);
  assert.ok(c.reasons.every(r => r.detail.startsWith("not-drafted:")));
  assert.equal(needsDraftBeforeApprove(ask, c), true);
  assert.equal((await consoleApprove(f.deps)).status, 200);
  assert.deepEqual(f.started, [ask.id]);
  await approveAndFile(f, ask);
});

test("W1-T19700 criterion 4: a settled failed draft is still the operator's decision with its reason", t => {
  const c = classification(fixture(t).deps);
  assert.equal(c.state, "not_ready");
  assert.equal(c.requiresReview, true);
  const reason = c.reasons.find(r => r.detail.startsWith("draft-failed:"));
  assert.ok(reason);
  assert.match(reason.detail, /decline it or ask for changes/);
});

test("W1-T19700 criterion 5: a reframed ask whose earlier draft failed is drafted again on approve", async t => {
  const f = fixture(t);
  assert.equal(classification(f.deps).requiresReview, true);
  assert.equal(await reframeCommand([ask.id, "--feedback", "narrow it to one file"], { config: f.config }), 0);
  const reframed = parseProposalRegistry(readFileSync(join(f.state, "inbox-proposals.json"), "utf8"))[0]!;
  assert.equal(reframed.reframeHistory?.[0]?.feedback, "narrow it to one file");
  const c = classification(f.deps);
  assert.equal(c.reasons.some(r => r.detail.startsWith("draft-failed:")), false);
  assert.equal(needsDraftBeforeApprove(reframed, c), true);
  assert.equal((await consoleApprove(f.deps)).status, 200);
  await approveAndFile(f, reframed);
});
