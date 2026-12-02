import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { judgeReview, judgeReviewAsync, planOnlyDiff, unmetReviewCriteria, type ReviewEvidence } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const FILE = "test/review/the-future-filing-proof.test.ts";
const SHARD = "plan/tasks.d/W1-T900331-future-filing-proof.yaml";
const PLAN_DIFF = [
  "diff --git a/" + SHARD + " b/" + SHARD,
  "new file mode 100644", "--- /dev/null", "+++ b/" + SHARD, "@@ -0,0 +1,5 @@",
  "+- id: W1-T900331", "+  title: Future build", "+  status: queued",
  "+  files:", "+    - " + FILE,
].join("\n");
const CODE_DIFF = [
  "diff --git a/src/future-filing.ts b/src/future-filing.ts",
  "--- a/src/future-filing.ts", "+++ b/src/future-filing.ts", "@@ -1 +1 @@",
  "-old", "+new",
].join("\n");
const CRITERIA = [{
  claim: "Reconcile the stabilized production cache entries and verify transaction ordering.",
  proof: "unit test: " + FILE,
}];

test("plan-only classification reads paths with a space and metadata-only changes", () => {
  const path = "plan/future b/W1-T900331.yaml";
  const contentDiff = [
    `diff --git a/${path} b/${path}`,
    "--- /dev/null", `+++ b/${path}`, "@@ -0,0 +1 @@", "+- id: W1-T900331",
  ].join("\n");
  const modeOnlyDiff = [
    `diff --git a/${path} b/${path}`,
    "old mode 100644", "new mode 100755",
  ].join("\n");
  assert.equal(planOnlyDiff(contentDiff), true);
  assert.equal(planOnlyDiff(modeOnlyDiff), true);
  assert.equal(planOnlyDiff(modeOnlyDiff.replaceAll("plan/future b/", "src/future b/")), false);
  const quotedCodeMode = [
    String.raw`diff --git "a/src/quoted\tname.ts" "b/src/quoted\tname.ts"`,
    "old mode 100644", "new mode 100755",
  ].join("\n");
  assert.equal(planOnlyDiff([contentDiff, quotedCodeMode].join("\n")), false);
});

function reviewEvidence(t: TestContext): ReviewEvidence {
  const headCheckoutDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}plan-filing-review-`));
  t.after(() => rmSync(headCheckoutDir, { recursive: true, force: true }));
  return {
    diff: PLAN_DIFF,
    report: "Filed the task record.",
    headCheckoutDir,
    taskDeclaredFiles: [FILE],
    planLint: { ran: true, label: "fixture plan lint", checked: 1, violations: [] },
    baseTaskIdDeclarations: [],
    reservationOwnership: [],
  };
}

test("a clean filing is judged on its record while its build proof is still absent", (t) => {
  const verdict = judgeReview(CRITERIA, { ...reviewEvidence(t),
    execProof: () => { assert.fail("an absent build proof must not start on the filing head"); },
  });
  assert.equal(verdict.planOnly, true);
  assert.equal(verdict.state, "success");
  assert.equal(verdict.floorState, "success");
  assert.match(verdict.summary, /^remudero-review: PASS — plan-only PR/);
  assert.equal(verdict.criteria[0]?.proof_exec, "not_yet_built");
  assert.match(verdict.criteria[0]?.reason ?? "", /not applicable at the filing head/i);
  assert.deepEqual(unmetReviewCriteria(verdict.criteria), []);
});

test("W1-T15331 criterion 2: a plan lint refusal still supplies the filing verdict", (t) => {
  const verdict = judgeReview(CRITERIA, { ...reviewEvidence(t),
    criteriaFromTaskRecord: false,
    planLint: { ran: true, label: "fixture plan lint", checked: 1, violations: ["the task record has no allowed priority"] },
    execProof: () => "fail",
  });
  assert.equal(verdict.state, "failure");
  assert.equal(verdict.floorState, "failure");
  assert.match(verdict.summary, /^remudero-review: FAIL .*lint-plan: the task record has no allowed priority/);
  assert.match(verdict.summary, /unmet:/);
  assert.ok(verdict.summary.length <= 140);
});

test("a mixed change must still prove the work at its own head", (t) => {
  const verdict = judgeReview(CRITERIA, { ...reviewEvidence(t),
    diff: PLAN_DIFF + "\n" + CODE_DIFF, execProof: () => "fail",
  });
  assert.equal(verdict.planOnly, false);
  assert.equal(verdict.state, "failure");
  assert.equal(verdict.criteria[0]?.proof_exec, "executed_fail");
  assert.equal(unmetReviewCriteria(verdict.criteria).length, 1);
});


test("a proof that exists and fails still blocks a plan filing", (t) => {
  const evidence = reviewEvidence(t);
  const root = evidence.headCheckoutDir!;
  mkdirSync(join(root, "test", "review"), { recursive: true });
  writeFileSync(join(root, FILE), "// test fixture for the existing proof\n");
  let executions = 0;
  const verdict = judgeReview(CRITERIA, { ...evidence,
    execProof: () => { executions++; return "fail"; },
  });
  assert.ok(executions > 0);
  assert.equal(verdict.state, "failure");
  assert.equal(verdict.criteria[0]?.proof_exec, "executed_fail");
  assert.equal(unmetReviewCriteria(verdict.criteria).length, 1);
});

test("a resolved task without declared files defers its absent build proof to the build PR", (t) => {
  const evidence = reviewEvidence(t);
  const verdict = judgeReview(CRITERIA, { ...evidence,
    diff: PLAN_DIFF.split("\n").slice(0, -2).join("\n").replace("+1,5", "+1,3"),
    taskDeclaredFiles: undefined,
    criteriaFromTaskRecord: true,
    execProof: () => { assert.fail("the filing should not start an absent exact-path proof"); },
  });
  assert.equal(verdict.state, "success");
  assert.equal(verdict.criteria[0]?.notApplicableToFiling, true);
  assert.deepEqual(unmetReviewCriteria(verdict.criteria), []);
});

test("a proof supplied by the PR body retains its floor when task scope is available", (t) => {
  const verdict = judgeReview(CRITERIA, { ...reviewEvidence(t), criteriaFromTaskRecord: false });
  assert.equal(verdict.criteria[0]?.proof_exec, "not_yet_built");
  assert.notEqual(verdict.criteria[0]?.notApplicableToFiling, true);
  assert.equal(unmetReviewCriteria(verdict.criteria).length, 1);
});

test("a filing in the ops repository resolves absent build proofs against the filed repository", (t) => {
  const verdict = judgeReview(CRITERIA, {
    ...reviewEvidence(t),
    target: { owner: "craigoley", repo: "remudero-ops" },
    filingTaskRepo: "remudero",
    criteriaFromTaskRecord: true,
    execProof: () => { assert.fail("the build proof must not execute on the filing tree"); },
  });
  assert.equal(verdict.state, "success");
  assert.equal(verdict.criteria[0]?.notApplicableToFiling, true);
});

test("a cross-repository filing without files reports the plan lint refusal", (t) => {
  const verdict = judgeReview(CRITERIA, {
    ...reviewEvidence(t),
    diff: PLAN_DIFF.split("\n").slice(0, -2).join("\n").replace("+1,5", "+1,3"),
    taskDeclaredFiles: undefined,
    target: { owner: "craigoley", repo: "remudero-ops" },
    filingTaskRepo: "craigoley/remudero",
    criteriaFromTaskRecord: true,
    planLint: { ran: true, label: "fixture plan lint", checked: 1, violations: ["the task proof scope is undeclared"] },
  });
  assert.equal(verdict.state, "failure");
  assert.equal(verdict.criteria[0]?.notApplicableToFiling, true);
  assert.match(verdict.summary, /lint-plan: the task proof scope is undeclared/);
});

test("a companion note under a non-ASCII plan path is still a plan-only filing", () => {
  // git's default core.quotePath writes `plan/café/` as octal bytes inside double quotes.
  const quoted = String.raw`"a/plan/caf\303\251/note.md" "b/plan/caf\303\251/note.md"`;
  const note = [
    PLAN_DIFF,
    "diff --git " + quoted, "new file mode 100644", "--- /dev/null",
    String.raw`+++ "b/plan/caf\303\251/note.md"`, "@@ -0,0 +1 @@", "+A companion note.",
  ].join("\n");
  assert.equal(planOnlyDiff(note), true);
  // A rename from an ASCII path quotes only the destination side, and the source still counts.
  const renamedIn = [
    String.raw`diff --git a/src/plain.ts "b/plan/caf\303\251/plain.ts"`,
    "similarity index 100%", "rename from src/plain.ts", String.raw`rename to "plan/caf\303\251/plain.ts"`,
  ].join("\n");
  assert.equal(planOnlyDiff(renamedIn), false);
  assert.equal(planOnlyDiff(renamedIn.replace("a/src/plain.ts", "a/plan/plain.ts")), true);
  // A quote that never closes, or an escape git never writes, is unparsable and never plan-only.
  assert.equal(planOnlyDiff(String.raw`diff --git "a/plan/x.md "b/plan/x.md"` + "\nold mode 100644\nnew mode 100755"), false);
  assert.equal(planOnlyDiff(String.raw`diff --git "a/plan/\qx.md" "b/plan/\qx.md"` + "\nold mode 100644\nnew mode 100755"), false);
  assert.equal(planOnlyDiff(String.raw`diff --git "a/plan/x.md"` + "\nold mode 100644\nnew mode 100755"), false);
  assert.equal(planOnlyDiff(String.raw`diff --git plan/x.md "b/plan/x.md"` + "\nold mode 100644\nnew mode 100755"), false);
});

test("an unreserved filing id and its plan lint refusal are both reported", (t) => {
  const verdict = judgeReview(CRITERIA, { ...reviewEvidence(t),
    taskDeclaredFiles: undefined,
    reservationOwnership: [{ id: "W1-T900331", file: SHARD, kind: "unreserved" }],
    planLint: { ran: true, label: "fixture plan lint", checked: 1, violations: ["verify: auto needs a files: list"] },
  });
  assert.equal(verdict.state, "failure");
  assert.match(verdict.summary, /^remudero-review: FAIL — lint-plan: verify: auto needs a files: list — /);
  assert.match(verdict.summary, /id W1-T900331 is not reserved/);
  assert.ok(verdict.summary.length <= 140, verdict.summary);
});

test("a Console title proof waits for its build PR when the filing checkout is core", async (t) => {
  const criteria = [{ claim: "A delayed Core response replays in the Console.",
    proof: "unit test: a delayed Core response replays queued Console changes" }];
  let executions = 0;
  const evidence: ReviewEvidence = {
    ...reviewEvidence(t),
    target: { owner: "craigoley", repo: "remudero" },
    filingTaskRepo: "remudero-console",
    criteriaFromTaskRecord: true,
    asyncExecProof: async () => {
      executions++;
      throw new Error("the Console test runner is absent from the core filing checkout");
    },
  };

  const filing = await judgeReviewAsync(criteria, evidence);
  assert.equal(executions, 0);
  assert.equal(filing.state, "success");
  assert.equal(filing.criteria[0]?.notApplicableToFiling, true);

  const build = await judgeReviewAsync(criteria, {
    ...evidence,
    diff: PLAN_DIFF + "\n" + CODE_DIFF,
    target: { owner: "craigoley", repo: "remudero-console" },
    asyncExecProof: async (proof) => {
      executions++;
      assert.equal(proof.runner, "vitest");
      return "fail";
    },
  });
  assert.equal(executions, 1);
  assert.equal(build.state, "failure");
  assert.equal(build.criteria[0]?.proof_exec, "executed_fail");
});
