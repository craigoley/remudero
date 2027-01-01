import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { ciFrictionCauseKey, ciFrictionGardenSpec, ciFrictionRoundsFromLedger, gitCiFrictionOwnerSearch, priceCiFrictionCauses,
  type CiFrictionInventory } from "#src/lib/ci-friction-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import { ciFrictionShadowPass } from "#src/lib/garden-registry.js";
import { overseerRowCut, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { measureGoal } from "#src/lib/goals.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const now = Date.now();
const repository = "acme/consumer";
const scorecardStep = "ci-friction.scorecard";
const ladderDepth = 8;

function checkRounds(count: number, ts: string, growingMinutes = 2): LedgerRecord[] {
  return Array.from({ length: count }, (_, rank) => {
    const pr = rank + 1;
    const run_id = `run-${pr}`;
    const minutes = rank < ladderDepth ? 20 - rank : rank === ladderDepth ? growingMinutes : 0.1;
    return [
      { step: "pr.opened", run_id, ts, pr_url: `https://github.com/${repository}/pull/${pr}` },
      { step: "fix.dispatch", run_id, ts, mode: "ci-log", round: 1, elapsed_ms: minutes * 60_000,
        ci_failures: [{ check: `check-${pr}`, job_id: String(1000 + pr) }] },
    ];
  }).flat();
}

function selfScorecard(stateDir: string, at: number, inv: CiFrictionInventory): LedgerRecord {
  const clock = fixedClock(at);
  const spec = ciFrictionGardenSpec({ stateDir, repoRoot: stateDir, clock, log: () => {},
    openWorkspace: () => assert.fail("unexpected filing") }, {
    ledgerRecords: () => [], planState: () => ({ tasks: [] }), ownerSearch: gitCiFrictionOwnerSearch(() => ""),
    mintTaskId: () => assert.fail("unexpected reservation"),
  });
  return JSON.parse(JSON.stringify({ step: scorecardStep, ts: clock.iso(), ...spec.scorecard!(inv, { acting: [], actions: [] }) }));
}

test("W1-T20454: a scorecard over 2,000 causes is as large as one over 20", (t) => {
  const stateDir = ownedFixtureDir(t, "ci-friction-scorecard").dir;
  const cards = [20, 2000].map((count) => {
    const rounds = ciFrictionRoundsFromLedger(checkRounds(count, fixedClock(now).iso()));
    const priced = priceCiFrictionCauses(rounds);
    assert.equal(priced.length, count);
    const card = selfScorecard(stateDir, now, { rounds, priced, ladder: [] });
    assert.equal(card.causes, count);
    return { card, sample: JSON.parse(JSON.stringify(priced.slice(0, ladderDepth + 1))) };
  });

  const sizes = cards.map(({ card: { causes, total_minutes, priced_minutes, ...rest } }) => Buffer.byteLength(JSON.stringify(rest)));
  assert.equal(sizes[0], sizes[1]);
  for (const { card, sample } of cards) assert.deepEqual(card.priced, sample);
});

test("W1-T20454: the goal figure adds up every cause, and an old scorecard still gives its own sum", (t) => {
  const stateDir = ownedFixtureDir(t, "ci-friction-goal").dir;
  const rounds = ciFrictionRoundsFromLedger(checkRounds(20, fixedClock(now).iso()));
  const priced = priceCiFrictionCauses(rounds);
  const card = selfScorecard(stateDir, now, { rounds, priced, ladder: [] });
  const sum = priced.reduce((total, price) => total + price.minutes, 0);
  const legacy = { step: scorecardStep, total_minutes: 99, priced: [{ minutes: 5 }, { minutes: 2 }] };

  assert.equal(measureGoal("ci-friction-minutes", [legacy, card]), sum);
  assert.equal(card.priced_minutes, sum);
  assert.equal(card.total_minutes, 135.1);
  assert.equal(measureGoal("ci-friction-minutes", [legacy]), 7);
  for (const invalid of [-1, Infinity, NaN, "42"]) {
    assert.equal(measureGoal("ci-friction-minutes", [{ ...legacy, priced_minutes: invalid }]), 7);
  }
  assert.equal(measureGoal("ci-friction-minutes", [{ ...legacy, priced_minutes: 0 }]), 0);
  assert.equal(measureGoal("ci-friction-minutes", [legacy, { step: scorecardStep, priced: [], priced_minutes: 42 }]), null);
});

test("W1-T20454: a shadow scorecard lists the same few causes and carries the same sum", async (t) => {
  t.mock.method(Date, "now", () => now);
  const records = checkRounds(20, fixedClock(now).iso());
  const ledger = writeLedger(records, { scope: t });
  const rounds = ciFrictionRoundsFromLedger(records);
  const priced = priceCiFrictionCauses(rounds);
  const self = selfScorecard(ledger.dir, now, { rounds, priced, ladder: [] });
  const events: LedgerRecord[] = [];
  await ciFrictionShadowPass(ledger.dir, ledger.dir, repository, (step, fields) => {
    events.push(JSON.parse(JSON.stringify({ step, ...fields })));
  }, () => "")();

  const [shadow] = events;
  assert.equal(events.length, 1);
  assert.equal(shadow?.step, scorecardStep);
  assert.equal(shadow?.repository, repository);
  assert.equal(shadow?.mode, "shadow");
  assert.equal(shadow?.causes, 20);
  assert.equal(shadow?.total_minutes, self.total_minutes);
  assert.deepEqual(shadow?.priced, JSON.parse(JSON.stringify(priced.slice(0, ladderDepth + 1))));
  assert.deepEqual(shadow?.priced, self.priced);
  assert.equal(shadow?.priced_minutes, priced.reduce((total, price) => total + price.minutes, 0));
  assert.equal(shadow?.priced_minutes, self.priced_minutes);
});

test("W1-T20454: invariant: the overseer names the same growing cause and the same settled causes above it", (t) => {
  const stateDir = ownedFixtureDir(t, "ci-friction-stall").dir;
  const passes = [2, 3, 4].map((minutes, index) => {
    const at = now - (2 - index) * 3_600_000;
    const rounds = ciFrictionRoundsFromLedger(checkRounds(20, fixedClock(at).iso(), minutes));
    const priced = priceCiFrictionCauses(rounds);
    const ladder = priced.slice(0, ladderDepth).map((price) => ({ cause: ciFrictionCauseKey(price.cause), minutes: price.minutes, state: "in_progress" as const }));
    const card = selfScorecard(stateDir, at, { rounds, priced, ladder });
    return { card, before: { ...card, priced } };
  });

  const stall = (rows: LedgerRecord[]) => {
    const events: Array<Record<string, unknown>> = [];
    runGardenerOverseer({ stateDir: ownedFixtureDir(t, "ci-friction-overseer").dir, clock: fixedClock(now),
      readRows: () => rows.map(overseerRowCut()), stateMtime: () => undefined, registeredGardenNames: () => [],
      log: (step, fields = {}) => { if (step === "gardener_overseer.stalled_cause") events.push(fields); },
    });
    assert.equal(events.length, 1);
    return events[0]!;
  };
  const before = stall(passes.map((pass) => pass.before));
  const stalled = stall(passes.map((pass) => pass.card));
  assert.deepEqual(stalled, before);
  assert.equal(stalled.cause, "check:ci-log:check-9");
  assert.deepEqual(stalled.settled_causes, Array.from({ length: ladderDepth }, (_, i) => `check:ci-log:check-${i + 1}`));
  assert.deepEqual(stalled.costs, [2, 3, 4]);
  for (const { card } of passes) assert.equal((card.priced as unknown[]).length, ladderDepth + 1);
});
