// W1-T15960 — the trusted producer posts security-merge-policy ERROR `unknown: security-analysis-pending` when this
// head's CodeQL check has not completed and no run is in flight within the bound. No source edit supplies that result,
// so a head whose only red is this status waits for it; an independent red still reaches the fix round.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { runSweep, type OpenPrView, type SecurityMergeObservation, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const PENDING = "security-analysis-pending";
const POLICY = "security-merge-policy";
const SHARD = "coverage-shard (5/8)";
const HEAD = "15960a3d0ffee0000000000000000000000000cc";
const PR = 15960;
const TASK = "W1-T15960";
const NOW = Date.parse("2026-12-26T11:00:00Z");
const SAFE: SecurityMergeObservation =
  { headSha: HEAD, decision: { state: "safe", mergeAllowed: true, reason: "trusted-complete-exact-head-no-new-alerts" } };
const STILL_PENDING: SecurityMergeObservation =
  { headSha: HEAD, decision: { state: "unknown", mergeAllowed: false, reason: PENDING } };

const ROOT = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15960-`));
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** `securityMergePolicy` is the shape the REST reader gives the producer's ERROR status (PR-14202's test holds that). */
function view(reds: string[] = [POLICY]): OpenPrView {
  return { prNumber: PR, prUrl: `https://github.com/craigoley/remudero/pull/${PR}`, taskId: TASK, reviewState: "none",
    checksState: "red", unmetCriteria: [], priorStrikes: 0, lastActivityAt: "2026-12-26T10:50:00Z", headSha: HEAD,
    headRefName: `run-${TASK}-1798276656236`, autoMergeArmed: false,
    ciFailures: reds.map((name) => ({ name, logTail: name === POLICY ? "" : "not ok 7" })),
    securityMergePolicy: { state: "unknown", reason: PENDING } };
}

let fixtures = 0;
async function pass(pr: OpenPrView, read: SecurityMergeObservation) {
  const rows: Record<string, unknown>[] = [];
  const fixes: string[][] = [];
  const dispatched: string[] = [];
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
    dispatchFix: async (_pr, evidence) => { fixes.push((evidence.ciFailures ?? []).map((failure) => failure.name)); },
    readSecurityMergeObservation: async () => read,
    dispatchSecurityMergeProducer: async (target) => { dispatched.push(target.headSha); },
    ledgerPath: join(ROOT, `fixture-${fixtures++}.ndjson`), runId: "SWEEP-15960", now: () => NOW,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    log: (step, fields = {}) => { rows.push({ run_id: "SWEEP-15960", step, ...fields }); },
  };
  const result = await runSweep([pr], deps);
  const disposed = rows.filter((row) => row.step === "sweep.disposed").at(-1);
  return { result, fixes, dispatched, disposed };
}

test("policy-only security-analysis-pending waits for exact-head evidence without dispatching a fix", async () => {
  const unsettled = await pass(view(), STILL_PENDING);
  assert.deepEqual(unsettled.result.actions.map(({ disposition, acted }) => [disposition, acted]), [["wait", false]]);
  assert.equal(unsettled.disposed?.blocker, "security-unknown-hold");
  assert.match(String(unsettled.disposed?.reason),
    /^security-merge-policy unknown at this head: security-analysis-pending — waiting for trusted CodeQL evidence at this head — the fresh read still answers unknown: security-analysis-pending/);
  assert.deepEqual([unsettled.fixes, unsettled.dispatched], [[], []]);

  // The wait ends: a settled result at this head re-runs the trusted producer, still with no fix round.
  const settled = await pass(view(), SAFE);
  assert.deepEqual([settled.fixes, settled.dispatched], [[], [HEAD]]);
});

test("independent required failure remains fixable while CodeQL evidence is pending", async () => {
  const policyOnly = await pass(view(), STILL_PENDING);
  assert.deepEqual([policyOnly.disposed?.disposition, policyOnly.fixes.length], ["wait", 0]);

  const independent = await pass(view([SHARD, POLICY]), STILL_PENDING);
  assert.equal(independent.disposed?.disposition, "blocked-fixable");
  assert.equal(independent.fixes.length, 1);
  assert.ok(independent.fixes[0]!.includes(SHARD), String(independent.fixes[0]));
});
