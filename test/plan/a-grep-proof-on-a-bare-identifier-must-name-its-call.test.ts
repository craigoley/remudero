import assert from "node:assert/strict";
import { test } from "node:test";

import type { AcceptanceCriterion, Task } from "#src/lib/plan.js";
import { lintTask } from "#src/lib/task-linter.js";

const target = "src/lib/review-replay-sample.ts";
const check = "grep-proof-bare-identifier";

function criterion(pattern: string, claim = "The replay sample uses the ledger reader"): AcceptanceCriterion {
  return { claim, proof: `grep: ${pattern} in ${target}` };
}

function guardCriterion(pattern: string): AcceptanceCriterion {
  // `kind` is a plan-file field the linter reads through a cast; AcceptanceCriterion does not type it.
  const guarded = { ...criterion(pattern), kind: "guard" };
  return guarded;
}

function task(acceptance: AcceptanceCriterion[]): Task {
  return {
    id: "W1-T16037", title: "Use the ledger reader in replay sampling", repo: "remudero", depends_on: [],
    type: "implement", verify: "auto", risk: "medium", status: "queued", attempts: 0, origin: "architect",
    files: [target], acceptance,
  };
}

test("W1-T16037 criterion 1: a new bare grep identifier blocks lint and names the call form", () => {
  for (const identifier of ["ledgerRowsFor", "$readRows2", "_readRows2"]) {
    const proof = criterion(identifier);
    const result = lintTask(task([proof]), { baseAcceptance: [] });
    const findings = result.violations.filter((finding) => finding.check === check);
    assert.equal(findings.length, 1, proof.proof);
    assert.equal(findings[0]!.severity, "block");
    assert.ok(findings[0]!.message.includes(proof.proof));
    assert.ok(findings[0]!.message.includes(`${identifier}(`));
    assert.match(findings[0]!.message, /word-bounded pattern/);
    assert.equal(result.ok, false);
  }
});

test("W1-T16037 criterion 2: lint preserves other grep patterns and unchanged proofs", () => {
  const patterns = ["ledgerRowsFor(", "export function", "W1-T1 criterion 1", "\\<ledgerRowsFor\\>", "name-with-dashes", "1row"];
  const otherProofs = patterns.map((pattern, i) => criterion(pattern, `Evidence for behavior ${i + 1}`));
  const inherited = criterion("inheritedReader", "The existing reader stays available");
  const changed = criterion("ledgerRowsFor");
  const baseAcceptance = [criterion("ledgerRowsFor("), { ...inherited }];

  const findings = lintTask(task([...otherProofs, inherited, changed]), { baseAcceptance })
    .violations.filter((finding) => finding.check === check);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes(changed.proof));

  assert.equal(lintTask(task([...otherProofs, inherited]), { baseAcceptance }).ok, true);
  assert.equal(lintTask(task([inherited])).ok, true);
});

test("W1-T16037 criterion 3: a new or changed guard grep proof is judged like any other", () => {
  const bare = guardCriterion("relint_real_child_fixture_discriminates_head");
  const added = lintTask(task([bare]), { baseAcceptance: [] }).violations.filter((finding) => finding.check === check);
  assert.equal(added.length, 1, "a new guard with a bare identifier is refused");
  assert.ok(added[0]!.message.includes(bare.proof));

  const changed = lintTask(task([bare]), { baseAcceptance: [guardCriterion("relint_real_child_fixture_discriminates_head(")] })
    .violations.filter((finding) => finding.check === check);
  assert.equal(changed.length, 1, "a guard whose proof changed to a bare identifier is refused");

  for (const pattern of ["const relint_real_child_fixture_discriminates_head", "relint_real_child_fixture_discriminates_head("]) {
    const result = lintTask(task([guardCriterion(pattern)]), { baseAcceptance: [] });
    assert.equal(result.violations.some((finding) => finding.check === check), false, pattern);
  }
  const inherited = guardCriterion("inheritedReader");
  assert.equal(lintTask(task([inherited]), { baseAcceptance: [{ ...inherited }] }).violations.some((finding) => finding.check === check), false);
});
