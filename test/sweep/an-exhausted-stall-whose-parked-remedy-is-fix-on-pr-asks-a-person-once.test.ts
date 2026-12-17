import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";

import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { actOnParkedPr, PARKED_PR_REMEDY_STEP, parkedPrFacts, parkedPrRemedy, remedyStalledCriterion, takeParkedPrRemedy,
  type ParkedPrContext, type ParkedPrHost, type ParkedPrObserved } from "#src/lib/parked-pr-remedy.js";
import { DEFAULT_SWEEP_POLICY, prBodyDigest, runSweep, type FixDispatchEvidence, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

type Row = Record<string, unknown>;

const HEAD = "e33b14e3ef8f23824c8e248370c79e6b8684f93c";
const CHECK = "portal-ci";
const STALL = "fix stall on portal-ci: 6 rounds left it unmet with the same failure";
const OLD_REASON = "so a fix round runs on the pull request";
const NOW = Date.parse("2026-12-17T12:00:00Z");
const TASK = "PORTAL-T99000";
const HELD = "W1-T99001";
const CLAIM = "the portal test passes";
const PROOF = "grep: portal test in src/portal.ts";
const REFUSAL_LINE = "The portal check failed";
const pr: OpenPrView = {
  prNumber: 336, prUrl: "https://github.com/craigoley/remudero-site/pull/336", headSha: HEAD, taskId: TASK,
  body: `Remudero-Task: ${TASK}`, checksState: "red", reviewState: "pending", unmetCriteria: [],
  autoMergeArmed: false, priorStrikes: 1, lastActivityAt: new Date(NOW).toISOString(),
  ciFailures: [{ name: CHECK, logTail: "not ok 1 - portal test", statusDescription: REFUSAL_LINE }],
};

function host(refuse = false) {
  const reserved: string[] = [], landed: TaskFileInput[] = [], closed: string[] = [];
  const h: ParkedPrHost = {
    readTaskShard: async () => ({ outcome: "read", target: { owner: "craigoley", repo: "remudero-site", checkoutDir: "/unused" },
      shard: { relPath: `plan/tasks.d/${TASK}-portal.yaml`, text: `- id: ${TASK}\n  title: Portal test\n  repo: remudero-site\n` +
        `  files: [src/portal.ts]\n  acceptance:\n    - claim: ${CLAIM}\n      proof: "${PROOF}"\n` } }),
    reserveTaskId: () => { reserved.push(HELD); return HELD; },
    landTaskFiles: async (files) => {
      landed.push(...files);
      return refuse ? { error: "the plan preflight refused the draft", refusalChecks: ["lint-plan"] }
        : { prUrl: "https://github.com/craigoley/remudero-site/pull/337" };
    },
    closePr: async (url) => { closed.push(url); },
  };
  return { h, reserved, landed, closed };
}

const ctx = (rows: Row[], observed?: ParkedPrObserved): ParkedPrContext => ({ runId: "stall-test", ledgerTaskId: TASK,
  nowIso: new Date(NOW).toISOString(), cause: `stall:${CHECK}`, text: STALL, append: (row) => { rows.push(row); },
  ...(observed === undefined ? {} : { observed }) });

// Write the refusal through the actual landing path so the digest must match the remedy's input.
async function refusedRebuild(): Promise<Row> {
  const rows: Row[] = [];
  await takeParkedPrRemedy(pr, { remedy: "close-and-rebuild", reason: "the stall remedies were tried",
    inputCriteria: [{ claim: CHECK, needsInput: true, ladderSpent: true }] }, rows, host(true).h, ctx(rows));
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.deepEqual([row.step, row.head_sha, row.cause, row.remedy, row.outcome, row.refusal_checks],
    [PARKED_PR_REMEDY_STEP, HEAD, `stall:${CHECK}`, "close-and-rebuild", "refused", ["lint-plan"]]);
  assert.match(String(row.input_digest), /^[a-f0-9]{64}$/);
  return row;
}

const roundBase = { task_id: TASK, pr_number: pr.prNumber, head_sha: HEAD, ts: new Date(NOW - 1000).toISOString() };
function rounds(criterion = CHECK): Row[] {
  return Array.from({ length: 6 }, (_, i) => {
    const round = { ...roundBase, round_id: `round-${i}` };
    const red = criterion.startsWith("review:") ? { unmet_claims: [CLAIM] } : { ci_failures: [{ check: criterion }] };
    return [{ ...round, ...red, step: "fix.dispatch" }, { ...round, step: "fix.done", subtype: "commit_refused" }];
  }).flat();
}

const stallRow = { ...roundBase, step: "fix.stall_remedy", criterion: CHECK };
const stronger = { ...stallRow, remedy: "stronger-worker", outcome: "taken", rounds: 3, mount: "step_up" };
const spent: readonly Row[] = [stronger, { ...stallRow, remedy: "amend-criterion", outcome: "skipped", rounds: 6,
  reason: "a CI check is not an acceptance criterion" }, { ...stallRow, remedy: "operator-input", outcome: "taken", rounds: 6 }];
const policy = { ...DEFAULT_SWEEP_POLICY, fixModelOrder: ["fix", "step_up"] };

function sweep(rows: Row[], parkedPr?: ParkedPrHost) {
  const asked: string[] = [], dispatched: FixDispatchEvidence[] = [];
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t16841-ledger", runId: "stall-sweep", now: () => NOW,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    arm: () => {}, close: () => {}, escalate: (_pr, reason) => { asked.push(reason); },
    dispatchFix: (_pr, evidence) => { dispatched.push(evidence); }, claimFixAdmission: () => ({ admitted: true }),
    fixProgressJudge: async () => ({ verdict: "continue", reason: "the judge permits another round" }),
    ...(parkedPr === undefined ? {} : { parkedPr }),
  };
  return { deps, asked, dispatched };
}

test("W1-T16841 criterion 1: a refused rebuild exhausts the stall and asks a person", async () => {
  const rows = [await refusedRebuild()];
  const parked = host();
  const asked: string[] = [];
  const observed: ParkedPrObserved = { bodyDigest: prBodyDigest(pr.body), redChecks: [CHECK], refusalLine: () => REFUSAL_LINE,
    escalate: (text) => { asked.push(text); }, issueOpen: () => false };
  await remedyStalledCriterion(pr, CHECK, STALL, rows, parked.h, ctx(rows, observed));
  assert.deepEqual({ questions: asked.length, newRows: rows.slice(1).map(r => [r.step, r.outcome, r.needs_human]),
    falseFixes: rows.filter(r => r.remedy === "fix-on-pr" && r.outcome === "taken").map(r => r.reason) },
  { questions: 1, newRows: [[PARKED_PR_REMEDY_STEP, "refused", true]], falseFixes: [] });
  assert.match(asked[0]!, /stall remedies were tried/);
  assert.match(asked[0]!, /close-and-rebuild was refused by the plan preflight/);
  assert.doesNotMatch(asked[0]!, /fix-on-pr was taken/);
  assert.deepEqual(parked.reserved, []);
});

test("W1-T16841 criterion 2: two sweeps at the same head and body escalate once and dispatch nothing", async () => {
  const rows: Row[] = [...rounds(), ...spent, await refusedRebuild(), { ...roundBase, step: PARKED_PR_REMEDY_STEP,
    cause: `stall:${CHECK}`, remedy: "fix-on-pr", outcome: "taken", reason: OLD_REASON }];
  const parked = host();
  const w = sweep(rows, parked.h);
  for (let pass = 0; pass < 2; pass++) await runSweep([pr], w.deps, policy);
  const reasons = rows.filter(r => r.step === "sweep.disposed").map(r => String(r.stand_down_reason));
  assert.equal(reasons.length, 2);
  assert.deepEqual({ questions: w.asked.length, falseHolds: reasons.filter(r => r.includes(OLD_REASON)), fixes: w.dispatched.length },
    { questions: 1, falseHolds: [], fixes: 0 });
  assert.ok(reasons.every(reason => reason.includes(STALL)));
  assert.match(w.asked[0]!, /portal-ci \(The portal check failed\)/);
  assert.match(w.asked[0]!, /stronger-worker, 1 x operator-input/);
  assert.doesNotMatch(w.asked[0]!, /fix-on-pr/);
  const questions = rows.filter(r => r.step === PARKED_PR_REMEDY_STEP && r.needs_human === true);
  assert.deepEqual(questions.map(r => [r.head_sha, r.body_digest, r.red_checks]), [[HEAD, prBodyDigest(pr.body), [CHECK]]]);
  assert.deepEqual(parked.reserved, []);
});

test("a sweep that cannot escalate leaves the exhausted stall for an eligible pass", async () => {
  const rows = [...rounds(), ...spent, await refusedRebuild()];
  const w = sweep(rows, host().h);
  await runSweep([pr], { ...w.deps, actionable: disposition => disposition !== "refused-escalate" }, policy);
  assert.deepEqual(w.asked, []);
  assert.match(String(rows.findLast(r => r.step === "sweep.disposed")?.stand_down_reason), /waits for a pass that may escalate/);
  await runSweep([pr], w.deps, policy);
  assert.equal(w.asked.length, 1);
  assert.deepEqual(w.dispatched, []);
});

test("W1-T16841 criterion 3: a rebuild that lands files a held task and closes the pull request", async () => {
  const rows: Row[] = [];
  const parked = host();
  const asked: string[] = [];
  const observed: ParkedPrObserved = { bodyDigest: prBodyDigest(pr.body), redChecks: [CHECK], refusalLine: () => REFUSAL_LINE,
    escalate: (text) => { asked.push(text); }, issueOpen: () => false };
  const outcome = await remedyStalledCriterion(pr, CHECK, STALL, rows, parked.h, ctx(rows, observed));
  assert.deepEqual([outcome.remedy, outcome.heldTaskId], ["close-and-rebuild", HELD]);
  assert.deepEqual(parked.reserved, [HELD]);
  assert.equal(parked.landed.length, 1);
  const [rebuild] = parse(parked.landed[0]!.content);
  assert.equal(rebuild.id, HELD);
  assert.equal(rebuild.needs_input.source_pr, pr.prUrl);
  assert.deepEqual(parked.closed, [pr.prUrl]);
  assert.deepEqual(asked, []);
});

test("W1-T16841 criterion 4: open stall rungs and the other parked-pr callers keep their remedies", async () => {
  const parked = host();
  const stepUp = sweep(rounds(), parked.h);
  await runSweep([pr], stepUp.deps, policy);
  assert.equal(stepUp.dispatched.length, 1);
  assert.equal(stepUp.dispatched[0]?.stallRemedy?.mount, "step_up");
  assert.equal(stepUp.dispatched[0]?.stallRemedy?.criterion, CHECK);

  const noHostRows = [...rounds(), ...spent];
  const noHost = sweep(noHostRows);
  await runSweep([pr], noHost.deps, policy);
  assert.match(String(noHostRows.findLast(r => r.step === "sweep.disposed")?.stand_down_reason), /awaiting the operator's answer/);
  assert.deepEqual([noHost.asked.length, noHost.dispatched.length], [0, 0]);

  const criterion = `review:${CLAIM}`;
  const reviewPr: OpenPrView = { ...pr, checksState: "green", ciFailures: [], reviewState: "failure",
    unmetCriteria: [{ claim: CLAIM, proof: PROOF, met: false, reason: "still unmet", proof_exec: "executed_fail" }] };
  const amendRows: Row[] = [...rounds(criterion), { ...stronger, criterion }, { ...roundBase, step: "review.posted", pr_url: pr.prUrl,
    decision_verdict: { criteria: [{ claim: CLAIM }] } }];
  const amend = sweep(amendRows, parked.h);
  amend.deps.draftRefusalAmendments = async (candidates) => candidates.map(c => ({ taskId: c.taskId, sourceRunId: c.runId,
    classes: c.refusals.map(r => r.refusalClass), outcome: "drafted", prUrl: "https://github.com/craigoley/remudero-site/pull/337" }));
  await runSweep([reviewPr], amend.deps, policy);
  assert.match(String(amendRows.findLast(r => r.step === "sweep.disposed")?.stand_down_reason), /an acceptance amendment proposal is open/);
  assert.deepEqual([amend.asked.length, amend.dispatched.length, parked.landed.length], [0, 0, 0]);

  for (const [cause, designQuestion, expected] of [["open-escalation", undefined, "fix-on-pr"],
    ["needs-design", "which behavior should the portal keep?", "close-and-rebuild"]] as const) {
    const rows: Row[] = [];
    const facts = await parkedPrFacts(reviewPr, { redChecks: [], fixModelOrder: policy.fixModelOrder,
      ...(designQuestion === undefined ? {} : { designQuestion, designCoverage: { criteria: [CLAIM], checks: [] } }) }, rows, parked.h);
    const out = await actOnParkedPr(reviewPr, parkedPrRemedy(facts), facts, rows, parked.h, { ...ctx(rows), cause });
    assert.equal(out.remedy, expected);
    assert.deepEqual(rows.map(r => [r.cause, r.remedy, r.outcome]), [[cause, expected, "taken"]]);
  }
});
