import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { captureGardenerSpendSource, foldGardenerSpend, type GardenerSpendSource } from "#src/lib/gardener-spend.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const repository = "fixture/repo";
const at = new Date().toISOString();
const observedAt = new Date(Date.parse(at) + 1000).toISOString();
const clock = fixedClock(Date.parse(observedAt));
const passId = "12345678-1234-4123-8123-123456789abc";
const origin = { state: "linked", version: 1, name: "config", passId } as const;
const parent = { ts: at, step: "garden.lifecycle", name: "config", passId, repository,
  daemon_run_id: "daemon-1", phase: "completed", exit: 0 };
const child = { ts: at, step: "implement.done", run_id: "garden-child", total_cost_usd: 2, gardener_origin: origin };
const ordinary = { ts: at, step: "implement.done", run_id: "ordinary-child", total_cost_usd: 99 };
const runtime = { version: 1, repository, daemonRunId: "daemon-1", codeSha: null,
  configuredAt: at, observedAt: at, gardens: [{ name: "config", enabled: true, scope: "repository",
    cadenceMs: 1000, phase: "scheduled", observedAt: at, passId: null, nextDueAt: null,
    queueMs: null, executionMs: null, exit: null, reason: null, attempts: 1, completions: 1,
    failures: 0, lastCompletedAt: null, lastSuccessAt: null, lastFailureAt: null }] };

async function capture(t: TestContext, rows: Record<string, unknown>[], readClock: Clock = clock) {
  const ledger = writeLedger(rows, { scope: t });
  writeFileSync(join(ledger.dir, "gardener-runtime.json"), JSON.stringify(runtime));
  const source = await captureGardenerSpendSource(ledger.dir, readClock);
  return { ledger, source, spend: foldGardenerSpend(source, repository, observedAt) };
}

function legacySpend(extra: NonNullable<GardenerSpendSource["receipts"]>) {
  return foldGardenerSpend({ runtime, observedAt, corpusComplete: true, receipts: [
    { identity: "parent", ts: at, step: parent.step, name: parent.name, passId,
      repository, daemonRunId: parent.daemon_run_id, phase: parent.phase, exit: parent.exit },
    { identity: "child", ts: at, step: child.step, origin, cost: child.total_cost_usd },
    ...extra,
  ] }, repository, observedAt);
}

test("W1-T19322 criterion 1: an ordinary produced row is not counted as unlinked", async t => {
  for (const scope of [{}, { repository }, { daemon_run_id: "daemon-1" },
    { repository: "other/repo", daemon_run_id: "another-daemon" }]) {
    const { spend } = await capture(t, [parent, child, { ...ordinary, ...scope }]);
    assert.equal(spend.counts.unlinked, 0);
    assert.deepEqual(spend.counts, { priced: 1, unpriced: 0, unlinked: 0 });
  }
  assert.equal(legacySpend([{ identity: "ordinary", ts: at, step: ordinary.step, cost: 99 }]).counts.unlinked, 0);
});

test("W1-T19322 criterion 2: an ordinary produced row does not withhold a complete garden total", async t => {
  const { spend } = await capture(t, [parent, child, ordinary]);
  const legacy = legacySpend([{ identity: "ordinary", ts: at, step: ordinary.step, cost: 99 }]);
  for (const result of [spend, legacy]) {
    assert.equal(result.state, "complete");
    assert.equal(result.totalUsd, 2);
    assert.equal(result.gardens[0]!.totalUsd, 2);
    assert.equal(result.coverage.retainedCorpus, "complete");
  }
});

test("W1-T19322 criterion 3: ordinary produced rows past the identity bound do not over-budget the capture", async t => {
  const linked = Array.from({ length: 16383 }, (_, i) => ({ ...child, run_id: `garden-child-${i}` }));
  const extras = Array.from({ length: 3 }, (_, i) => ({ ...ordinary, run_id: `ordinary-child-${i}` }));
  const { ledger, source, spend } = await capture(t, [parent, ...linked, ...extras]);
  assert.equal(source.reason, undefined);
  assert.equal(spend.state, "complete");
  assert.equal(spend.totalUsd, 32766);
  assert.deepEqual(spend.counts, { priced: 16383, unpriced: 0, unlinked: 0 });
  ledger.append([{ ...ordinary, ts: new Date(Date.parse(observedAt) + 1000).toISOString() }]);
  const future = await captureGardenerSpendSource(ledger.dir, clock);
  assert.equal(future.reason, undefined);
  assert.equal(future.corpusComplete, false, "ordinary future evidence still matters at the identity bound");
  assert.equal(foldGardenerSpend(future, repository, observedAt).totalUsd, null);
});

test("W1-T19322 criterion 4: a stamped row that no pass claims still counts unlinked and withholds the total", async t => {
  const { spend } = await capture(t, [parent, child, ordinary,
    { ...child, run_id: "unclaimed-child", gardener_origin: { ...origin, passId: "22345678-1234-4123-8123-123456789abc" } }]);
  assert.equal(spend.counts.unlinked, 1);
  assert.equal(spend.state, "partial");
  assert.equal(spend.totalUsd, null);
  assert.equal(spend.gardens[0]!.totalUsd, null);
  assert.equal(spend.pricedSubtotalUsd, 2);
  for (const malformed of [{ gardener_origin: null }, { gardener_origin: { ...origin, version: 0 } },
    { repository: 42 }, { daemon_run_id: [] }]) {
    const rejected = await capture(t, [parent, child, { ...ordinary, ...malformed }]);
    assert.equal(rejected.spend.counts.unlinked, 1);
    assert.equal(rejected.spend.totalUsd, null);
  }
});

test("W1-T19322 criterion 5: a cost-free row linked to its exact pass still counts unpriced and withholds the total", async t => {
  const { spend } = await capture(t, [parent, child, ordinary,
    { ...child, run_id: "unpriced-child", total_cost_usd: undefined }]);
  assert.deepEqual(spend.counts, { priced: 1, unpriced: 1, unlinked: 0 });
  assert.equal(spend.state, "partial");
  assert.equal(spend.totalUsd, null);
  assert.equal(spend.gardens[0]!.totalUsd, null);
  assert.equal(spend.gardens[0]!.pricedSubtotalUsd, 2);
});

test("W1-T19322 criterion 6: an ordinary produced row never changes a garden's priced subtotal or pass count", async t => {
  const control = await capture(t, [parent, child]);
  for (const row of [ordinary, { ...ordinary, total_cost_usd: undefined }, { ...ordinary, total_cost_usd: 0 }]) {
    const { source, spend } = await capture(t, [parent, child, row]);
    assert.ok(source.compact);
    assert.deepEqual(source.compact.passes, control.source.compact!.passes);
    assert.equal(source.compact.passes.length, 1);
    assert.equal(spend.pricedSubtotalUsd, 2);
    assert.deepEqual(spend.gardens, control.spend.gardens);
    assert.deepEqual(spend.counts, control.spend.counts);
  }
});

test("W1-T19322 criterion 7: an ordinary produced row stamped after the read clock still leaves the corpus partial", async t => {
  const future = { ...ordinary, run_id: "future", ts: new Date(Date.parse(observedAt) + 1000).toISOString() };
  const { source, spend } = await capture(t, [parent, child, ordinary, future]);
  assert.equal(source.corpusComplete, false);
  assert.equal(spend.coverage.retainedCorpus, "partial");
  assert.equal(spend.state, "partial");
  assert.equal(spend.totalUsd, null);
  assert.equal(spend.pricedSubtotalUsd, 2);
  assert.equal(spend.counts.unlinked, 0);
  const later = { ...future, ts: new Date(Date.parse(observedAt) + 100).toISOString() };
  const readClock = { ...clock, now: () => Date.parse(observedAt) + 500 };
  const earlierWindow = await capture(t, [parent, child, later], readClock);
  assert.equal(earlierWindow.source.corpusComplete, true);
  assert.equal(earlierWindow.spend.totalUsd, 2);
});
