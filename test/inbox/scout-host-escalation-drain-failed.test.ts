import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ghIssueGatewayAsync, type Escalation } from "#src/lib/escalate.js";
import { escalationSpoolDrain, HOST_ESCALATION_STEPS, spoolEscalation } from "#src/lib/host-escalation-spool.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const clock = fixedClock(Date.parse("2026-12-21T22:59:35Z"));
const URL_OPENED = "https://github.com/o/ops/issues/7";
const alarm: Escalation = {
  class: "BLOCKED", taskId: "MEMORY-BUDGET", summary: "a class is starved of memory", detail: "held for an hour",
  options: [{ label: "repair", detail: "look at the budget" }], recommendation: "repair",
};
/** The two send failures and the bound the ledger recorded, as the transport words them. */
const OBSERVED = [
  "gh: in-process read failed to reach GitHub: ECONNRESET Client network socket disconnected before secure TLS connection was established",
  "gh: in-process read failed to reach GitHub: UND_ERR_SOCKET other side closed",
  "stopped at its 60000ms loop-available budget",
];

/** One drain pass through the real gateway, whose `gh` fails the open-issue read with `failures` in turn. */
async function drain(t: TestContext, failures: string[]) {
  // The drain logs one row per key and error in a process, so each case raises a condition of its own.
  const raised = { ...alarm, summary: `${alarm.summary} (${t.name})` };
  const stateDir = ownedFixtureDir(t, "drain-failed").dir;
  const ledgerPath = join(stateDir, LEDGER_FILENAME);
  const calls = { reads: 0, creates: 0 };
  const exec = async (args: string[]): Promise<string> => {
    if (args[0] === "api" && args[1]!.includes("/issues?labels=")) {
      const failure = failures[calls.reads++];
      if (failure) throw new Error(`Command failed: gh ${args.join(" ")}\n${failure}\n`);
      return "[]";
    }
    if (args[0] === "issue" && args[1] === "create") {
      calls.creates += 1;
      return `${URL_OPENED}\n`;
    }
    return "";
  };
  spoolEscalation(stateDir, raised, { source: "memory-budget", host: "fleet-host", clock });
  // Every write goes to the injected `exec`, so the live-write guard is lifted for the pass alone.
  const result = await withLiveWritesAllowed(escalationSpoolDrain({
    stateDir, ledgerPath, clock,
    issues: () => ghIssueGatewayAsync("o", "ops", { exec, destination: () => ({ outcome: "named", repository: "o/ops" }), scopeToCodeRepository: false }),
  }));
  const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { step: string; key?: string; error?: string });
  return { result, calls, failed: rows.filter((row) => row.step === HOST_ESCALATION_STEPS.drainFailed) };
}

test("W1-T18300: host_escalation.drain_failed no longer recurs", async (t) => {
  for (const failure of OBSERVED) {
    await t.test(failure, async (t) => {
      const { result, calls, failed } = await drain(t, [failure]);
      assert.deepEqual(result, { delivered: 1, failed: 0 });
      assert.deepEqual(calls, { reads: 2, creates: 1 });
      assert.deepEqual(failed, []);
    });
  }
});

test("W1-T18300: the symptom is still recorded when its failure occurs", async (t) => {
  const { result, calls, failed } = await drain(t, [OBSERVED[0]!, OBSERVED[1]!, OBSERVED[0]!]);
  assert.deepEqual(result, { delivered: 0, failed: 1 });
  assert.deepEqual(calls, { reads: 3, creates: 0 }, "the retry is bounded and opens nothing unread");
  assert.equal(failed.length, 1);
  assert.match(failed[0]!.error ?? "", /escalate opened no issue/);
});

test("invariant: a read GitHub refused is not retried", async (t) => {
  const { calls, failed } = await drain(t, ["gh: Bad credentials (HTTP 401)"]);
  assert.deepEqual(calls, { reads: 1, creates: 0 });
  assert.equal(failed.length, 1);
});
