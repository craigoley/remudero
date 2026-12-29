// W1-T19921: a known-answer case of a paid-route reviewer that starts while the day's cash allowance is used up is refused before
// its model is asked, and it still used up one of its three attempts. It now waits for a day that has the room. The room is read
// by the production port from a real allowance file; only the review itself is a stand-in.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import * as cal from "#src/lib/reviewer-calibration.js";
import { openWeightAllowancePath } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const LUNA: cal.CalibrationModel = { provider: "cash", model: "gpt-6-luna" };
const SOL: cal.CalibrationModel = { provider: "codex", model: "gpt-6.2-sol" };
const TODAY = Date.parse("2026-12-29T14:00:00Z");
const TOMORROW = Date.parse("2026-12-30T00:10:00Z");
const DAILY_CAP_USD = 10;

/** An epoch frozen on twenty escaped defects, and a day's allowance file with `spentUsd` settled in it. */
async function frozenWith(t: TestContext, models: cal.CalibrationModel[]) {
  const root = ownedFixtureDir(t, "calibration-day-allowance").dir;
  const config = { root, dailyCapUsd: DAILY_CAP_USD, workerProviders: { enabled: ["claude", "codex", "cash"] } } as Config;
  const path = openWeightAllowancePath(config);
  mkdirSync(dirname(path), { recursive: true });
  const spend = (spentUsd: number): void => writeFileSync(path, JSON.stringify({ utcDay: "2026-12-29", reservations: {
    earlier: { reservedUsd: spentUsd, settledUsd: spentUsd, deployment: LUNA.model } } }));
  spend(DAILY_CAP_USD);
  let nowMs = TODAY;
  const clock: Clock = { ...fixedClock(TODAY), now: () => nowMs, iso: () => fixedClock(nowMs).iso() };
  const outcomes: cal.CalibrationOutcomeInput[] = [];
  const reviewed = new Map<string, cal.CalibrationReviewedHead>();
  for (let i = 1; i <= 20; i++) {
    const head = i.toString(16).padStart(40, "0");
    outcomes.push({ task_id: `W1-T${9000 + i}`, head_sha: head, merge_sha: (i + 1000).toString(16).padStart(40, "0"), outcome: "reverted" });
    reviewed.set(head, { prUrl: `https://github.com/acme/remudero/pull/${i}`, risk: "high", incumbent: SOL });
  }
  const rows: Array<Record<string, unknown>> = [];
  const ran: string[] = [];
  const of = (step: string) => rows.filter((row) => row.step === step);
  const production = cal.calibrationPorts({ stateDir: join(root, "state"), clock, config, checkoutDir: root, spawnReview: async () => 1,
    ownStartFlag: "--own-start", optionFlags: () => [], readUsage: async () => undefined, splitPriorRows: () => ({ cases: [], results: [] }),
    log: (row) => void rows.push(row), cashCaseReserveUsd: 1, casesPerPass: 1 });
  const ports: cal.ReviewerCalibrationPorts = { ...production,
    readOutcomes: async () => outcomes, readReviewedHeads: async () => reviewed, models: async () => models,
    readPriorRows: async () => ({ cases: of(cal.REVIEW_CALIBRATION_CASE_STEP), results: of(cal.REVIEW_CALIBRATION_RESULT_STEP) }),
    idleSignal: async () => ({ liveness: { state: "up", quiet: true },
      headroom: { billingMode: "subscription", session: { percentUsed: 12 }, weekly: [{ label: "all models", percentUsed: 30 }] } }),
    runCase: async (c, model) => { ran.push(model.model); return { verdict: c.expected, costUsd: 0.2 }; } };
  const pass = () => cal.scoreReviewersAgainstKnownAnswers(ports);
  assert.equal((await pass()).epoch, 1);
  return { pass, ran, spend, path, setNow: (ms: number) => { nowMs = ms; },
    cases: () => of(cal.REVIEW_CALIBRATION_CASE_STEP), refusals: () => of(cal.REVIEW_CALIBRATION_RESULT_STEP).filter((row) => row.outcome === "refused") };
}

test("a known-answer case of a paid-route reviewer waits for a day with room in the cash allowance and keeps its attempts", async (t) => {
  const f = await frozenWith(t, [LUNA]);
  for (let i = 0; i < 4; i++) assert.equal((await f.pass()).ran, 0);
  assert.deepEqual([f.ran, f.cases()], [[], []], "no review starts, and no attempt is recorded");
  assert.match(String(f.refusals()[0]?.reason), /has \$0\.00 left for gpt-6-luna, less than the \$1\.00 a case reserves; it starts again at 2026-12-30T00:00:00/);

  f.setNow(TOMORROW);
  assert.equal((await f.pass()).ran, 1);
  assert.equal(f.cases()[0]?.verdict, "FAIL");
});

test("a paid-route case starts while the day still holds its reservation, and not below it", async (t) => {
  const f = await frozenWith(t, [LUNA]);
  f.spend(DAILY_CAP_USD - 0.99);
  assert.equal((await f.pass()).ran, 0);
  f.spend(DAILY_CAP_USD - 1);
  assert.equal((await f.pass()).ran, 1);
});

test("an allowance that can't be read starts no paid-route case and says why", async (t) => {
  const f = await frozenWith(t, [LUNA]);
  writeFileSync(f.path, "{");
  assert.equal((await f.pass()).ran, 0);
  assert.deepEqual(f.ran, []);
  assert.match(String(f.refusals()[0]?.reason), /the day's cash allowance could not be read: openweight allowance file is unreadable/);
});

test("a used-up cash allowance holds back no case of a subscription reviewer", async (t) => {
  const f = await frozenWith(t, [LUNA, SOL]);
  assert.equal((await f.pass()).ran, 1);
  assert.deepEqual(f.ran, [SOL.model]);
});
