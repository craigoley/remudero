import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutRepoFacts } from "#src/lib/inbox.js";
import type { AcceptanceCriterion, Task } from "#src/lib/plan.js";
import { lintTask, promoteIntroducedPlanOnlyDiagnostics, type LintOpts } from "#src/lib/task-linter.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CHECK = "proof-existing-test-file";
const EXISTING = "test/proof-grammar.test.ts";
const NEW = "test/ci/gates/a-file-the-whole-file-proof-fixture-will-create.test.ts";
const facts = checkoutRepoFacts(REPO_ROOT);
const BASE: LintOpts = { pathExistsAtBase: facts.pathExistsAtBase, moduleExists: facts.moduleExists };

function task(proof = `unit test: ${EXISTING}`, extra: Partial<AcceptanceCriterion> & { kind?: string } = {}): Task {
  return {
    id: "W1-T20698", title: "a whole-file proof names a new test file", repo: "remudero", depends_on: [],
    type: "implement", verify: "auto", risk: "low", status: "queued", attempts: 0, origin: "architect",
    files: ["src/lib/proof-grammar.ts", EXISTING],
    acceptance: [{ claim: "the new behavior is proved", proof, ...extra }],
  };
}

const findings = (value: Task, opts: LintOpts = BASE) => lintTask(value, opts).violations.filter((v) => v.check === CHECK);

test("W1-T20698 criterion 1: a whole-file proof on a file main has is refused at filing", () => {
  assert.equal(facts.pathExistsAtBase!(EXISTING), true, "the production checkout reader sees the existing test at base");
  const value = task();
  const raw = lintTask(value, BASE).violations;
  const found = raw.filter((v) => v.check === CHECK);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.severity, "warn", "ordinary lint remains advisory");
  assert.ok(found[0]!.message.includes(EXISTING));
  assert.ok(found[0]!.message.includes("unit test: W1-T20698 criterion 1"));
  for (const [base, newlyAdded] of [[undefined, true], [lintTask(task("unit test: W1-T20698 criterion 1"), BASE).violations, false]] as const) {
    const filed = promoteIntroducedPlanOnlyDiagnostics(raw, base, newlyAdded);
    assert.equal(filed.find((v) => v.check === CHECK)?.severity, "block", "new and amended filings refuse the proof");
  }
  const inherited = lintTask(value, { moduleExists: facts.moduleExists }).violations;
  assert.equal(promoteIntroducedPlanOnlyDiagnostics(raw, inherited, false).find((v) => v.check === CHECK)?.severity, "warn");
  assert.deepEqual(findings(task("unit test: W1-T20698 criterion 1")), []);
  assert.equal(findings(value, { moduleExists: facts.moduleExists }).length, 1, "the base lint fallback sees the same finding");
  const encoded = `unit test file: encoded:${Buffer.from(EXISTING).toString("base64url")}`;
  assert.equal(findings(task(encoded)).length, 1);
});

// Guard: criterion 3 is expected to pass at the merge base because the allowance predates the change.
test("W1-T20781 criterion 2: criterion 3 whole-file proof remains allowed (guard: W1-T20698 criterion 3: a whole-file proof for a new file passes)", () => {
  assert.equal(facts.pathExistsAtBase!(NEW), false);
  for (const opts of [BASE, {}, { moduleExists: facts.moduleExists }, { pathExistsAtBase: () => false, moduleExists: () => true }]) {
    const value = task(`unit test: ${NEW}`);
    value.files = ["src/lib/proof-grammar.ts", NEW];
    const filed = promoteIntroducedPlanOnlyDiagnostics(lintTask(value, opts).violations, undefined, true);
    assert.deepEqual(filed.filter((v) => v.severity === "block"), []);
  }
  assert.deepEqual(findings(task(), {}), [], "an unavailable repository reader has no opinion");
  assert.deepEqual(findings({ ...task(), acceptance: undefined }), []);
});

test("W1-T20698 criterion 4: a guard may name a whole file main has", () => {
  assert.equal(findings(task()).length, 1, "positive control: the same proof without a guard is reported");
  for (const extra of [{ kind: "guard" }, { satisfied_by: "#123" }]) {
    const value = task(undefined, extra);
    value.acceptance!.push({ claim: "new behavior has its own proof", proof: "unit test: W1-T20698 criterion 2" });
    const filed = promoteIntroducedPlanOnlyDiagnostics(lintTask(value, BASE).violations, undefined, true);
    assert.deepEqual(filed.filter((v) => v.severity === "block"), []);
  }
});
