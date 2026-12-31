import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { OpenIssue } from "#src/lib/escalate.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import {
  buildSweepEffects, metadataOnlyRed, runSweep, type CancelledRequiredCheck, type CiFailure, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// 2026-12-28: a pull request's description check spent its whole time limit in the checkout step and was cancelled. The sweep
// looked for a wrong title or body, found none, and handed the pull request to a person. A re-run by hand cured it.
const NOW = Date.now();
const HEAD = "7a5e0c1d".padEnd(40, "0");
const PROOFS = "proof-discrimination";
const AUTHOR = "acceptance-author-gate";
const cancelled = (name: string, runAttempt = 1): CancelledRequiredCheck => ({ name, jobId: `90000000${runAttempt}`, runAttempt });
const red = (name: string, conclusion: "CANCELLED" | "FAILURE"): CiFailure => ({ name, conclusion, logTail: conclusion === "FAILURE" ? `${name}: REFUSED` : "" });

function pull(over: Partial<OpenPrView>): OpenPrView {
  return {
    prNumber: 25190, prUrl: "https://github.com/acme/remudero/pull/25190", taskId: "W1-T16346", headSha: HEAD,
    headRefName: "run-W1-T16346-1798488344506", reviewState: "success", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date(NOW - 60_000).toISOString(), autoMergeArmed: false, redRequiredChecks: [PROOFS],
    cancelledRequiredChecks: [cancelled(PROOFS)], ciFailures: [red(PROOFS, "CANCELLED")], ...over,
  };
}

/** Real sweep passes over one ledger, with the production alarm for a check that was cancelled again. */
function lane(t: TestContext) {
  const root = ownedFixtureDir(t, "cut-off-check").dir;
  const rows: Record<string, unknown>[] = [];
  const seen = { reruns: [] as string[], repaired: [] as (readonly string[])[], escalated: [] as string[], alarms: [] as string[] };
  const open: OpenIssue[] = [];
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", config: { root, claudeBin: "/bin/true" }, ledgerPath: join(root, "ledger.ndjson"), runId: "SWEEP-1",
    plan: { tasks: [], byId: new Map() }, log: () => {},
    issuesImpl: {
      listOpen: () => open,
      create: (title: string, body: string) => {
        seen.alarms.push(`${title}\n${body}`);
        open.push({ number: 1, url: "https://github.com/acme/remudero/issues/1", title, body });
        return open[0]!.url;
      },
    },
  } as unknown as Parameters<typeof buildSweepEffects>[0]);
  const deps: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "SWEEP-1", now: () => NOW,
    readLedger: () => [...rows], appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    arm: () => {}, close: () => {}, dispatchFix: () => assert.fail("no repair round for a check that judged nothing"),
    escalate: (_pr, reason) => { seen.escalated.push(reason); },
    repairMetadata: (_pr, checks) => { seen.repaired.push(checks); return { repaired: false, reason: "the body red has no deterministic acceptance repair" }; },
    requeueCheck: (_pr, check) => { seen.reruns.push(check.name); }, escalateCancelledCheck: effects.escalateCancelledCheck,
  };
  return { seen, pass: (view: OpenPrView) => runSweep([view], deps) };
}

test("W1-T19770: a cancelled description check is run again and escalates nothing", async (t) => {
  const h = lane(t);
  await h.pass(pull({}));
  assert.deepEqual(h.seen, { reruns: [PROOFS], repaired: [], escalated: [], alarms: [] });

  const both = lane(t);
  await both.pass(pull({ redRequiredChecks: [AUTHOR, PROOFS], cancelledRequiredChecks: [cancelled(AUTHOR), cancelled(PROOFS)],
    ciFailures: [red(AUTHOR, "CANCELLED"), red(PROOFS, "CANCELLED")] }));
  assert.deepEqual([both.seen.reruns, both.seen.repaired, both.seen.escalated], [[AUTHOR, PROOFS], [], []]);

  // A verdict another job posts for the cancelled one is red only because of it.
  assert.equal(metadataOnlyRed(pull({ redRequiredChecks: [AUTHOR], ciFailures: [red(AUTHOR, "FAILURE")],
    cancelledRequiredChecks: [{ ...cancelled("light-gates"), explainedFailures: [{ name: AUTHOR, checkRunId: 7 }] }] })), undefined);
});

test("W1-T19770: a second cancelled run escalates once and says the check never ran", async (t) => {
  const h = lane(t);
  await h.pass(pull({}));
  const again = pull({ cancelledRequiredChecks: [cancelled(PROOFS, 2)] });
  await h.pass(again);
  await h.pass(again);
  assert.deepEqual([h.seen.reruns, h.seen.repaired, h.seen.escalated], [[PROOFS], [], []], "no third run is asked for");
  assert.equal(h.seen.alarms.length, 1);
  assert.match(h.seen.alarms[0]!, /the check never ran to a verdict on this title and body/);
});

test("W1-T19770: a failed description check keeps its route", async (t) => {
  for (const view of [
    pull({ cancelledRequiredChecks: [], ciFailures: [red(PROOFS, "FAILURE")] }),
    pull({ redRequiredChecks: [AUTHOR, PROOFS], cancelledRequiredChecks: [cancelled(PROOFS)], ciFailures: [red(AUTHOR, "FAILURE"), red(PROOFS, "CANCELLED")] }),
  ]) {
    const h = lane(t);
    await h.pass(view);
    assert.deepEqual(h.seen.repaired, [view.redRequiredChecks]);
    assert.equal(h.seen.escalated.length, 1);
    assert.deepEqual([h.seen.reruns, h.seen.alarms], [[], []]);
  }
});
