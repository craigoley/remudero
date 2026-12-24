import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveReviewTaskId } from "#src/lib/untasked-review.js";
// @ts-expect-error The gate script has no declaration file.
import { resolveTaskIdentity } from "#scripts/acceptance-author-gate.mjs";
import {
  carriesTaskTrailer,
  proofRepairRouteEvidence,
  runSweep,
  type FixDispatchEvidence,
  type OpenPrView,
  type SweepDeps,
} from "#test/helpers/sweep-test.js";

const TASK = "W1-T9225";
const NOW = Date.now();
const HEAD = "3bfa18caaaa";
const BODY = "Summary.\n\n## Acceptance\n\n- claim: it works\n  proof: `unit test: test/other.test.ts`\n";
const PLAN_PROOF = "unit test: test/already-at-base.test.ts";
const STALE_LOG = [
  "proof-discrimination: FAIL — 1 proof(s) pass at both PR head and merge base (abc123):",
  `  proof: ${PLAN_PROOF}`,
].join("\n");
const UNREADABLE_LOG = "proof-discrimination: REFUSED — could not run";
const PROOF_RED = ["proof-discrimination"];

/** The shape of #11417: an operator's run branch, a body with no trailer, red only on the stale plan proof. */
function pr(over: Partial<OpenPrView> = {}, logTail = STALE_LOG): OpenPrView {
  return {
    prNumber: 11417, prUrl: "https://github.com/acme/remudero/pull/11417", taskId: TASK,
    headRefName: `run-${TASK}-1791907722564`, body: BODY, headSha: HEAD,
    reviewState: "pending", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date(NOW).toISOString(), autoMergeArmed: false,
    redRequiredChecks: PROOF_RED, ciFailures: [{ name: "proof-discrimination", logTail, conclusion: "FAILURE" }],
    changedFiles: ["src/lib/views.ts"], ...over,
  };
}
const unreadable = (over: Partial<OpenPrView> = {}) => pr(over, UNREADABLE_LOG);

const waited = (outcome = "escalated", headSha = HEAD, checks = PROOF_RED): Record<string, unknown> => ({
  ts: new Date(NOW - 60_000).toISOString(), step: "sweep.disposed", task_id: TASK, pr_number: 11417, head_sha: headSha,
  disposition: "blocked-fixable", acted: false, metadata_red_checks: checks, metadata_repair_outcome: outcome,
});

function lane(rows: Record<string, unknown>[] = [waited()], extra: Partial<SweepDeps> = {}) {
  const seen = { fixed: [] as FixDispatchEvidence[], escalated: [] as string[], judged: 0, flagged: 0 };
  const deps: SweepDeps = {
    ledgerPath: "/unused/stale-plan-proof", runId: "SWEEP-W1-T9278", now: () => NOW,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    arm: () => "armed", close: () => {},
    dispatchFix: (_pr, evidence) => { seen.fixed.push(evidence); },
    dispatchPlanOnlyRepair: () => { seen.flagged++; return true; },
    escalate: (_pr, reason) => { seen.escalated.push(reason); },
    repairMetadata: () => ({ repaired: false, noCure: true, reason: "scope or proof amendment is required" }),
    readPlanRepairFacts: () => ({ authorLogin: "an-operator" }),
    fixProgressJudge: async () => { seen.judged++; return { verdict: "continue", reason: "the wait may end" }; },
    ...extra,
  };
  const disposed = () => rows.findLast((row) => row.step === "sweep.disposed")!;
  return { seen, disposed, sweep: (view: OpenPrView) => runSweep([view], deps) };
}

test("W1-T9278: a run-branch head without a body trailer gets the stale-proof route", () => {
  const evidence = proofRepairRouteEvidence(pr());
  assert.equal(evidence?.source, "gate-log");
  assert.deepEqual(evidence?.proofs.map((p) => p.proof), [PLAN_PROOF]);
  assert.equal(proofRepairRouteEvidence(pr({ taskId: undefined, headRefName: "hand-fix" })), undefined, "neither surface names a task");
  assert.equal(proofRepairRouteEvidence(unreadable()), undefined, "an identity without named proofs is no route");

  // The sweep and the gate answer alike on each surface, in the same order.
  const trailered = `${BODY}\nRemudero-Task: W1-T1\n`;
  const heads = [`run-${TASK}-1791907722564`, `run-${TASK}-build-1791907722564`, "hand-fix", undefined];
  for (const body of [BODY, trailered]) {
    for (const planOnly of [false, true]) {
      for (const headRefName of heads) {
        const gate = resolveTaskIdentity({ body, headRefName, planOnly });
        const taskId = resolveReviewTaskId(body, headRefName ?? "", planOnly);
        assert.equal(taskId, gate.taskId);
        assert.equal(carriesTaskTrailer({ taskId, body, headRefName, isPlanFiling: planOnly }), gate.taskId !== undefined,
          `${headRefName} planOnly=${planOnly} trailer=${body === trailered}`);
      }
    }
  }
  assert.equal(carriesTaskTrailer(pr({ isPlanFiling: true })), false, "a plan-only head recovers nothing from its ref");
  assert.equal(carriesTaskTrailer(pr({ taskId: "W1-T2" })), false, "another task's branch names no task for this PR");
  // The gate finds no plan record for a lane id and grades the body, so the body stays the authority here too.
  for (const id of ["unfiled", "RETRO-1791907722564", "TRIAGE-fb-1"]) {
    assert.equal(carriesTaskTrailer(pr({ taskId: id, headRefName: `run-${id}-1791907722564` })), false, id);
  }
});

test("W1-T9278: a judge release of a stale-proof wait never dispatches a ci-log code round", async () => {
  for (const verdict of [{ verdict: "continue", reason: "go on" }, { verdict: "change-approach", approach: "retitle it", reason: "stuck" }] as const) {
    let held = true;
    const f = lane([waited()], {
      fixProgressJudge: async () => { f.seen.judged++; return verdict; },
      stackPrerequisite: () => held ? { state: "blocked", parentNumbers: [11400], openParentNumbers: [11400] } : { state: "unstacked", parentNumbers: [] },
    });
    await f.sweep(pr());
    assert.equal(f.seen.judged, 1, "the judge releases the wait");
    assert.equal(f.seen.fixed.length, 0, "this pass stood down after the release");
    assert.match(String(f.disposed().reason), /^proof-repair: plan criteria pass at base — unit test: test\/already-at-base\.test\.ts/);
    assert.doesNotMatch(String(f.disposed().reason), /ci-log/);

    held = false;
    await f.sweep(pr());
    assert.equal(f.seen.fixed.length, 1, "the next pass keeps the route");
    assert.equal(f.seen.fixed[0]!.ciFailures, undefined, "not a ci-log round");
    assert.equal(f.seen.fixed[0]!.proofDiscrimination?.source, "gate-log");
    assert.deepEqual(f.seen.fixed[0]!.proofDiscrimination?.proofs.map((p) => p.proof), [PLAN_PROOF]);
    assert.equal(f.seen.judged, 1, "one release is enough for this head and red set");
    assert.equal(f.disposed().metadata_repair_outcome, "proof-repair");
    assert.deepEqual([f.seen.escalated, f.seen.flagged], [[], 0]);
  }
});

test("W1-T9278: a released stale-proof wait keeps the ladder's plan-shard rung", async () => {
  const refused = ["r1", "r2"].flatMap((round_id) => [
    { task_id: TASK, step: "fix.dispatch", round_id, strike: 1, head_sha: HEAD },
    { task_id: TASK, step: "fix.commit_refused", round_id, strike: 1, head_sha: HEAD, reason: "no test edit" },
  ]);
  const f = lane([waited(), { ...waited("proof-repair"), metadata_wait_released: true }, ...refused], { fixProgressJudge: undefined });
  await f.sweep(pr());
  assert.deepEqual([f.seen.flagged, f.seen.fixed.length], [1, 0]);
});

test("W1-T9278: an operator's first pass still escalates", async () => {
  const f = lane([]);
  await f.sweep(pr());
  assert.deepEqual([f.seen.escalated.length, f.seen.fixed.length, f.seen.judged], [1, 0, 0]);
  const fleet = lane([], { readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]" }) });
  await fleet.sweep(pr());
  assert.deepEqual([fleet.seen.escalated.length, fleet.seen.fixed.length], [0, 1]);
  assert.match(String(fleet.disposed().reason), /^proof-repair: /, "the fleet's own first pass names the route too");
});

test("W1-T9278: a stale-proof red with no evidence stays parked on its escalation", async () => {
  const taskless = () => pr({ taskId: undefined, headRefName: "hand-fix" });
  for (const view of [unreadable, taskless]) {
    const f = lane();
    for (let pass = 0; pass < 3; pass++) await f.sweep(view());
    assert.equal(f.seen.judged, 1, "one judge call for this head and red set");
    assert.deepEqual([f.seen.fixed.length, f.seen.flagged, f.seen.escalated.length], [0, 0, 0]);
    assert.equal(f.disposed().acted, false);
    assert.match(String(f.disposed().stand_down_reason), /waits on its escalation until the head or the red set changes; no fix worker/);
    assert.doesNotMatch(String(f.disposed().reason), /ci-log/);
  }

  const repaired = lane([waited("repaired")]);
  for (let pass = 0; pass < 3; pass++) await repaired.sweep(unreadable());
  assert.deepEqual([repaired.seen.judged, repaired.seen.fixed.length, repaired.seen.escalated.length], [1, 0, 1],
    "a wait nobody was told about is escalated once before it parks");
});

test("W1-T9278: a new head, a new red set, readable evidence or an operator answer each end the parking", async () => {
  let repairs = 0;
  const parked = async () => {
    repairs = 0;
    const f = lane([waited()], { repairMetadata: () => { repairs++; return { repaired: false, noCure: true, reason: "no cure" }; } });
    await f.sweep(unreadable());
    await f.sweep(unreadable());
    assert.deepEqual([f.seen.judged, f.seen.fixed.length, f.seen.escalated.length, repairs], [1, 0, 0, 0]);
    return f;
  };

  const head = await parked();
  await head.sweep(unreadable({ headSha: "b85f678aaaa" }));
  assert.deepEqual([repairs, head.seen.escalated.length], [1, 1], "a new head is repaired or escalated afresh");
  await head.sweep(unreadable({ headSha: "b85f678aaaa" }));
  assert.equal(head.seen.judged, 2, "and its own wait is judged");

  const wider = await parked();
  await wider.sweep(unreadable({ redRequiredChecks: ["commitlint", ...PROOF_RED] }));
  assert.deepEqual([repairs, wider.seen.escalated.length], [1, 1], "a wider metadata red is repaired or escalated afresh");

  const code = await parked();
  await code.sweep(pr({ redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "failure" }] }));
  assert.equal(code.seen.fixed[0]?.ciFailures?.[0]?.name, "ci", "a code red gets its code round");

  const readable = await parked();
  await readable.sweep(pr());
  assert.equal(readable.seen.fixed[0]?.proofDiscrimination?.source, "gate-log", "a log read later opens the route");

  const answered = await parked();
  await answered.sweep(unreadable({ pendingAnswer: { constraint: "guess", fleetAnswered: true } }));
  assert.equal(answered.seen.fixed.length, 0, "the fleet's own answer is not the operator's");
  await answered.sweep(unreadable({ pendingAnswer: { constraint: "rename the test" } }));
  assert.deepEqual([answered.seen.judged, answered.seen.fixed.length], [2, 1], "an operator's answer is judged and acted on");
});
