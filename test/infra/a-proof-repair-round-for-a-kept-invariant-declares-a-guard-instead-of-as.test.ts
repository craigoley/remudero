import assert from "node:assert/strict";
import { test } from "node:test";

import { parseProofAmendmentProposal } from "#src/lib/proof-amendment.js";
import { proofRepairPromptLines } from "#test/helpers/run-task-test.js";

const STAGEABLE = ["test/views.test.ts"];
const PROOF = "unit test: kept rows stay";

const row = (claim: string) => ({ claim, proof: PROOF, proofExec: "executed_stale" as const });
const render = (...claims: string[]) => proofRepairPromptLines({ proofs: claims.map(row), stageable: STAGEABLE });

test("W1-T20762 criterion 1: an invariant proof red at the merge base is routed to a declared guard, not to a new-state test", () => {
  const claim = "invariant:rows-kept — open rows stay";
  const prompt = render(claim, "the new field is recorded").join("\n");
  assert.ok(prompt.includes(`THIS OVERRIDES the goal and repair lines above for: ${JSON.stringify(claim)}.`));
  assert.match(prompt, /regression guard that passes at the merge base by design/);
  assert.match(prompt, /Make NO test edit that asserts new state for it/);
  assert.match(prompt, /end your report with a PROOF_AMENDMENT: entry/);
  // The shape the prompt asks for is the one the amendment parser reads as a guard.
  const report = ["PROOF_AMENDMENT:", `1. claim: ${claim}`, `old_proof: ${PROOF}`, `new_proof: ${PROOF}`, "kind: guard"];
  assert.equal(parseProofAmendmentProposal(report.join("\n"))[0]?.guard, true);
});

test("W1-T20762 criterion 2: the repair prompt names the kind guard line for an invariant claim", () => {
  const prompt = render("invariant:rows-kept — open rows stay").join("\n");
  assert.match(prompt, /`invariant:`: a PROOF_AMENDMENT entry may carry a `kind: guard` line/);
  assert.match(prompt, /put a `kind: guard` line directly under its new_proof line/);
});

test("W1-T20762 criterion 3: a red proof whose claim is not an invariant gets the same repair prompt as before", () => {
  assert.deepEqual(render("the new field is recorded"), [
    "",
    "PROOF-REPAIR ROUND (W1-T5544) — this round's MODE is proof-repair. Where this block differs from the",
    "proof-discrimination paragraph above, THIS BLOCK WINS.",
    "The required proof-discrimination check is RED: the 1 proof(s) listed above pass at BOTH this PR's head and its",
    "merge base, so they cannot show this PR changed anything. The plan's proof text is authoritative and the PR body is not read.",
    "You MAY edit ONLY these test paths: test/views.test.ts. Any other path — src/, the plan, a task shard, the PR body — is refused.",
    "GOAL: every proof above must EXIST and DISCRIMINATE — pass at head, fail at the merge base. Two repairs have worked by hand:",
    "  - a `unit test:` proof names a test TITLE that does not exist: rename the test so its title carries the claim's distinctive words;",
    "  - a proof that already passes at the merge base: make a test assert the state THIS PR newly records, so it fails without the PR.",
    "Before pushing, the parent runs `rmd check-proof <proof> --base <merge-base>` for EVERY proof above in your worktree and pushes only",
    "if each now passes at head and fails at base. Otherwise the round is REFUSED (a refusal, not a strike) and nothing is pushed.",
    "If the PLAN's proof is itself wrong (it names behaviour this PR does not change), make no edit and end your report with the",
    "PROOF_AMENDMENT: block described above instead — claim and old_proof copied byte-for-byte; a parent-owned process validates it.",
  ]);
});

test("W1-T20762 criterion 4: the round header and the no-edit line still render in every round", () => {
  for (const claim of ["invariant:rows-kept — open rows stay", "the new field is recorded"]) {
    const prompt = proofRepairPromptLines({ proofs: [row(claim)], stageable: [] }).join("\n");
    assert.match(prompt, /PROOF-REPAIR ROUND \(W1-T5544\)/);
    assert.match(prompt, /make NO file edit/);
    assert.match(render(claim).join("\n"), /You MAY edit ONLY these test paths: test\/views\.test\.ts/);
  }
});
