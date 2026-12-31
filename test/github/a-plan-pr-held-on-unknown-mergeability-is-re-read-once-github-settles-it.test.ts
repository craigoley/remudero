import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import * as arm from "#src/lib/arm-auto-merge.js";
import { systemClock } from "#src/lib/clock.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PR = "https://github.com/craigoley/remudero/pull/9138";
const HEAD = "head11165";
const UNKNOWN = { mergeable: "UNKNOWN", mergeableState: "unknown", behindBy: 0 };
type Rows = Array<Record<string, unknown>>;

function clock(t: TestContext) {
  const time = { now: Date.now() };
  t.mock.method(systemClock, "now", () => time.now);
  return time;
}

function scenario(time: { now: number }, rows: Rows, opts: {
  settleRead?: number; state?: string; behindBy?: number; readMs?: number; failRead?: number; green?: boolean;
} = {}) {
  let reads = 0;
  const sleeps: number[] = [];
  const writes: string[] = [];
  const fresh: Array<{ fresh?: true } | undefined> = [];
  const deps: arm.ArmDeps = {
    headSha: () => HEAD, ledgerLines: () => rows,
    readPlanTouch: () => "touched",
    readMergeFacts: (_url, options) => {
      fresh.push(options);
      reads++;
      if (reads > 1) time.now += opts.readMs ?? 0;
      if (reads === opts.failRead) throw new Error("GitHub mergeability read failed");
      return reads >= (opts.settleRead ?? Infinity)
        ? { mergeable: opts.state === "dirty" ? "CONFLICTING" : "MERGEABLE",
          mergeableState: opts.state ?? "clean", behindBy: opts.behindBy ?? 0 }
        : UNKNOWN;
    },
    sleepSync: (ms) => { sleeps.push(ms); time.now += ms; },
    armAuto: () => { writes.push("arm"); }, disableAuto: () => {},
    mergeDirect: () => { writes.push("merge"); }, isMerged: () => false,
    updateBranch: () => { writes.push("update"); return { ok: true }; },
    readChecksGreenReviewed: () => opts.green === true,
    say: () => {},
  };
  const record = (result: arm.ArmAttemptResult) => {
    arm.logArmAttribution((step, extra) => rows.push({ ts: new Date(time.now).toISOString(), step, ...extra }),
      result.outcome, PR, "W1-T11165", "review", { head_sha: HEAD }, undefined, result.directMergePreflight);
    return result;
  };
  return { deps, sleeps, writes, fresh, record, run: () => record(arm.attemptArm(PR, deps, HEAD)) };
}

// A slow GitHub response supplies a sample beyond six seconds even during the cold-start retries.
function observeSettle(time: { now: number }, rows: Rows, ms: number) {
  const h = scenario(time, rows, { settleRead: 2, readMs: ms - 2_000 });
  assert.equal(h.run().outcome, "direct-merged");
  assert.equal(rows.findLast((row) => row.step === "automerge.plan_pr_mergeability_settled")?.settle_ms, ms);
}

describe("test/github/a-plan-pr-held-on-unknown-mergeability-is-re-read-once-github-settles-it.test.ts", () => {
  for (const state of ["clean", "behind", "unstable", "has_hooks", "blocked"]) {
    test(`W1-T11165 criterion 1: a learned wait reaches ${state} in the review's async arm`, async (t) => {
      const time = clock(t);
      const rows: Rows = [];
      observeSettle(time, rows, 21_000);
      const h = scenario(time, rows, { settleRead: 7, state, behindBy: state === "behind" ? 2 : 0, green: true });
      const result = h.record(await arm.attemptArmAsync(PR, h.deps, HEAD));
      assert.equal(result.outcome, state === "behind" ? "direct-merge-updated" : "direct-merged");
      assert.deepEqual(h.writes, [state === "behind" ? "update" : "merge"]);
      assert.deepEqual(h.sleeps, [2_000, 2_000, 2_000, 2_000, 4_000, 8_000]);
      assert.deepEqual(h.fresh, [undefined, ...Array.from({ length: 6 }, () => ({ fresh: true }))]);
      const settled = rows.findLast((row) => row.step === "automerge.plan_pr_mergeability_settled");
      assert.equal(settled?.settle_ms, 20_000);
      assert.equal(settled?.behind_by, state === "behind" ? 2 : 0);
    });
  }

  test("W1-T20303 criterion 1: a learned wait that settles cleanly merges with the direct-merge remedy and its wait fields", async (t) => {
    const time = clock(t);
    const rows: Rows = [];
    observeSettle(time, rows, 21_000);
    const clean = scenario(time, rows, { settleRead: 7 });
    const merged = clean.record(await arm.attemptArmAsync(PR, clean.deps, HEAD));
    assert.equal(merged.outcome, "direct-merged");
    assert.deepEqual(clean.writes, ["merge"]);
    assert.equal(merged.directMergePreflight?.remedy, "direct-merge");
    assert.deepEqual(merged.directMergePreflight?.planPrMergeability,
      { waitMs: 21_000, waitSource: "p90", settleMs: 20_000, behindBy: 0 });

    // GitHub can report the PR merged when a branch update loses the race to a merge.
    const behind = scenario(time, rows, { settleRead: 7, state: "behind", behindBy: 2, green: true });
    let updateAttempted = false;
    behind.deps.updateBranch = () => {
      updateAttempted = true;
      return { ok: false };
    };
    behind.deps.isMerged = () => updateAttempted;
    const confirmed = behind.record(await arm.attemptArmAsync(PR, behind.deps, HEAD));
    assert.equal(confirmed.outcome, "direct-merged");
    assert.equal(confirmed.directMergePreflight?.mergedBeforeUpdate, true);
    assert.deepEqual(confirmed.directMergePreflight?.planPrMergeability,
      { waitMs: 21_000, waitSource: "p90", settleMs: 20_000, behindBy: 2 });
    assert.equal(confirmed.directMergePreflight?.remedy, "direct-merge");
  });

  test("W1-T20303 criterion 2: a still-unknown head after its learned wait stays held with remedy mergeability-unknown and its wait measurement", (t) => {
    const time = clock(t);
    const rows: Rows = [];
    observeSettle(time, rows, 21_000);
    const unknown = scenario(time, rows);
    const startedAt = time.now;
    const held = unknown.run();
    assert.equal(held.outcome, "plan-pr-held");
    assert.equal(held.directMergePreflight?.remedy, "mergeability-unknown");
    assert.deepEqual(held.directMergePreflight?.planPrMergeability, { waitMs: 21_000, waitSource: "p90" });
    assert.equal(time.now - startedAt, 21_000);
    assert.deepEqual(unknown.writes, []);
  });

  test("W1-T11165 criterion 2: fallback reads ledger their measured settle time and behind_by, and the next arm learns their p90", (t) => {
    const time = clock(t);
    const rows: Rows = [];
    const first = scenario(time, rows, { settleRead: 2, state: "behind", behindBy: 5, readMs: 19_000, green: true });
    assert.equal(first.run().outcome, "direct-merge-updated");
    const settled = rows.find((row) => row.step === "automerge.plan_pr_mergeability_settled");
    assert.equal(settled?.settle_ms, 21_000);
    assert.equal(settled?.behind_by, 5);
    assert.equal(settled?.prior_head_sha, HEAD);
    assert.equal(settled?.mergeability_wait_source, "fallback");
    assert.equal(settled?.mergeability_wait_ms, 6_000);
    assert.equal(settled?.lane, "review");
    assert.equal(settled?.pr_url, undefined, "a PR address would make it a cost row");
    const next = scenario(time, rows, { settleRead: 8 });
    assert.equal(next.run().outcome, "direct-merged");
    assert.deepEqual(next.sleeps, [2_000, 2_000, 2_000, 2_000, 4_000, 8_000, 1_000]);
    assert.equal(rows.findLast((row) => row.step === "automerge.plan_pr_mergeability_settled")?.mergeability_wait_source, "p90");
  });

  test("W1-T11165 criterion 2: nearest-rank p90 ignores other steps and unusable samples", (t) => {
    const time = clock(t);
    const rows: Rows = [];
    assert.equal(arm.measuredPlanPrSettleWait(rows), undefined);
    for (const ms of [20_000, 2_000, 18_000, 4_000, 16_000, 6_000, 14_000, 8_000, 12_000, 10_000]) {
      observeSettle(time, rows, ms);
    }
    assert.equal(arm.measuredPlanPrSettleWait(rows), 18_000);
    const step = "automerge.plan_pr_mergeability_settled";
    assert.equal(arm.measuredPlanPrSettleWait([
      { step: "automerge.plan_pr_held", settle_ms: 999_999 },
      ...[undefined, "20000", NaN, Infinity, -1].map((settle_ms) => ({ step, settle_ms })),
    ]), undefined);
    assert.equal(arm.measuredPlanPrSettleWait([{ step, settle_ms: 0 }]), 0);
  });

  test("W1-T11165 criterion 2: emitted settle samples survive rotation and teach the next arm", (t) => {
    const time = clock(t);
    const dir = ownedFixtureDir(t, "plan-pr-settle-retention").dir;
    const path = join(dir, "ledger.ndjson");
    const first = scenario(time, [], { settleRead: 2, readMs: 19_000 }).run();
    arm.logArmAttribution((step, extra) => appendLedger(path,
      { run_id: "review-plan-pr", task_id: "W1-T11165", step, ...extra },
      { ceilingBytes: Number.MAX_SAFE_INTEGER }),
    first.outcome, PR, "W1-T11165", "review", { head_sha: HEAD }, undefined, first.directMergePreflight);
    assert.equal(arm.measuredPlanPrSettleWait(readLedgerLines(path)), 21_000);
    for (let i = 0; i < 50; i++) {
      appendLedger(path, { run_id: "sweep", task_id: "SWEEP", step: "ci.polling", detail: "x".repeat(256) },
        { ceilingBytes: Number.MAX_SAFE_INTEGER });
    }
    assert.equal(rotateLedger(path, { ceilingBytes: 4_000 }).rotated, true);
    const live = readLedgerLines(path);
    assert.equal(live.some((row) => row.step === "ci.polling"), false, "control: rotation archived ordinary rows");
    assert.equal(arm.measuredPlanPrSettleWait(live), 21_000);
    const next = scenario(time, live, { settleRead: 8 });
    assert.equal(next.run().outcome, "direct-merged");
    assert.deepEqual(next.sleeps, [2_000, 2_000, 2_000, 2_000, 4_000, 8_000, 1_000]);
  });

  test("W1-T11165 criterion 2: without settled rows the hold says fallback and keeps exactly three re-reads", (t) => {
    const time = clock(t);
    const rows: Rows = [];
    const h = scenario(time, rows);
    assert.equal(h.run().outcome, "plan-pr-held");
    assert.deepEqual(h.sleeps, [2_000, 2_000, 2_000]);
    assert.deepEqual(h.writes, []);
    const held = rows.find((row) => row.step === "automerge.plan_pr_held");
    assert.equal(held?.mergeability_wait_source, "fallback");
    assert.equal(held?.mergeability_wait_ms, 6_000);
    assert.equal(rows.some((row) => row.step === "automerge.plan_pr_mergeability_settled"), false);
  });

  test("W1-T11165 criterion 3: a still-unknown head spends the learned wait then holds unarmed with the same remedy and escalation bound", (t) => {
    const time = clock(t);
    const rows: Rows = [];
    observeSettle(time, rows, 21_000);
    const h = scenario(time, rows);
    const result = h.run();
    assert.equal(result.outcome, "plan-pr-held");
    assert.equal(result.directMergePreflight?.remedy, "mergeability-unknown");
    assert.deepEqual(h.sleeps, [2_000, 2_000, 2_000, 2_000, 4_000, 8_000, 1_000]);
    assert.deepEqual(h.writes, []);
    const held = rows.findLast((row) => row.step === "automerge.plan_pr_held");
    assert.equal(held?.mergeability_wait_ms, 21_000);
    assert.equal(held?.mergeability_wait_source, "p90");
    assert.equal(held?.mergeability_unknown_elapsed_ms, 0);
    assert.equal(held?.prior_head_sha, HEAD);
    assert.equal(arm.PLAN_PR_UNKNOWN_HOLD_BOUND_MS, 600_000);
    time.now += 600_000 - 21_000;
    const aged = scenario(time, rows);
    assert.equal(aged.run().directMergePreflight?.reason, "plan_pr_mergeability_unknown_bound");
    assert.deepEqual(aged.writes, []);
    const escalated = rows.findLast((row) => row.step === "automerge.plan_pr_mergeability_unknown_escalated");
    assert.equal(escalated?.mergeability_unknown_elapsed_ms, 600_000);
    assert.equal(escalated?.remedy, "operator");
    assert.equal(scenario(time, rows).run().directMergePreflight?.reason, "plan_pr_mergeability_unknown_already_escalated");
  });

  test("a learned re-read failure carries its reason and does not manufacture a settle sample", (t) => {
    const time = clock(t);
    const rows: Rows = [];
    observeSettle(time, rows, 21_000);
    const h = scenario(time, rows, { failRead: 5 });
    const result = h.run();
    assert.equal(result.outcome, "plan-pr-held");
    assert.equal(result.directMergePreflight?.remedy, "retry-later");
    assert.equal(result.directMergePreflight?.error, "GitHub mergeability read failed");
    assert.deepEqual(h.writes, []);
    assert.deepEqual(h.sleeps, [2_000, 2_000, 2_000, 2_000]);
    assert.equal(rows.filter((row) => row.step === "automerge.plan_pr_mergeability_settled").length, 1);
  });

  for (const state of ["dirty", "blocked"]) {
    test(`settling to ${state} still ledgers the measurement without granting a merge`, (t) => {
      const time = clock(t);
      const rows: Rows = [];
      const h = scenario(time, rows, { settleRead: 2, state });
      assert.equal(h.run().outcome, "plan-pr-held");
      assert.deepEqual(h.writes, []);
      assert.deepEqual(h.sleeps, [2_000]);
      assert.equal(rows.find((row) => row.step === "automerge.plan_pr_mergeability_settled")?.settle_ms, 2_000);
    });
  }

  test("a short learned wait preserves the original retries and a known first read needs none", (t) => {
    const time = clock(t);
    const rows: Rows = [];
    observeSettle(time, rows, 2_000);
    const unknown = scenario(time, rows);
    assert.equal(unknown.run().outcome, "plan-pr-held");
    assert.deepEqual(unknown.sleeps, [2_000, 2_000, 2_000]);
    const known = scenario(time, rows, { settleRead: 1 });
    assert.equal(known.run().outcome, "direct-merged");
    assert.deepEqual(known.sleeps, []);
    assert.equal(rows.filter((row) => row.step === "automerge.plan_pr_mergeability_settled").length, 1);
  });
});
