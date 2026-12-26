import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  DEFAULT_SWEEP_POLICY, installDetachedWorkHost, resetChildWork, runSweep,
  type FixChildLaunch, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;

function redPr(): OpenPrView {
  return { prNumber: 19102, prUrl: "https://github.com/acme/remudero/pull/19102", taskId: "W1-T19102", headSha: "19102cafe",
    headRefName: "run-W1-T19102-1798282111888", checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: new Date().toISOString(), redRequiredChecks: ["coverage-shard (1/12)"],
    ciFailures: [{ name: "coverage-shard (1/12)", logTail: "Error: a line no test executes" }] } as OpenPrView;
}

const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

/** The production hand-off: a hosted fix child launches over the PR's admission lock, then settles as `childEnds` says. */
async function hostedRound(t: TestContext, childEnds: () => Promise<void>, release: () => void) {
  const { dir: root } = ownedFixtureDir(t, "w1-t19102");
  const rows: Row[] = [];
  const nowMs = Date.now();
  t.after(() => { installDetachedWorkHost(undefined); resetChildWork(); });
  installDetachedWorkHost({
    hosts: new Set(["review", "fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
    spawnFix: async (): Promise<FixChildLaunch> => ({ runId: "work-fix-dispatch-19102", settled: childEnds() }),
  });
  await runSweep([redPr()], {
    ledgerPath: join(root, "ledger.ndjson"), runId: "SWEEP-W1T19102", now: () => nowMs, detachFixWait: true,
    fixAdmissionLockDir: join(root, "fix-admission"),
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ...row }); },
    log: (step, extra) => { rows.push({ step, ...(extra ?? {}) }); },
    claimFixAdmission: () => ({ admitted: true, release, handOff: () => undefined }),
    dispatchFix: () => false,
    arm: () => assert.fail("a red PR must not arm"), close: () => assert.fail("no close is due"),
    escalate: () => assert.fail("nothing is escalated"),
  } as SweepDeps, DEFAULT_SWEEP_POLICY);
  await settle();
  return rows;
}

test("W1-T19102: sweep.fix.admission_release_failed no longer recurs", async (t) => {
  // The child itself fails: its `settled` rejects, but every release step succeeds.
  const rows = await hostedRound(t, () => Promise.reject(new Error("the child exited non-zero")), () => undefined);
  assert.equal(rows.filter((row) => row.step === "sweep.fix.admission_release_failed").length, 0);
});

test("W1-T19102: the symptom is still recorded when its failure occurs", async (t) => {
  // The release itself throws once the child has settled.
  const rows = await hostedRound(t, async () => undefined, () => { throw new Error("release boom"); });
  const failed = rows.filter((row) => row.step === "sweep.fix.admission_release_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.pr_number, 19102);
  assert.equal(failed[0]?.head_sha, "19102cafe");
  assert.equal(failed[0]?.error, "release boom");
});
