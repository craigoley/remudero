import assert from "node:assert/strict";
import { test } from "node:test";

import { requestProofAmendment, type ProofAmendmentProposalEntry, type ProofAmendmentRequest, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";

const TASK = "W1-T20799-FIXTURE";
const CLAIM = "the repaired behaviour is proven";
const OLD_PROOF = "unit test: test/old-proof.test.ts";
const NEW_PROOF = "grep: repairedBehaviour( in src/repaired.ts";
const SHARD_PATH = "plan/tasks.d/W1-T20799-FIXTURE.yaml";

function request(guard: boolean): ProofAmendmentRequest {
  const entry: ProofAmendmentProposalEntry = { claim: guard ? `invariant: ${CLAIM}` : CLAIM, oldProof: OLD_PROOF, newProof: NEW_PROOF, ...(guard ? { guard: true } : {}) };
  return {
    taskId: TASK,
    prNumber: 20799,
    prUrl: "https://github.com/acme/remudero/pull/20799",
    pr: {
      isOpen: true,
      planOnly: false,
      taskId: TASK,
      reviewState: "success",
      capped: true,
      criteria: [{ claim: entry.claim, proof: OLD_PROOF, met: true }],
    },
    evidence: { proofs: [{ claim: entry.claim, proof: OLD_PROOF, proofExec: "executed_stale" }] },
    proposal: [entry],
    headSha: "head-sha",
    currentHeadSha: "head-sha",
    headCwd: "/head",
    baseCwd: "/base",
    execAtHead: () => "pass",
    execAtBase: () => "fail",
  };
}

function render(guard: boolean) {
  const shard = [
    `- id: ${TASK}`,
    "  acceptance:",
    `    - claim: \"${guard ? `invariant: ${CLAIM}` : CLAIM}\"`,
    `      proof: \"${OLD_PROOF}\"`,
    "",
  ].join("\n");
  let commitMessage = "";
  let title = "";
  let body = "";
  let writtenShard = "";
  const deps: ProofAmendmentWritePorts = {
    repoDir: "/repo",
    findShard: () => ({ path: SHARD_PATH, text: shard }),
    worktreeAdd: () => {},
    worktreeRemove: () => {},
    writeFile: (_path, text) => { writtenShard = text; },
    gitAdd: () => {},
    gitCommit: (_path, message) => { commitMessage = message; return "commit-sha"; },
    gitPush: () => {},
    probeExisting: () => undefined,
    createPr: (options) => {
      title = options.title;
      body = options.body;
      return { prUrl: "https://github.com/acme/remudero/pull/20800", prNumber: 20800 };
    },
    worktreePathFor: () => "/worktree",
    lookupIdentity: () => undefined,
    recordIdentity: () => {},
    updateBranch: () => ({ ok: true }),
  };
  assert.equal(requestProofAmendment(request(guard), deps).kind, "created");
  return { commitMessage, title, body, writtenShard };
}

test("W1-T20799 criterion 2: non-guard amendment text remains the repair text", () => {
  const rendered = render(false);
  assert.equal(rendered.commitMessage,
    `fix(plan): repair 1 stale proof(s) discriminated by #20799\n\n${TASK}'s shard declared a proof that reads MET without discriminating #20799's implementation head from its merge base. A validated replacement, executed at both revisions by the parent (never the implementation worker), now passes at the head and fails at the base. This changes proof scalars only.`);
  assert.equal(rendered.title, `fix(plan): repair ${TASK}'s stale proof(s) discriminated by #20799`);
  assert.equal(rendered.body,
    `AUTOMATED PROOF AMENDMENT (W1-T3434): #20799 (\`Remudero-Task: ${TASK}\`) read CAPPED — every criterion was met, but 1 proof(s) below passed identically at the implementation head and its merge base, so they discriminated nothing. Each replacement was executed by this parent process (never the implementation worker) at both revisions and passes only at the head. This PR changes ${SHARD_PATH}'s \`proof:\` scalars only; it never touches \`claim:\`, the PR body of #20799, or its implementation branch.\n\nAcceptance:\n- ${TASK}'s \"${CLAIM}\" proof now discriminates #20799 | ${NEW_PROOF}`);
  assert.doesNotMatch(rendered.body, /line-count/);
});

test("W1-T20799 criterion 3: guard amendment text includes its shard line-count proof", () => {
  const rendered = render(true);
  assert.equal(rendered.commitMessage,
    `fix(plan): amend stale proofs for #20799\n\nUpdate ${TASK}'s proof scalars and mark the proposed invariant criteria as regression guards.`);
  assert.equal(rendered.title, `fix(plan): amend ${TASK}'s stale proofs for #20799`);
  assert.equal(rendered.body,
    `AUTOMATED PROOF AMENDMENT (W1-T3434): this PR amends stale proofs in ${SHARD_PATH} for #20799 (\`Remudero-Task: ${TASK}\`). The parent validated each replacement at the implementation head and merge base. The proposed invariant guards can pass at both revisions.\n\nAcceptance:\n- ${TASK}'s plan shard records the proof amendment | file state: line-count 1 bICAgICAga2luZDogZ3VhcmQ in ${SHARD_PATH}`);
  assert.match(rendered.writtenShard, /kind: guard/);
});

test("guard-amendment-rendering-contract: non-guard body omits guard-only shard proof", () => {
  assert.doesNotMatch(render(false).body, /line-count|kind: guard/);
});
