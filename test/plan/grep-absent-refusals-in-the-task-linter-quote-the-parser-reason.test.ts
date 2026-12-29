import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "#src/lib/plan.js";
import { explainGrepProofRefusal, parseWhitelistedProof } from "#src/lib/review.js";
import { proofDialectViolations, proofResolvabilityViolations } from "#src/lib/task-linter.js";

const absenceProof = "grep-absent: removedSymbol in src/lib/task-linter.ts";
const countedProof = `${absenceProof} >= 2`;

function taskWith(proof: string): Task {
  return {
    id: "W1-T19143",
    title: "Check grep-absent proof diagnostics",
    repo: "remudero",
    depends_on: [],
    type: "implement",
    verify: "auto",
    risk: "low",
    status: "queued",
    attempts: 0,
    origin: "architect",
    files: ["src/lib/task-linter.ts"],
    acceptance: [{ claim: "The removed symbol is absent", proof }],
  };
}

test("W1-T19143 criterion 1: a grep-absent proof with a minimum is refused naming the conflict, not the in-path clause", () => {
  const violations = proofDialectViolations(taskWith(countedProof));
  assert.equal(violations.length, 1);
  assert.match(violations[0]!.message, /`>= N` minimum is a presence claim/);
  assert.doesNotMatch(violations[0]!.message, /needs an explicit `in <path>` clause/);
});

test("W1-T19143 criterion 2: the resolvability refusal of a grep-absent minimum quotes the same conflict", () => {
  const reason = explainGrepProofRefusal(countedProof);
  assert.ok(reason);
  const violations = proofResolvabilityViolations(taskWith(countedProof));
  assert.equal(violations.length, 1);
  assert.equal(violations[0]!.check, "proof-resolvability");
  assert.ok(violations[0]!.message.includes(reason), violations[0]!.message);
});

test("W1-T19143 criterion 3: a grep-absent proof the parser refuses is still one proof-dialect block naming grep-absent", () => {
  for (const proof of [
    "grep-absent: removedSymbol",
    "grep-absent: removedSymbol\nin src/lib/task-linter.ts",
  ]) {
    assert.equal(parseWhitelistedProof(proof), null);
    const violations = proofDialectViolations(taskWith(proof));
    assert.equal(violations.length, 1);
    assert.equal(violations[0]!.check, "proof-dialect");
    assert.equal(violations[0]!.severity, "block");
    assert.match(violations[0]!.message, /grep-absent/);
  }
});

test("W1-T19143 criterion 4: a grep-absent proof with an in-path clause and no minimum raises no violation", () => {
  const task = taskWith(absenceProof);
  assert.deepEqual(proofDialectViolations(task), []);
  assert.deepEqual(proofResolvabilityViolations(task), []);
});
