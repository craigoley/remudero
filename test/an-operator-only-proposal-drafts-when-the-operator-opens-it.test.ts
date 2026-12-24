/**
 * W1-T14312: a proposal the daemon will not ratify itself (its ratify route needs the operator) stays classified but
 * undrafted until the operator approves it. Reframe only records feedback. Fleet proposals draft as ever.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Readable } from "node:stream";

import type { Config } from "#src/lib/config.js";
import { draftsDueOnDaemon, parseDraftCache, parseProposalRegistry, type DraftLaneIdentity, type Proposal, type RatifyGateway } from "#src/lib/inbox.js";
import { fleetExecutionEligible } from "#src/lib/inbox-owner.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { buildPanelWriteRoutes, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { loadPlan } from "#src/lib/plan.js";
import { proposalFromRefusedRuling } from "#src/lib/ruling-judge.js";
import { uniqueRunBranch } from "#src/lib/worker.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { approveCommand, needsDraftBeforeApprove, reframeCommand, sweepCommandHost } from "#test/helpers/run-task-test.js";
import { buildInboxDraftHook } from "#test/helpers/run-task-test.js";

const lane: DraftLaneIdentity = { leadDeployment: "gpt-oss-120b", effort: "high" };
const operatorOnly: Proposal = { id: "P-OPERATOR", summary: "an ask only the operator can answer", evidenceAnchors: [] };
const selfRatified: Proposal = { id: "followup:fleet-finding", summary: "a finding the fleet ratifies itself", evidenceAnchors: [] };
const ctx = { isRatified: () => false, grepAnchorTrue: () => true, openProposalIds: new Set<string>() };
const due = (proposals: Proposal[], options?: { leaveOutOperatorOnly?: boolean }) =>
  (options === undefined ? draftsDueOnDaemon(proposals, {}, {}, 0, ctx, lane) : draftsDueOnDaemon(proposals, {}, {}, 0, ctx, lane, options)).map(p => p.id);

const FRAGMENT = "- id: W1-T14312-FIXTURE\n  title: fixture drafted task\n  repo: remudero\n  type: implement\n  verify: auto\n  origin: architect\n" +
  "  files: [src/lib/plan.ts]\n  design: |\n    NO-INVARIANTS: the fixture drafts one new task only; no prior behavior changes.\n" +
  "  acceptance:\n    - claim: the fixture task is filed\n      proof: 'unit test: the fixture task is filed'\n";

function root(): { config: Config; state: string; ledger: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t14312-"));
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  return { config: { claudeBin: "/bin/true", root: dir }, state, ledger: join(state, LEDGER_FILENAME), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const seed = (state: string, proposals: Proposal[]) => writeFileSync(join(state, "inbox-proposals.json"), JSON.stringify({ proposals }));

/** The production daemon's own construction: the host the sweep reads its draft rung from. */
async function pollDaemonRung(proposals: Proposal[], via: "daemon" | "direct"): Promise<string[]> {
  const f = root();
  try {
    seed(f.state, proposals);
    appendFileSync(f.ledger, "");
    const drafted: string[] = [];
    const draftBatch = async (batch: Proposal[]) => { drafted.push(...batch.map(p => p.id)); return []; };
    const build = via === "daemon" ? sweepCommandHost().buildInboxDraftHook : buildInboxDraftHook;
    await build("o", "r", f.config, "RUN-14312", () => {}, draftBatch, () => true, () => "fixture")();
    return drafted;
  } finally {
    f.cleanup();
  }
}

async function quietly<T>(fn: () => Promise<T>): Promise<{ value: T; err: string }> {
  const out: string[] = [];
  const saved = [console.error, console.log];
  console.error = console.log = (line: unknown) => void out.push(String(line));
  try {
    return { value: await fn(), err: out.join("\n") };
  } finally {
    [console.error, console.log] = saved;
  }
}

/** Stand in for the model batch; approve commits the returned draft through its production store. */
function fakeDraftBatch(calls: Proposal[][]) {
  return async (batch: Proposal[]) => {
    calls.push(batch);
    return batch.map(p => ({ proposalId: p.id, ok: true as const, candidate: {
      proposalId: p.id, fragmentYaml: FRAGMENT, stampLine: `- ${p.id} (plan) — RATIFIED -> W1-T14312-FIXTURE.`, anchorFingerprint: "",
    } }));
  };
}

function gatewayCalls(): { gateway: RatifyGateway; calls: string[] } {
  const calls: string[] = [];
  return { calls, gateway: {
    createRatificationBranch: () => (calls.push("branch"), "run-fake"),
    openPlanPr: () => (calls.push("pr"), "https://github.com/craigoley/remudero/pull/999999"),
  } };
}

async function consoleApprove(deps: PanelGraphDeps, proposalId: string): Promise<{ status: number; body: unknown }> {
  const route = buildPanelWriteRoutes(deps).find(route => route.path === "/v1/inbox/approve")!;
  const request = Readable.from([Buffer.from(JSON.stringify({ proposalId }))]) as IncomingMessage;
  request.headers = { authorization: "Bearer fixture", "content-type": "application/json" };
  let status = 0, body: unknown;
  const response = {
    writeHead: (code: number) => { status = code; },
    end: (value: string) => { body = JSON.parse(value); },
  } as unknown as ServerResponse;
  await route.handler(request, response, { params: {} });
  return { status, body };
}

const ruling = proposalFromRefusedRuling({ taskId: "W1-T14312", runId: "RUN-1", title: "a bounded ruling",
  ruling: "Ask the operator before recording this decision.", evidence: ["the operator owns this decision"],
  rollback: "revert the decision record", author: "fixture" }, { decision: "escalate", reason: "operator judgment" });

test("W1-T14312 criterion 2: terminal and console approve draft staged rulings and other operator ids using valid Git refs", async () => {
  for (const via of ["terminal", "console"] as const) {
    for (const proposal of [operatorOnly, ruling, { ...operatorOnly, id: "operator:ask/with..punctuation[1]@{review}.lock" }]) {
      const f = root();
      try {
        seed(f.state, [proposal]);
        const planPath = join(f.config.root, "tasks.yaml");
        writeFileSync(planPath, "[]\n");
        const batches: Proposal[][] = [], runIds: string[] = [];
        const { gateway, calls } = gatewayCalls();
        const draftBatch: NonNullable<Parameters<typeof approveCommand>[1]>["draftBatch"] = async (batch, _config, _owner, _repo, runId) => {
          runIds.push(runId);
          const branch = uniqueRunBranch(REPO_ROOT, runId);
          assert.equal(execFileSync("git", ["check-ref-format", "--branch", branch], { encoding: "utf8" }).trim(), branch);
          return fakeDraftBatch(batches)(batch);
        };
        const approve = () => quietly(() => approveCommand([proposal.id], { config: f.config, planPath, gateway, draftBatch }));
        let approval: ReturnType<typeof approve> | undefined;
        if (via === "console") {
          const answer = await consoleApprove({ root: f.config.root, inboxRoot: f.config.root, planPath, ledgerPath: f.ledger,
            github: { prView: () => null }, statusGithub: fakeGitHub(), inboxMainSha: () => "fixture",
            readPlanSnapshot: () => loadPlan(planPath),
            readPlanSource: () => ({ state: "loaded", generation: 1, identity: "ref:fixture", observedAt: new Date().toISOString() }),
            ratify: { approve: id => { assert.equal(id, proposal.id); approval = approve(); }, reframe: () => assert.fail("unexpected reframe") },
          }, proposal.id);
          assert.equal(answer.status, 200, JSON.stringify(answer.body));
          assert.deepEqual(answer.body, { ok: true, proposalId: proposal.id, started: true });
          assert.ok(approval, "console handed the original proposal id to the CLI approval path");
        } else approval = approve();
        // The fake publication gateway stops before hosted CI; real drafting/ref validation and ratification run first.
        await assert.rejects(() => approval!, /gateway reported success but never created a ratification branch/);
        assert.equal(runIds.length, 1);
        assert.deepEqual(batches.map(batch => batch.map(p => p.id)), [[proposal.id]]);
        assert.deepEqual(calls, ["branch", "pr"]);
        assert.deepEqual(parseProposalRegistry(readFileSync(join(f.state, "inbox-proposals.json"), "utf8")), [], "ratification removed the active proposal");
        const rows = readFileSync(f.ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
        assert.equal(rows.filter(row => row.step === "ratify.approved" && row.task_id === proposal.id).length, 1);
      } finally {
        f.cleanup();
      }
    }
  }
});

test("W1-T14312 criterion 2: console approve preserves refusals for declined, ratified, deferred and fleet proposals", async () => {
  for (const kind of ["declined", "ratified", "deferred", "fleet", "improvement", "invalid-draft", "unknown"] as const) {
    const f = root();
    try {
      const proposal: Proposal = kind === "fleet" ? selfRatified : kind === "improvement" ? { ...operatorOnly, id: "improvement:fixture" }
        : kind === "deferred" ? { ...operatorOnly, trigger: { description: "wait for the operator", fired: false } } : operatorOnly;
      seed(f.state, [proposal]);
      const planPath = join(f.config.root, "tasks.yaml");
      writeFileSync(planPath, "[]\n");
      if (kind === "invalid-draft") writeFileSync(join(f.state, "inbox-drafts.json"), JSON.stringify({
        [proposal.id]: { proposalId: proposal.id, fragmentYaml: "not: [valid", stampLine: "invalid", anchorFingerprint: "" },
      }));
      writeFileSync(f.ledger, kind === "declined" || kind === "ratified" ? JSON.stringify({ run_id: "fixture", task_id: proposal.id,
        step: kind === "declined" ? "panel.proposal_declined" : "ratify.approved", reason: "already decided" }) + "\n" : "");
      const answer = await consoleApprove({ root: f.config.root, inboxRoot: f.config.root, planPath, ledgerPath: f.ledger,
        github: { prView: () => null }, statusGithub: fakeGitHub(), inboxMainSha: () => "fixture",
        readPlanSnapshot: () => loadPlan(planPath),
        readPlanSource: () => ({ state: "loaded", generation: 1, identity: "ref:fixture", observedAt: new Date().toISOString() }),
        ratify: { approve: () => assert.fail(`${kind} must not start approval`), reframe: () => assert.fail("unexpected reframe") },
      }, kind === "unknown" ? "missing-proposal" : proposal.id);
      assert.equal(answer.status, kind === "unknown" ? 404 : 409, `${kind}: ${JSON.stringify(answer.body)}`);
    } finally {
      f.cleanup();
    }
  }
});

test("W1-T14312 criterion 1: the daemon draft rung leaves out an operator-only proposal and keeps one the daemon ratifies itself", async () => {
  assert.equal(fleetExecutionEligible(operatorOnly), false);
  assert.equal(fleetExecutionEligible(selfRatified), true);
  // The opt-in selection: only the proposal the daemon ratifies itself is due.
  assert.deepEqual(due([operatorOnly, selfRatified], { leaveOutOperatorOnly: true }), [selfRatified.id]);
  // A caller that does not opt in selects exactly as on origin/main: both are due.
  assert.deepEqual(due([operatorOnly, selfRatified]).sort(), [operatorOnly.id, selfRatified.id].sort());
  assert.deepEqual(due([operatorOnly, selfRatified], { leaveOutOperatorOnly: false }).sort(), [operatorOnly.id, selfRatified.id].sort());
  // The production wiring: the host the daemon's sweep builds its draft rung from opts in; a hook built directly does not.
  assert.deepEqual(await pollDaemonRung([operatorOnly, selfRatified], "daemon"), [selfRatified.id]);
  assert.deepEqual((await pollDaemonRung([operatorOnly, selfRatified], "direct")).sort(), [operatorOnly.id, selfRatified.id].sort());
});

test("W1-T14312 criterion 2: approve drafts a left-out, undrafted proposal first and ratifies it, and reframe records feedback without drafting", async () => {
  const f = root();
  try {
    seed(f.state, [operatorOnly]);
    const plan = join(f.config.root, "tasks.yaml");
    writeFileSync(plan, "[]\n");
    const batches: Proposal[][] = [];

    // reframe records the feedback and drafts nothing.
    assert.equal((await quietly(() => reframeCommand([operatorOnly.id, "--feedback", "narrow it to one file"], { config: f.config }))).value, 0);
    assert.deepEqual(parseDraftCache(readFileSync(join(f.state, "inbox-drafts.json"), "utf8")), {});
    const reframed = parseProposalRegistry(readFileSync(join(f.state, "inbox-proposals.json"), "utf8"))[0];
    assert.equal(reframed.reframeHistory?.length, 1);

    // approve drafts once, with the feedback in the proposal it hands the batch, then files it.
    const { gateway, calls } = gatewayCalls();
    await assert.rejects(
      () => quietly(() => approveCommand([operatorOnly.id], { config: f.config, gateway, planPath: plan, draftBatch: fakeDraftBatch(batches) })),
      /gateway reported success but never created a ratification branch/,
    );
    assert.equal(batches.length, 1, "approve drafted exactly once");
    assert.deepEqual(batches[0].map(p => p.id), [operatorOnly.id]);
    assert.equal(batches[0][0].reframeHistory?.[0]?.feedback, "narrow it to one file");
    assert.deepEqual(calls, ["branch", "pr"], "the proposal was ratified after it was drafted");
  } finally {
    f.cleanup();
  }
});

test("W1-T14312 criterion 2: a reframed verify-human task ask drafts with its feedback on approve; an unreframed one does not", async () => {
  const ask: Proposal = { id: "verify-human:W1-T5", summary: "Release W1-T5", evidenceAnchors: [] };
  const f = root();
  try {
    seed(f.state, [ask]);
    const plan = join(f.config.root, "tasks.yaml");
    writeFileSync(plan, "- id: W1-T5\n  title: Task five\n  repo: remudero\n  depends_on: []\n  type: implement\n" +
      "  risk: medium\n  verify: human\n  status: queued\n  attempts: 0\n");
    const batches: Proposal[][] = [];
    const { gateway, calls } = gatewayCalls();
    // The task-merge lookups see W1-T5 unmerged with no open PR; every other gh call would be refused.
    const unmerged = [{ when: "search/issues", stdout: '{"total_count":0,"items":[]}' }, { when: "pulls?state=open", stdout: "[]" }];
    const ghCalls = await withGhShim(unmerged, async shim => {
      assert.equal((await quietly(() => reframeCommand([ask.id, "--feedback", "split the release"], { config: f.config }))).value, 0);
      await assert.rejects(
        () => quietly(() => approveCommand([ask.id], { config: f.config, gateway, planPath: plan, draftBatch: fakeDraftBatch(batches) })),
        /gateway reported success but never created a ratification branch/,
      );
      return shim.calls();
    });
    assert.ok(ghCalls.length > 0 && ghCalls.every(call => /^api (search\/issues|repos\/[^ ]+\/pulls)\?/.test(call)), JSON.stringify(ghCalls));
    assert.deepEqual(batches.map(batch => batch.map(p => p.id)), [[ask.id]], "the reframed task ask was drafted once");
    assert.equal(batches[0][0].reframeHistory?.[0]?.feedback, "split the release");
    assert.deepEqual(calls, ["branch", "pr"]);
  } finally {
    f.cleanup();
  }
  const undrafted = { proposalId: ask.id, state: "not_ready" as const, reasons: [{ predicate: "drafted" as const, detail: "not-drafted" }] };
  const round = { feedback: "split", at: "2026-12-20T00:00:00.000Z" };
  assert.equal(needsDraftBeforeApprove(ask, undrafted), false, "an unreframed task ask is released through its task");
  assert.equal(needsDraftBeforeApprove({ ...ask, reframeHistory: [round] as never }, undrafted), true);
  assert.equal(needsDraftBeforeApprove({ ...ask, reframeHistory: [{ ...round, retracted: true }] as never }, undrafted), false,
    "a retracted reframe leaves the ask as it was");
});

test("W1-T14312 criterion 2: approve never drafts a proposal that is ratified, declined, retired, improvement-bound, lifecycle or skill", async () => {
  const f = root();
  try {
    seed(f.state, [operatorOnly]);
    appendFileSync(f.ledger, JSON.stringify({ run_id: "PANEL-1", task_id: operatorOnly.id, step: "panel.proposal_declined", origin: "t", reason: "no" }) + "\n");
    const plan = join(f.config.root, "tasks.yaml");
    writeFileSync(plan, "[]\n");
    const batches: Proposal[][] = [];
    const { gateway, calls } = gatewayCalls();
    const { value } = await quietly(() => approveCommand([operatorOnly.id], { config: f.config, gateway, planPath: plan, draftBatch: fakeDraftBatch(batches) }));
    assert.notEqual(value, 0);
    assert.deepEqual(batches, [], "a declined proposal is never drafted by approve");
    assert.deepEqual(calls, []);
  } finally {
    f.cleanup();
  }
  const undrafted = { proposalId: "x", state: "not_ready" as const, reasons: [{ predicate: "drafted" as const, detail: "not-drafted" }] };
  assert.equal(needsDraftBeforeApprove(operatorOnly, undrafted), true);
  for (const state of ["declined", "ratified", "retired", "deferred_with_trigger", "drafting", "ready"] as const) {
    assert.equal(needsDraftBeforeApprove(operatorOnly, { ...undrafted, state }), false, state);
  }
  assert.equal(needsDraftBeforeApprove(operatorOnly, { ...undrafted, reasons: [] }), false);
  assert.equal(needsDraftBeforeApprove(operatorOnly, { ...undrafted, reasons: [{ predicate: "lint_clean", detail: "draft-unclean" }] }), false);
  assert.equal(needsDraftBeforeApprove({ ...operatorOnly, id: "improvement:x" }, undrafted), false);
  assert.equal(needsDraftBeforeApprove({ ...operatorOnly, improvement: {} as never }, undrafted), false);
  assert.equal(needsDraftBeforeApprove({ ...operatorOnly, skillFile: { path: "a", content: "b" } as never }, undrafted), false);
  assert.equal(needsDraftBeforeApprove({ ...operatorOnly, lifecycleAction: {} as never }, undrafted), false);
});

test("W1-T14312 criterion 3: a proposal the daemon ratifies itself drafts as on origin/main, and approve does not draft it", async () => {
  // Selection: the same due set with and without the opt-in, and through the production host.
  assert.deepEqual(due([selfRatified], { leaveOutOperatorOnly: true }), due([selfRatified]));
  assert.deepEqual(await pollDaemonRung([selfRatified], "daemon"), await pollDaemonRung([selfRatified], "direct"));
  assert.deepEqual(await pollDaemonRung([selfRatified], "daemon"), [selfRatified.id]);
  // Approve: an undrafted self-ratified proposal is refused as ever, without a draft.
  const f = root();
  try {
    seed(f.state, [selfRatified]);
    const plan = join(f.config.root, "tasks.yaml");
    writeFileSync(plan, "[]\n");
    const batches: Proposal[][] = [];
    const { gateway, calls } = gatewayCalls();
    const { value } = await quietly(() => approveCommand([selfRatified.id], { config: f.config, gateway, planPath: plan, draftBatch: fakeDraftBatch(batches) }));
    assert.notEqual(value, 0);
    assert.deepEqual(batches, []);
    assert.deepEqual(calls, []);
  } finally {
    f.cleanup();
  }
});
