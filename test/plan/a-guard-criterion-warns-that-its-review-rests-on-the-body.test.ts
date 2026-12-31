import assert from "node:assert/strict";
import { test } from "node:test";
import { lintTask, proofBaseDiscriminationViolations, proofGrepAlreadyTrueViolations,
  proofGrepCommentOnlyViolations, proofTestOnlyDiscriminationViolations } from "#src/lib/task-linter.js";
import type { Task, AcceptanceCriterion } from "#src/lib/plan.js";

const guard: AcceptanceCriterion & { kind?: string } = { claim: "existing behavior stays available", proof: "grep: kept behavior in src/a.ts", kind: "guard" };
const change: AcceptanceCriterion = { claim: "new behavior works", proof: "grep: added behavior in src/a.ts" };
const task = (acceptance: AcceptanceCriterion[]): Task => ({
  id: "W1-T14168", title: "warn about guard review", repo: "remudero", type: "implement",
  status: "queued", verify: "auto", risk: "low", attempts: 0, depends_on: [],
  origin: "human", files: ["src/a.ts"], acceptance,
} as Task);
const warnings = (t: Task) => lintTask(t).violations.filter((v) => v.check === "guard-review-rests-on-body");

test("W1-T14168 criterion 1: each guard warning names its claim, proof and review instructions", () => {
  const second = { ...guard, claim: "another behavior stays", proof: "unit test: preservation" };
  const got = warnings(task([change, guard, second]));
  assert.equal(got.length, 2);
  for (const [i, criterion] of [guard, second].entries()) {
    const message = got[i]!.message;
    assert.ok(message.includes(`criterion ${i + 2}`));
    assert.ok(message.includes(criterion.claim));
    assert.ok(message.includes(criterion.proof!));
    assert.match(message, /reviewer re-runs its proof at the merge base/);
    assert.match(message, /passes by design/);
    assert.match(message, /PR body's keyword floor/);
    assert.match(message, /state the claim and name its proof/);
    assert.match(message, /in the PR body before the first review/);
  }
});

test("W1-T14168 criterion 2: warnings remain advisory and guard exemptions still hold", () => {
  assert.deepEqual(warnings(task([change])), []);
  assert.deepEqual(warnings(task([])), []);
  const t = task([change, guard]);
  assert.equal(warnings(t)[0]!.severity, "warn");
  assert.equal(lintTask(t).ok, true);
  const grepOpts = { baseAcceptance: [], readGrepProofFile: () => "// kept behavior\n// added behavior\n" };
  const unguarded = { ...guard, kind: undefined };
  for (const rule of [proofGrepAlreadyTrueViolations, proofGrepCommentOnlyViolations]) {
    assert.equal(rule(task([guard]), grepOpts).length, 0);
    assert.equal(rule(task([unguarded]), grepOpts).length, 1);
  }
  const unitGuard = { ...guard, proof: "unit test: test/a.test.ts" };
  const unitUnguarded = { ...unitGuard, kind: undefined };
  assert.deepEqual(proofBaseDiscriminationViolations(task([unitGuard]), { pathExistsAtBase: () => true }), []);
  assert.equal(proofBaseDiscriminationViolations(task([unitUnguarded]), { pathExistsAtBase: () => true }).length, 1);
  const testsOnly = { ...task([unitGuard, change]), files: ["test/a.test.ts"] };
  assert.deepEqual(proofTestOnlyDiscriminationViolations(testsOnly), []);
  assert.equal(proofTestOnlyDiscriminationViolations({ ...testsOnly, acceptance: [unitUnguarded, { ...change, proof: "unit test: test/b.test.ts" }] }).length, 1);
});
