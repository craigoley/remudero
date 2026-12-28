import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { buildMainHealthRung, type MainRepairFixRequest } from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";
import { WorkerNotStartedError } from "#src/lib/worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const RED = "a".repeat(40);
const GREEN = "b".repeat(40);
const FIX_PR = "https://github.com/o/r/pull/12";
const APPROACH = "reproduce the failing test in isolation";
const noPr = "the fix run opened no pull request";
const failedCheck = (id: number, conclusion: string) => ({ id, name: "ci", status: "completed", conclusion });

function repair(t: TestContext, releaseOutcome: string | undefined) {
  const ledger = writeLedger([], { scope: t });
  const starts: MainRepairFixRequest[] = [];
  let judgementCalls = 0;
  let hold: string | undefined;
  let expectedOutcome: string | undefined;
  let clock = Date.now();
  const rung = buildMainHealthRung("o", "r", {
    fetch: async (args) => {
      const path = args[1]?.replace("repos/o/r", "");
      if (path === "") return { default_branch: "main" };
      if (path === "/commits/main") return { sha: RED };
      if (path?.endsWith("/check-runs?per_page=100")) return { check_runs: [failedCheck(2, "failure")] };
      if (path?.endsWith("/status")) return { statuses: [] };
      if (path?.startsWith("/actions/runs?")) return { workflow_runs: [
        { id: 2, name: "CI", head_sha: RED, status: "completed", conclusion: "failure" },
        { id: 1, name: "CI", head_sha: GREEN, status: "completed", conclusion: "success" },
      ] };
      if (path?.includes("/runs/2/jobs?")) return { jobs: [failedCheck(2, "failure")] };
      if (path?.includes("/runs/1/jobs?")) return { jobs: [failedCheck(1, "success")] };
      if (path === `/commits/${RED}`) return { parents: [{ sha: GREEN }], files: [] };
      throw new Error(`unexpected GitHub request: ${args.join(" ")}`);
    },
    ledgerPath: ledger.path,
    runId: "DAEMON",
    now: () => clock,
    readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: "not ok 1 - main's test fails" }],
    log: (step, fields) => {
      if (step === "main.health.error") assert.fail(JSON.stringify(fields));
    },
    issues: { create: () => assert.fail("repair still owns this red"), listOpen: () => [], closeWithComment: () => {} },
    judgeRepairProgress: async () => {
      judgementCalls += 1;
      // The operator pauses the fleet while the progress judge is already running.
      hold = "PAUSE requested: container recycle";
      return { verdict: "change-approach", approach: APPROACH, reason: "the first attempt did not isolate the failure" };
    },
    repair: {
      startHold: () => hold,
      openFixPr: (request) => {
        starts.push(request);
        if (hold !== undefined) throw new WorkerNotStartedError("fleet-hold");
        return expectedOutcome;
      },
      readPr: () => ({ state: "open" }),
      openRevertPr: () => assert.fail("the judge approved another fix"),
    },
  });
  return {
    starts,
    judgementCalls: () => judgementCalls,
    observe: async () => {
      clock += 6 * 60_000;
      await rung();
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    resume: () => {
      hold = undefined;
      expectedOutcome = releaseOutcome;
    },
    rows: (step: string) => readLedgerLines(ledger.path).filter((row) => row.step === `main.repair.${step}`), // ledger-read-intent: live
  };
}

test("W1-T19562: main.repair.fix_refused no longer recurs", async (t) => {
  const r = repair(t, FIX_PR);
  await r.observe();
  assert.equal(r.rows("fix_refused").length, 1);
  await r.observe();
  await r.observe();
  assert.equal(r.judgementCalls(), 1);
  assert.equal(r.starts.length, 1, "the approved retry has not called the worker during the pause");
  assert.equal(r.rows("fix_dispatched").length, 1);
  assert.equal(r.rows("fix_refused").length, 1);

  r.resume();
  await r.observe();
  assert.equal(r.starts.length, 2);
  assert.ok(r.starts[1]!.reason.includes(APPROACH));
  assert.equal(r.judgementCalls(), 1, "the recorded ruling still applies");
  assert.deepEqual(r.rows("fix_opened").map((row) => row.pr_url), [FIX_PR]);
});

test("W1-T19562: the symptom is still recorded when its failure occurs", async (t) => {
  const r = repair(t, undefined);
  await r.observe();
  await r.observe();
  r.resume();
  await r.observe();

  assert.equal(r.starts.length, 2);
  assert.deepEqual(r.rows("fix_refused").map(({ offending_sha, reason, withheld }) => ({ offending_sha, reason, withheld })), [
    { offending_sha: RED, reason: noPr, withheld: undefined },
    { offending_sha: RED, reason: noPr, withheld: undefined },
  ]);
});
