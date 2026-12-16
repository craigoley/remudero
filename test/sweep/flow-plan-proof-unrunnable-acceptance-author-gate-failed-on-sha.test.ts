import assert from "node:assert/strict";
import { test } from "node:test";

import { rewriteBodyProof } from "#src/lib/body-repair.js";
import { shapeCommitMessage } from "#src/lib/commit-message.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const HEAD = "e".repeat(40);
const ACCEPTANCE_GATE = "acceptance-author-gate";
const OBSOLETE_PROOF = "unit test: obsolete proof";
const PLAN_CRITERION = { claim: "the added suite passes", proof: "unit test: test/sweep/example.test.ts" };

function pull(prNumber: number, failures: readonly string[] = [ACCEPTANCE_GATE]): OpenPrView {
  return {
    prNumber,
    prUrl: `https://github.com/acme/remudero/pull/${prNumber}`,
    taskId: "W1-T16523",
    headSha: HEAD,
    headRefName: "run-W1-T16523-1797398670858",
    isPlanFiling: false,
    autoMergeArmed: false,
    priorStrikes: 0,
    lastActivityAt: new Date().toISOString(),
    checksState: "red",
    reviewState: "none",
    unmetCriteria: [],
    redRequiredChecks: [...failures],
    ciFailures: failures.map((name) => ({
      name,
      sha: HEAD,
      logTail: name === ACCEPTANCE_GATE
        ? "acceptance-author-gate: REFUSED (trailer-body-proof-divergence) — body and task proofs differ"
        : "check failed",
    })),
    body: `## Acceptance\n\n- the added suite passes | ${OBSOLETE_PROOF}\n\nRemudero-Task: W1-T16523\n`,
  };
}

function harness() {
  const rows: Record<string, unknown>[] = [];
  const repairs: Array<{ prNumber: number; checks: readonly string[] }> = [];
  const escalations: number[] = [];
  const writes: Array<{ title?: string; body?: string }> = [];
  const dispatches: number[] = [];
  const deps: SweepDeps = {
    runId: "W1-T16523",
    ledgerPath: "/unused/w1-t16523.ndjson",
    readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); },
    arm: () => {},
    close: () => {},
    dispatchFix: (pr) => { dispatches.push(pr.prNumber); },
    log: () => {},
    escalate: (pr) => { escalations.push(pr.prNumber); },
    // The edits repairPrMetadata makes, built from its leaves: test/ may gain no new importer of run-task.
    // a-metadata-only-body-red-gets-its-proof-repaired-not-a-question.test.ts covers repairPrMetadata itself.
    repairMetadata: async (pr, checks) => {
      repairs.push({ prNumber: pr.prNumber, checks: [...checks] });
      if (checks.includes("commitlint")) {
        writes.push({ title: shapeCommitMessage("fix(pr)", "Broken title").header });
        return { repaired: true, reason: "edited title through the PR REST endpoint" };
      }
      const body = rewriteBodyProof(pr.body ?? "", OBSOLETE_PROOF, PLAN_CRITERION.proof);
      assert.ok(body, "the fixture body names the obsolete proof once");
      writes.push({ body });
      return { repaired: true, reason: "edited body through the PR REST endpoint" };
    },
  };
  return { rows, repairs, escalations, writes, dispatches, deps };
}

test("W1-T16523: flow-plan-proof-unrunnable-acceptance-author-gate-failed-on-sha clears without a person", async () => {
  const h = harness();
  const pr = pull(16523);

  await runSweep([pr], h.deps, DEFAULT_SWEEP_POLICY);

  assert.deepEqual(h.repairs, [{ prNumber: 16523, checks: [ACCEPTANCE_GATE] }]);
  assert.deepEqual(h.escalations, [], "the owner repairs the gate without asking a person");
  assert.deepEqual(h.dispatches, []);
  assert.equal(h.writes.length, 1);
  assert.match(h.writes[0].body ?? "", /unit test: test\/sweep\/example\.test\.ts/);
  const disposed = h.rows.findLast((row) => row.step === "sweep.disposed");
  assert.equal(disposed?.disposition, "wait", "the gate must judge the repaired body before any merge action");
  assert.equal(disposed?.blocker, "plan-proof-unrunnable");
  assert.equal(disposed?.blocker_owner, "plan-repair");
  assert.match(String(disposed?.reason), /edited body through the PR REST endpoint/);
});

test("W1-T16523: flow-plan-proof-unrunnable-acceptance-author-gate-failed-on-sha leaves other blockers held", async () => {
  const typecheck = harness();
  const mixed = pull(16525, [ACCEPTANCE_GATE, "typecheck"]);

  await runSweep([mixed], typecheck.deps, DEFAULT_SWEEP_POLICY);

  assert.deepEqual(typecheck.repairs, []);
  const mixedResult = typecheck.rows.findLast((row) => row.step === "sweep.disposed");
  assert.equal(mixedResult?.disposition, "blocked-fixable");
  assert.equal(mixedResult?.blocker, "own-red");

  const title = harness();
  await runSweep([pull(16526, ["commitlint"])], title.deps, DEFAULT_SWEEP_POLICY);
  assert.deepEqual(title.writes, [{ title: "fix(pr): broken title" }]);
  const titleResult = title.rows.findLast((row) => row.step === "sweep.disposed");
  assert.equal(titleResult?.metadata_repair_outcome, "repaired");
  assert.equal(titleResult?.disposition, "blocked-fixable", "the title repair keeps its existing disposition");
});
