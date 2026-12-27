import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import { ledgerLivePath } from "#src/lib/ledger-union.js";
import { repairReceiptFields } from "#src/lib/repair-cost-evidence.js";
import { captureRepositoryFlow } from "#src/lib/repository-flow.js";
import { recordRepositoryFlowChecks } from "#src/lib/repository-flow-history.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const repository = "fixture/quality";
const start = Date.parse("2026-12-20T12:00:00.000Z");
const when = (minutes: number) => fixedClock(start + 60_000 * minutes).iso();
const url = (number: number) => `https://github.com/${repository}/pull/${number}`;
const sha = (n: number) => n.toString(16).padStart(40, "0");

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "repository-flow-quality");
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const ledger = (rows: Record<string, unknown>[]) => writeFileSync(ledgerLivePath(state),
    rows.map(row => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""));
  const pr = (number: number, merged = false) => ({
    number, url: url(number), state: merged ? "MERGED" : "OPEN", createdAt: when(-5),
    updatedAt: when(merged ? 10 : 1), ...(merged ? { mergedAt: when(10) } : {}),
    headRefName: `run-W1-T${number}-123`, headRefOid: sha(number), body: "", autoMergeRequest: null, title: "fixture",
  });
  const cache = createBoardSnapshotCache(root, "fixture", "quality", { clock: fixedClock(Date.parse(when(20))) });
  const capture = async () => (await captureRepositoryFlow(root, state, repository, fixedClock(Date.parse(when(21)))))!;
  return { state, pr, cache, ledger, capture };
}

test("W1-T8707: first-pass quality requires complete initial-head evidence", async t => {
  const { state, pr, cache, ledger, capture } = fixture(t);
  assert.equal(cache.commitOpen!([pr(1)], Date.parse(when(20))), true);
  assert.equal(cache.commitClosed([pr(2, true)]), true);
  ledger([{ step: "pr.opened", lane: "run-task", task_id: "W1-T1", run_id: "run", ts: when(-4), pr_url: url(1), head_sha: sha(1) }]);
  assert.equal(recordRepositoryFlowChecks(state, repository, {
    prNumber: 1, head: sha(1), base: "main", complete: true, observedAt: when(7), requirements: new Map([["test", null]]),
    attempts: [{ id: 12, name: "test", channel: "check", state: "success", endedAt: when(5) }],
  }), undefined);
  const graph = (await capture()).windows[0]!.firstPass!;
  assert.deepEqual(graph, { reason: "missing_initial_head_evidence", cohort: 2, open: 1, coverage: "complete", eligible: 0, passing: 0, unknown: 2 });
});

test("W1-T8707: repair recovery uses verified head clocks and open censoring", async t => {
  const { state, pr, cache, ledger, capture } = fixture(t);
  assert.equal(cache.commitOpen!([pr(1), pr(2)], Date.parse(when(20))), true);
  const round = repairReceiptFields({ prUrl: url(1), roundId: "round-1" });
  ledger([{ ...round, step: "fix.dispatch", ts: when(2), head_sha: sha(1) },
    { ...round, step: "fix.done", ts: when(3), head_sha: sha(1), fix_outcome: "FIXED" }]);
  const sample = (n: number, minutes: number, stateName: string, head = sha(n), complete = true, base = "main") => {
    assert.equal(recordRepositoryFlowChecks(state, repository, { prNumber: n, head, base, complete,
      observedAt: when(minutes), requirements: new Map([["test", null]]),
      attempts: [{ id: minutes + 1, name: "test", channel: "check", state: stateName, endedAt: when(minutes - 1) }] }), undefined);
  };
  sample(1, 1, "failure");
  sample(2, 1, "failure");
  sample(1, 2, "failure");
  sample(1, 5, "success", sha(3), false);
  sample(2, 6, "cancelled");
  sample(2, 8, "success", sha(4), true, "other-policy");
  const before = (await capture()).windows[0]!.repairLatency!;
  assert.equal(before.samples, 0);
  assert.equal(before.censored, 2);
  assert.equal(before.openCensored, 2);
  sample(1, 9, "success", sha(3));
  const after = (await capture()).windows[0]!.repairLatency!;
  assert.equal(after.samples, 1);
  assert.equal(after.censored, 1);
  assert.equal(after.openCensored, 1);
  assert.equal(after.p50Ms, 7 * 60_000);
  assert.equal(after.p90Ms, after.p50Ms);
  assert.equal(after.withExactRound, 1);
});

test("W1-T8707: delivered PR efficiency refuses incompatible cost cohorts", async t => {
  const { state, pr, cache, ledger, capture } = fixture(t);
  const older = { ...pr(4, true), updatedAt: when(-15 * 1440), mergedAt: when(-15 * 1440), createdAt: when(-16 * 1440) };
  assert.equal(cache.commitOpen!([], Date.parse(when(20))), true);
  assert.equal(cache.commitClosed([pr(1, true), pr(2, true), pr(3, true), older]), true);
  const opened = (n: number, run: string, ts = when(3)) => ({ step: "pr.opened", lane: "run-task", task_id: `W1-T${n}`, run_id: run, ts, pr_url: url(n) });
  const cash = { step: "implement.done", ts: when(-8 * 1440), lane: "run-task", task_id: "W1-T1", run_id: "R1", provider: "cash",
    token_usage_state: "observed", total_cost_usd: 0, tokens: { input: 3, output: 4 } };
  ledger([cash, opened(1, "R1"), opened(2, "shared"), { ...opened(2, "shared"), pr_url: "https://github.com/another/repo/pull/2" },
    { ...cash, run_id: "shared", task_id: "W1-T2", total_cost_usd: 99 }, opened(4, "older", when(-16 * 1440)),
    { ...cash, ts: when(2), token_usage_state: "unavailable", total_cost_usd: 0 },
    { ...cash, ts: when(2), provider: "codex", billing_mode: "subscription", notional_cost_usd: 2 },
    { ...cash, ts: when(2), step: "verdict", total_cost_usd: 100 },
    { ...cash, ts: when(2), step: "machine_judge.attempt_spend", total_cost_usd: 100 }]);
  const archive = [cash, { ...cash, run_id: "older", task_id: "W1-T4", ts: when(-16 * 1440 - 1), total_cost_usd: 12 }];
  const rotationStamp = when(-1440).replace(/[:.]/g, "-");
  writeFileSync(join(state, `ledger.${rotationStamp}.ndjson`), archive.map(row => JSON.stringify(row)).join("\n") + "\n");
  const result = await capture();
  assert.equal(result.windows[1]!.efficiency!.providerCashUsd, 12);
  const week = result.windows[0]!.efficiency!;
  assert.equal(week.reason, null);
  assert.equal(week.deliveredPrs, 3);
  assert.equal(week.linkedPrs, 1);
  assert.equal(week.unlinkedPrs, 2);
  assert.equal(week.unlinkedReceipts, 1);
  assert.equal(week.pricedReceipts, 2);
  assert.equal(week.unpricedReceipts, 1);
  assert.equal(week.providerCashUsd, 0);
  assert.equal(week.modeledUsd, 2);
  assert.equal(week.inputTokens, 6);
});
