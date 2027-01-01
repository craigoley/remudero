import assert from "node:assert/strict";
import { test } from "node:test";

import {
  anchorFingerprint, approveProposal, classifyProposal, draftRefusalReason, draftsDueOnDaemon,
  inboxDraftExampleFragmentYaml, inboxDraftPrompt, type Proposal, type RatifyGateway,
} from "#src/lib/inbox.js";
import { parseTasksFromYaml, type Plan } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const DEP = "W1-T10388";
const proposal: Proposal = {
  id: "followup:work-fix-dispatch-W1-T14600-1795499521990-e76f:2026-11-24T06:02:41.146Z:0",
  summary: "follow-up harvest [build]: tighten the selector guard",
  evidenceAnchors: [],
};
const draft = {
  proposalId: proposal.id,
  fragmentYaml: inboxDraftExampleFragmentYaml().replace("depends_on: []", `depends_on: [${DEP}]`),
  stampLine: "tighten the selector guard",
  anchorFingerprint: anchorFingerprint([]),
};
const catalogTasks = parseTasksFromYaml(inboxDraftExampleFragmentYaml().replace("id: NEW-1", `id: ${DEP}`), "ops catalog");
const publicPlan: Plan = { tasks: [], byId: new Map() };
const combined = { tasks: catalogTasks, byId: new Map(catalogTasks.map(task => [task.id, task])) };
const gateway: RatifyGateway = {
  createRatificationBranch: () => "ratify/followup",
  openPlanPr: () => "https://github.com/example/project/pull/1",
};

function classify(p: Proposal, candidate = draft, plan = publicPlan, merged = false) {
  return classifyProposal(p, candidate, {
    plan, isMerged: () => merged, grepAnchorTrue: () => true, isRatified: () => false, openProposalIds: new Set(),
  });
}

test("W1-T20516: ratify.approve_refused no longer recurs", (t) => {
  const ledger = writeLedger([], { scope: t });
  assert.equal(classify(proposal, draft, combined, true).state, "ready", "the board can see the merged task");
  assert.equal(approveProposal(classify(proposal), gateway, { ledgerPath: ledger.path, runId: "APPROVE-test" }).ok, false);

  const [row] = readLedgerLines(ledger.path);
  assert.ok(row);
  const reason = draftRefusalReason(row, false);
  assert.ok(reason, "the fleet's refusal consumer routes the receipt back to drafting");
  const returned: Proposal = { ...proposal, filingRefusal: { draft: "0123456789abcdef", reason, fragmentYaml: draft.fragmentYaml } };
  assert.deepEqual(draftsDueOnDaemon([returned], { [proposal.id]: draft }, {}, 0).map(p => p.id), [proposal.id]);
  assert.match(inboxDraftPrompt(returned, combined, "redraft"), /Keep dependencies that the work still requires/);

  assert.equal(classify(returned, draft, combined, true).state, "not_ready", "the board stops offering the rejected draft");

  const corrected = { ...draft, fragmentYaml: draft.fragmentYaml.replace(`depends_on: [${DEP}]`, `depends_on: []\n  plan_refs: [${DEP}]`) };
  assert.equal(approveProposal(classify(returned, corrected), gateway, { ledgerPath: ledger.path, runId: "APPROVE-redraft" }).ok, true);
  assert.equal(readLedgerLines(ledger.path).filter(line => line.step === "ratify.approve_refused").length, 1);
});

test("W1-T20516: the symptom is still recorded when its failure occurs", (t) => {
  const ledger = writeLedger([], { scope: t });
  const noFiling = {
    createRatificationBranch: () => assert.fail("a refused draft must not file"),
    openPlanPr: () => assert.fail("a refused draft must not open a PR"),
  };
  for (const [plan, diagnostic] of [[publicPlan, "[draft-dependency-missing]"], [combined, "[deps_merged]"]] as const) {
    const result = approveProposal(classify(proposal, draft, plan), noFiling, { ledgerPath: ledger.path, runId: diagnostic });
    assert.ok(!result.ok);
    assert.ok(result.refusal.includes("[deps_merged]"));
    assert.ok(result.refusal.includes(diagnostic));
    const row = readLedgerLines(ledger.path).find(row => row.run_id === diagnostic);
    assert.ok(row, "approval wrote a ledger receipt");
    assert.equal(row.step, "ratify.approve_refused");
    assert.equal(row.state, "not_ready");
    assert.equal(row.reason, result.refusal);
    assert.equal(draftRefusalReason(row, false), plan === publicPlan ? result.refusal : undefined);
  }
});
