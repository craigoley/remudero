/**
 * W1-T14312: a proposal the daemon will not ratify itself (its ratify route needs the operator) stays classified but
 * undrafted until the operator approves or reframes it. A proposal the daemon ratifies itself drafts as ever.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { draftsDueOnDaemon, parseDraftCache, parseProposalRegistry, type DraftLaneIdentity, type Proposal, type RatifyGateway } from "#src/lib/inbox.js";
import { fleetExecutionEligible } from "#src/lib/inbox-owner.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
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

/** A seam that stands in for the Architect spawn: it writes the clean draft the real batch would commit. */
function fakeDraftBatch(state: string, calls: Proposal[][]) {
  return async (batch: Proposal[]) => {
    calls.push(batch);
    const drafts = Object.fromEntries(batch.map(p => [p.id, { proposalId: p.id, fragmentYaml: FRAGMENT, stampLine: `- ${p.id} (plan) — RATIFIED -> W1-T14312-FIXTURE.`, anchorFingerprint: "" }]));
    writeFileSync(join(state, "inbox-drafts.json"), JSON.stringify(drafts));
    return [];
  };
}

function gatewayCalls(): { gateway: RatifyGateway; calls: string[] } {
  const calls: string[] = [];
  return { calls, gateway: {
    createRatificationBranch: () => (calls.push("branch"), "run-fake"),
    openPlanPr: () => (calls.push("pr"), "https://github.com/craigoley/remudero/pull/999999"),
  } };
}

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
      () => quietly(() => approveCommand([operatorOnly.id], { config: f.config, gateway, planPath: plan, draftBatch: fakeDraftBatch(f.state, batches) })),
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

test("W1-T14312 criterion 2: approve never drafts a proposal that is ratified, declined, retired, improvement-bound, lifecycle or skill", async () => {
  const f = root();
  try {
    seed(f.state, [operatorOnly]);
    appendFileSync(f.ledger, JSON.stringify({ run_id: "PANEL-1", task_id: operatorOnly.id, step: "panel.proposal_declined", origin: "t", reason: "no" }) + "\n");
    const plan = join(f.config.root, "tasks.yaml");
    writeFileSync(plan, "[]\n");
    const batches: Proposal[][] = [];
    const { gateway, calls } = gatewayCalls();
    const { value } = await quietly(() => approveCommand([operatorOnly.id], { config: f.config, gateway, planPath: plan, draftBatch: fakeDraftBatch(f.state, batches) }));
    assert.notEqual(value, 0);
    assert.deepEqual(batches, [], "a declined proposal is never drafted by approve");
    assert.deepEqual(calls, []);
  } finally {
    f.cleanup();
  }
  const undrafted = { proposalId: "x", state: "not_ready" as const, reasons: [{ predicate: "drafted" as const, detail: "not-drafted" }] };
  assert.equal(needsDraftBeforeApprove(operatorOnly, undrafted), true);
  assert.equal(needsDraftBeforeApprove(operatorOnly, { ...undrafted, state: "declined" as never }), false);
  assert.equal(needsDraftBeforeApprove(operatorOnly, { ...undrafted, reasons: [{ predicate: "lint_clean", detail: "draft-unclean" }] }), false);
  assert.equal(needsDraftBeforeApprove({ ...operatorOnly, id: "improvement:x" }, undrafted), false);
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
    const { value } = await quietly(() => approveCommand([selfRatified.id], { config: f.config, gateway, planPath: plan, draftBatch: fakeDraftBatch(f.state, batches) }));
    assert.notEqual(value, 0);
    assert.deepEqual(batches, []);
    assert.deepEqual(calls, []);
  } finally {
    f.cleanup();
  }
});
