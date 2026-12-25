import assert from "node:assert/strict";
import test from "node:test";

import type { AcceptanceCriterion, Task } from "#src/lib/plan.js";
import { lintTask, promoteIntroducedPlanOnlyDiagnostics, proofTestOnlyDiscriminationViolations } from "#src/lib/task-linter.js";

// OBSERVED on W1-T18841, #23969, 2026-12-25: a tests-only record whose three criteria were all `kind: guard` unit tests.
// Each proof passed on the branch and on main, so the review counted 0 proofs executed and held its own pass.

const FILE = "test/plan/pin-how-an-absent-public-task-record-still-delivers-its-criteria.test.ts";
const CHECK = "proof-test-only-discrimination";
const guard = (proof: string): AcceptanceCriterion => ({ claim: `invariant: ${proof}`, proof, kind: "guard" }) as AcceptanceCriterion;
const GUARDS = [
  guard("unit test: W1-T18841 criterion 1: an absent public task record delivers its acceptance criteria inline"),
  guard("unit test: W1-T18841 criterion 2: a present task record renders as a pointer to its path"),
  guard("unit test: W1-T18841 criterion 3: an unlocated record's notice names its task id"),
];
const filed = (acceptance: AcceptanceCriterion[], files = [FILE]): Task => ({
  id: "W1-T18841", title: "Pin how an absent public task record still delivers its criteria", repo: "remudero", depends_on: [],
  type: "implement", verify: "auto", risk: "low", status: "queued", attempts: 0, origin: "architect", files, acceptance,
});

test("W1-T18909 criterion 1: a new tests-only record of only unit test guards is refused", () => {
  const found = lintTask(filed(GUARDS)).violations.filter((v) => v.check === CHECK);
  assert.equal(found.length, 1);
  assert.match(found[0]!.message, /every criterion is a `kind: guard` `unit test:` proof/);
  assert.match(found[0]!.message, /Add a `grep:` criterion/);
  assert.equal(promoteIntroducedPlanOnlyDiagnostics(found, undefined, true)[0]!.severity, "block");
  assert.equal(promoteIntroducedPlanOnlyDiagnostics(found, found, false)[0]!.severity, "warn", "a record already on main stays a warning");
});

test("W1-T18909 criterion 2: a record with one proof that can fail on main, or with source files, is not refused", () => {
  const grep = `grep: W1-T18841 criterion 1: an absent public task record in ${FILE}`;
  for (const task of [
    filed([{ claim: "the new file pins the behaviour", proof: grep }, ...GUARDS]),
    filed([...GUARDS, guard(grep)]),
    filed(GUARDS, ["src/lib/task-record-context.ts", FILE]),
    filed([]),
  ]) assert.deepEqual(proofTestOnlyDiscriminationViolations(task), []);
});
