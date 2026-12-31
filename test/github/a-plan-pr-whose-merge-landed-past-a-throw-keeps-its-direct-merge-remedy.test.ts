import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import * as arm from "#src/lib/arm-auto-merge.js";
import { systemClock } from "#src/lib/clock.js";

const PR = "https://github.com/craigoley/remudero/pull/9138";
const HEAD = "head20485";
const UNKNOWN = { mergeable: "UNKNOWN", mergeableState: "unknown", behindBy: 0 };
type Rows = Array<Record<string, unknown>>;

function clock(t: TestContext) {
  const time = { now: Date.now() };
  t.mock.method(systemClock, "now", () => time.now);
  return time;
}

function scenario(time: { now: number }, rows: Rows, opts: { settleRead?: number; readMs?: number } = {}) {
  let reads = 0;
  const writes: string[] = [];
  const deps: arm.ArmDeps = {
    headSha: () => HEAD, ledgerLines: () => rows,
    readPlanTouch: () => "touched",
    readMergeFacts: () => {
      reads++;
      if (reads > 1) time.now += opts.readMs ?? 0;
      return reads >= (opts.settleRead ?? Infinity)
        ? { mergeable: "MERGEABLE", mergeableState: "clean", behindBy: 0 }
        : UNKNOWN;
    },
    sleepSync: (ms) => { time.now += ms; },
    armAuto: () => { writes.push("arm"); }, disableAuto: () => {},
    mergeDirect: () => { writes.push("merge"); },
    isMerged: () => false,
    updateBranch: () => { writes.push("update"); return { ok: true }; },
    readChecksGreenReviewed: () => false,
    say: () => {},
  };
  const record = (result: arm.ArmAttemptResult) => {
    arm.logArmAttribution((step, extra) => rows.push({ ts: new Date(time.now).toISOString(), step, ...extra }),
      result.outcome, PR, "W1-T20485", "review", { head_sha: HEAD }, undefined, result.directMergePreflight);
    return result;
  };
  return { deps, writes, record, run: () => record(arm.attemptArm(PR, deps, HEAD)) };
}

function observeSettle(time: { now: number }, rows: Rows, ms: number) {
  const h = scenario(time, rows, { settleRead: 2, readMs: ms - 2_000 });
  assert.equal(h.run().outcome, "direct-merged");
  assert.equal(rows.findLast((row) => row.step === "automerge.plan_pr_mergeability_settled")?.settle_ms, ms);
}

async function landedPastThrow(t: TestContext) {
  const time = clock(t);
  const rows: Rows = [];
  observeSettle(time, rows, 21_000);
  const h = scenario(time, rows, { settleRead: 7 });
  h.deps.mergeDirect = () => { h.writes.push("merge"); throw new Error("post-merge step failed"); };
  h.deps.isMerged = () => h.writes.includes("merge");
  const result = h.record(await arm.attemptArmAsync(PR, h.deps, HEAD));
  return { h, result, rows };
}

describe("test/github/a-plan-pr-whose-merge-landed-past-a-throw-keeps-its-direct-merge-remedy.test.ts", () => {
  test("W1-T20485 criterion 1: a landed merge past a post-merge throw keeps the direct-merge remedy", async (t) => {
    const { result } = await landedPastThrow(t);
    assert.equal(result.outcome, "direct-merged");
    assert.equal(result.directMergePreflight?.remedy, "direct-merge");
  });

  test("W1-T20485 criterion 2: a landed merge past a post-merge throw is written once and not reported as failed", async (t) => {
    const { h, result, rows } = await landedPastThrow(t);
    assert.deepEqual(h.writes, ["merge"]);
    assert.notEqual(result.outcome, "direct-merge-failed");
    assert.equal(result.directMergePreflight?.error, undefined);
    assert.equal(rows.some((row) => row.step === "automerge.direct_merge_failed"), false);
  });
});
