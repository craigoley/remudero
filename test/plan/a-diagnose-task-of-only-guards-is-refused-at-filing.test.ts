import assert from "node:assert/strict";
import test from "node:test";

import type { AcceptanceCriterion, Task } from "#src/lib/plan.js";
import { lintTask, promoteIntroducedPlanOnlyDiagnostics } from "#src/lib/task-linter.js";

// OBSERVED on W1-T19695, #25343, 2026-12-29: a diagnose record whose two criteria were both guards. Each proof passed on
// the branch and on main, so the review counted 0 proofs executed and held its own pass until the record gained a third.

const CHECK = "guards-only";
const SOURCE = "src/lib/ledger-read.ts";
const FILE = "test/ledger/name-the-booking-that-fires-before-any-stop-counting-check.test.ts";
const guard = (name: string): AcceptanceCriterion =>
  ({ claim: `invariant:${name}`, proof: `unit test: ${name} holds`, kind: "guard" }) as AcceptanceCriterion;
const GUARDS = [guard("the-booking-is-named"), guard("the-count-is-unchanged")];
const filed = (type: Task["type"], acceptance: AcceptanceCriterion[], files = [SOURCE, FILE]): Task => ({
  id: "W1-T19695", title: "Name the booking that fires before any stop-counting check", repo: "remudero", depends_on: [],
  type, verify: "auto", risk: "low", status: "queued", attempts: 0, origin: "architect", files, acceptance,
});
const guardsOnly = (task: Task) => lintTask(task).violations.filter((v) => v.check === CHECK);

test("W1-T19879 criterion 1: a new diagnose record of only guards is refused", () => {
  const found = guardsOnly(filed("diagnose", GUARDS));
  assert.equal(found.length, 1);
  assert.match(found[0]!.message, /task W1-T19695: every judged criterion is `kind: guard`/);
  assert.match(found[0]!.message, /with a proof that fails on main/);
  assert.equal(promoteIntroducedPlanOnlyDiagnostics(found, undefined, true)[0]!.severity, "block");
  assert.equal(promoteIntroducedPlanOnlyDiagnostics(found, found, false)[0]!.severity, "warn", "a record already on main stays a warning");
});

test("W1-T19879 criterion 2: a diagnose record that can discriminate and a recon record are not refused", () => {
  const finding: AcceptanceCriterion = { claim: "the finding is on record", proof: `grep: NAMED BOOKING in ${FILE}` };
  assert.deepEqual(guardsOnly(filed("diagnose", [...GUARDS, finding])), []);
  assert.deepEqual(guardsOnly(filed("recon", GUARDS)), []);
});
