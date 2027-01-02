import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { escalationIssueTitle, renderIssueBody, taskContractRevision, type Escalation, type OpenIssue } from "#src/lib/escalate.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const task = { id: "W1-T17509", files: ["src/lib/sweep.ts"], acceptance: [] };
const revision = taskContractRevision(task);
const pr: OpenPrView = {
  prNumber: 17509, prUrl: "https://github.com/acme/remudero/pull/17509", taskId: task.id,
  headSha: "a".repeat(40), headRefName: "run-W1-T17509-1", checksState: "red", reviewState: "pending",
  redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "Error: expected the repair to pass" }],
  unmetCriteria: [], priorStrikes: 0, lastActivityAt: ago(60), autoMergeArmed: false,
};
const escalation: Escalation = {
  class: "BLOCKED" as const, taskId: task.id, headSha: pr.headSha, cause: "ci", contractRevision: revision,
  summary: `review false-block — ${pr.prUrl}`, detail: "Should the operator revise the repair scope?",
  options: [{ label: "revise", detail: "revise the scope" }], recommendation: "revise",
};
const issue: OpenIssue = {
  number: 17510, url: "https://github.com/acme/remudero/issues/17510",
  title: escalationIssueTitle(escalation), body: renderIssueBody(escalation),
};
const stage = (age = 60, blocker = "own-red") => ({
  ts: ago(age), run_id: "prior", task_id: task.id, step: "sweep.disposed", pr_number: pr.prNumber,
  head_sha: pr.headSha, disposition: "blocked-fixable", acted: false, blocker, blocker_since: ago(age),
});

function fixture(t: TestContext, seed: Record<string, unknown>[] = [stage()]) {
  const ledger = writeLedger(seed, { scope: t });
  const calls: string[] = [];
  let open = [issue];
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "own-red-stall", now: () => now,
    readLedger: () => readLedgerLines(ledger.path), readOpenEscalations: () => open,
    readTaskContractRevision: () => revision,
    arm: () => { calls.push("arm"); }, close: () => { calls.push("close"); },
    dispatchFix: () => { calls.push("fix"); return false; }, postReview: () => { calls.push("review"); },
    escalate: () => { calls.push("escalate"); },
  };
  const rows = (step: string) => readLedgerLines(ledger.path).filter(row => row.step === step);
  return { deps, calls, ledger, rows, setOpen: (issues: OpenIssue[]) => { open = issues; },
    pass: (view = pr) => runSweep([view], deps) };
}

describe("test/sweep/log-own-red-stalls-already-awaiting-a-human.test.ts", () => {
  test("W1-T17509 criterion a: an exact unanswered fix hold logs the overdue own-red without another incident or route", async t => {
    const f = fixture(t);
    await f.pass();
    const stuck = f.rows("pr.stuck");
    assert.equal(stuck.length, 1);
    assert.equal(stuck[0].blocker, "own-red");
    assert.equal(stuck[0].stall_log_only, true);
    assert.equal(stuck[0].original_escalation_issue, issue.url);
    assert.match(String(stuck[0].diagnosis), /ALREADY OPEN and awaiting a human/);
    assert.ok(String(stuck[0].diagnosis).includes(issue.url));
    assert.equal(f.rows("incident.event").length, 0);
    assert.equal(f.rows("parked_pr.remedy").length, 0);
    assert.deepEqual(f.calls, []);
    assert.match(String(f.rows("sweep.disposed").at(-1)?.stand_down_reason), /ALREADY OPEN/);
    assert.equal(f.rows("sweep.disposed").at(-1)?.stall_log_only, true);
    await f.pass();
    assert.equal(f.rows("pr.stuck").length, 1, "a continuing hold deduplicates its log");
    assert.equal(f.rows("incident.event").length, 0);
    assert.deepEqual(f.calls, []);
  });

  for (const mismatch of ["task", "pr", "head", "cause", "contract", "closed", "unreadable", "answered", "no current decision"] as const) {
    test(`W1-T17509 criterion b: ${mismatch} retains ordinary own-red reporting and dispatch`, async t => {
      const f = fixture(t);
      if (["task", "pr", "head", "cause", "contract"].includes(mismatch)) {
        const changed: Escalation = { ...escalation,
          ...(mismatch === "task" ? { taskId: "W1-T17508" } : {}),
          ...(mismatch === "pr" ? { summary: "review false-block — https://github.com/acme/remudero/pull/17508" } : {}),
          ...(mismatch === "head" ? { headSha: "b".repeat(40) } : {}),
          ...(mismatch === "cause" ? { cause: "review" } : {}),
          ...(mismatch === "contract" ? { contractRevision: "previous-contract" } : {}),
        };
        f.setOpen([{ ...issue, title: escalationIssueTitle(changed), body: renderIssueBody(changed) }]);
      }
      if (mismatch === "closed") f.setOpen([]);
      if (mismatch === "unreadable") f.deps.readOpenEscalations = () => { throw new Error("issue list unavailable"); };
      if (mismatch === "no current decision") {
        f.deps.actionable = () => false;
        f.ledger.append([{ ...stage(1), blocker_since: ago(60), stand_down_reason: "ALREADY OPEN and awaiting a human" }]);
      }
      await f.pass(mismatch === "answered" ? { ...pr, pendingAnswer: { constraint: "repair within scope" } } : pr);
      const stuck = f.rows("pr.stuck");
      assert.equal(stuck.length, 1);
      assert.equal(stuck[0].stall_log_only, undefined);
      assert.equal(f.rows("incident.event").length, 1);
      assert.equal(f.rows("parked_pr.remedy").length, 0);
      assert.deepEqual(f.calls, mismatch === "no current decision" ? ["escalate"] : ["fix", "escalate"]);
    });
  }

  test("W1-T17509 criterion b: eligibility, legacy receipts and resolution bookkeeping stay intact", async t => {
    const young = fixture(t, [stage(10)]);
    await young.pass();
    assert.equal(young.rows("pr.stuck").length, 0);
    assert.deepEqual(young.calls, []);
    for (const step of ["pr.stuck", "sweep.disposed"]) {
      const f = fixture(t, [stage(), { ...stage(), step, stage_stuck: true }]);
      await f.pass();
      assert.equal(f.rows("pr.stuck").length, step === "pr.stuck" ? 1 : 0);
      assert.equal(f.rows("incident.event").length, 0);
      assert.deepEqual(f.calls, []);
    }
    const resolved = fixture(t);
    await resolved.pass();
    await resolved.pass({ ...pr, checksState: "green", ciFailures: [], redRequiredChecks: [], reviewState: "success" });
    const rows = resolved.rows("pr.stuck.resolved");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].blocker, "own-red");
    assert.equal(rows[0].blocker_since, stage().blocker_since);
    assert.equal(rows[0].resolved_blocker, "awaiting-arm");
  });

  test("W1-T17509 criterion b: ordinary stalls retain remedy routing and a fix remedy releases the open hold", async t => {
    for (const actionable of [false, true]) {
      const f = fixture(t);
      f.deps.actionable = () => actionable;
      f.deps.parkedPr = {
        readTaskShard: async () => assert.fail("fix-on-pr needs no shard read"),
        reserveTaskId: () => assert.fail("fix-on-pr needs no reservation"),
        landTaskFiles: async () => assert.fail("fix-on-pr lands no task"),
        closePr: async () => assert.fail("fix-on-pr keeps the pull request open"),
      };
      await f.pass();
      assert.equal(f.rows("pr.stuck").length, 1);
      assert.equal(f.rows("pr.stuck")[0].stall_log_only, undefined);
      assert.equal(f.rows("incident.event").length, 1);
      const remedies = f.rows("parked_pr.remedy");
      assert.deepEqual(remedies.map(row => row.cause), actionable ? ["open-escalation", "stage-stall"] : ["stage-stall"]);
      assert.ok(remedies.every(row => row.remedy === "fix-on-pr" && row.outcome === "taken"));
      assert.deepEqual(f.calls, actionable ? ["fix"] : []);
    }
  });

  test("W1-T17509 criterion b: a review-failed hold keeps its incident and existing escalation handling", async t => {
    const f = fixture(t, [stage(180, "review-failed")]);
    f.setOpen([{ ...issue, body: renderIssueBody({ ...escalation, cause: "review" }) }]);
    await f.pass({ ...pr, checksState: "green", ciFailures: [], redRequiredChecks: [], reviewState: "failure",
      unmetCriteria: [{ claim: "the repair works", reason: "missing behavior", proof: "unit test: repair",
        met: false, proof_exec: "executed_fail" }] });
    assert.equal(f.rows("pr.stuck").length, 1);
    assert.equal(f.rows("pr.stuck")[0].stall_log_only, undefined);
    assert.equal(f.rows("incident.event").length, 1);
    assert.deepEqual(f.calls, []);
  });

  for (const release of ["closed", "answered", "contract", "flapped stage", "rotated ledger"] as const) {
    test(`W1-T17509 criterion c: ${release} coverage cannot deduplicate a later incident at the same head`, async t => {
      const f = fixture(t);
      await f.pass();
      assert.equal(f.rows("pr.stuck")[0].stall_log_only, true);
      if (release === "closed" || release === "flapped stage" || release === "rotated ledger") f.setOpen([]);
      if (release === "rotated ledger") assert.equal(rotateLedger(f.ledger.path, {
        ceilingBytes: 1, smoothingWindowMs: 0, now: () => new Date(now),
      }).rotated, true);
      if (release === "flapped stage") f.ledger.append([stage(59)]);
      if (release === "contract") f.deps.readTaskContractRevision = () => "amended-contract";
      await f.pass(release === "answered" ? { ...pr, pendingAnswer: { constraint: "repair within scope" } } : pr);
      const rows = f.rows("pr.stuck");
      assert.equal(rows.length, 2, JSON.stringify(f.rows("sweep.disposed")));
      assert.equal(rows[1].head_sha, pr.headSha);
      assert.equal(rows[1].blocker_since, release === "flapped stage" ? ago(59) : rows[0].blocker_since);
      assert.equal(rows[1].stall_log_only, undefined);
      assert.equal(f.rows("incident.event").length, 1);
      assert.equal(f.rows("sweep.disposed").at(-1)?.stall_log_only, undefined);
      assert.deepEqual(f.calls, ["fix", "escalate"]);
      await f.pass();
      assert.equal(f.rows("pr.stuck").length, 2, "an ordinary report keeps its deduplication");
      assert.equal(f.rows("incident.event").length, 1);
    });
  }
});
