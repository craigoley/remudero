import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Config } from "../src/lib/config.js";
import {
  DECISION_MODEL_CASH_SOURCE, OPENWEIGHT_ALLOWANCE_FILENAME, OpenWeightAllowanceExhaustedError, decisionShareUsd,
  openWeightReservationUsd, readOpenWeightAllowance, reserveOpenWeightBudget, settleOpenWeightBudget,
  type OpenWeightAllowanceState,
} from "../src/lib/worker-provider.js";

// W1-T14846: fixed-option decision requests keep a measured share of the daily cash cap.
const DEPLOYMENT = "gpt-oss-120b";
const DAY = "2026-11-21";
const ISO = `${DAY}T12:00:00.000Z`;
const SMALL = { requestBodyBytes: 200, outputTokenCeiling: 16 };
const SMALL_USD = openWeightReservationUsd(DEPLOYMENT, SMALL.requestBodyBytes, 0, SMALL.outputTokenCeiling);

function fixture(t: TestContext, state: Partial<OpenWeightAllowanceState> = {}): { config: Config; path: string } {
  const root = mkdtempSync(join(tmpdir(), "rmd-decision-share-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  const path = join(root, "state", OPENWEIGHT_ALLOWANCE_FILENAME);
  writeFileSync(path, JSON.stringify({ utcDay: DAY, reservations: {}, ...state }));
  const config = { root, claudeBin: "/unused", dailyCapUsd: { normal: 10, squeezed: 50 }, workerProviders: { enabled: ["cash"] } } as Config;
  return { config, path };
}

/** One settled reservation of `usd` that other (non-decision) traffic made today. */
function spent(usd: number, squeezed: boolean): OpenWeightAllowanceState["reservations"] {
  return { [`other-${usd}`]: { reservedUsd: usd, settledUsd: usd, deployment: DEPLOYMENT, ...(squeezed ? { squeezed: true } : {}) } };
}

function refusalLimit(run: () => unknown): string {
  try { run(); } catch (error) {
    assert.ok(error instanceof OpenWeightAllowanceExhaustedError, String(error));
    return error.limit;
  }
  assert.fail("the reservation was admitted");
}

test("W1-T14846 criterion 1: a decision request is admitted inside its share", (t) => {
  // 2026-11-21 shape: squeeze traffic committed $28 of the $50 squeeze-day cap, past the $10 normal cap.
  const { config } = fixture(t, { reservations: spent(28, true) });
  const decision = reserveOpenWeightBudget(config, { requestId: "decision-1", deployment: DEPLOYMENT, atIso: ISO, ...SMALL,
    source: DECISION_MODEL_CASH_SOURCE });
  assert.ok(decision.reservedUsd > 0 && decision.reservedUsd < 0.05);
  // The same normal-posture request from any other caller is still held to the normal cap.
  assert.equal(refusalLimit(() => reserveOpenWeightBudget(config, { requestId: "other-1", deployment: DEPLOYMENT, atIso: ISO, ...SMALL })), "fleet");
});

test("W1-T14846 criterion 2: other traffic cannot spend the unused share", (t) => {
  const wantUsd = openWeightReservationUsd(DEPLOYMENT, 1_000);
  assert.ok(wantUsd > 0 && wantUsd < 9);
  // A squeeze day: fits the $50 squeeze-day cap by one cent, but only by spending the $0.05 share no
  // decision request has used.
  const { config } = fixture(t, { reservations: spent(50 - wantUsd - 0.01, true) });
  assert.equal(refusalLimit(() => reserveOpenWeightBudget(config, { requestId: "large", deployment: DEPLOYMENT,
    requestBodyBytes: 1_000, atIso: ISO, squeezed: true })), "decision-share");
  // The observation reports the share and its unused part.
  const share = readOpenWeightAllowance(config, { deployments: [DEPLOYMENT], atIso: ISO }).decisionShare;
  assert.deepEqual({ shareUsd: share.shareUsd, unusedUsd: share.unusedUsd }, { shareUsd: 0.05, unusedUsd: 0.05 });
});

test("W1-T14846 guard: on a normal day an ordinary request is admitted exactly as before", (t) => {
  // The same one-cent margin as criterion 2, but under the normal cap with no squeeze in force: nothing
  // is held back, so the request is admitted and the observed headroom is the plain cap less committed.
  const wantUsd = openWeightReservationUsd(DEPLOYMENT, 1_000);
  const committedUsd = 10 - wantUsd - 0.01;
  const { config } = fixture(t, { reservations: spent(committedUsd, false) });
  const before = readOpenWeightAllowance(config, { deployments: [DEPLOYMENT], atIso: ISO }).deployments[0]!;
  assert.equal(before.limit, "fleet");
  assert.ok(Math.abs(before.remainingUsd - (10 - committedUsd)) < 1e-12);
  const admitted = reserveOpenWeightBudget(config, { requestId: "large", deployment: DEPLOYMENT, requestBodyBytes: 1_000, atIso: ISO });
  assert.equal(admitted.capUsd, 10);
  assert.equal(admitted.reservedUsd, wantUsd);
});

test("W1-T14846 criterion 3: the share is measured from settled decision spend", (t) => {
  const state = (decisionDailyUsd?: Record<string, number>): OpenWeightAllowanceState => ({ utcDay: DAY, reservations: {},
    ...(decisionDailyUsd ? { decisionDailyUsd } : {}) });
  assert.equal(decisionShareUsd(state(), 10), 0.05);
  // 3 x the highest of the trailing 14 days; a day outside the window and today itself do not count.
  assert.ok(Math.abs(decisionShareUsd(state({ "2026-11-20": 0.02, "2026-11-16": 0.04, "2026-11-01": 9, [DAY]: 9 }), 10) - 0.12) < 1e-12);
  assert.equal(decisionShareUsd(state({ "2026-11-20": 5 }), 10), 1);

  // The production settlement writes the day's settled decision dollars, which size the next day's share.
  const { config, path } = fixture(t);
  const identity = { requestId: "decision-a", attemptId: "decision-a", provider: "cash" as const, deployment: DEPLOYMENT,
    endpoint: "https://example.invalid/openai/v1/decisions" };
  reserveOpenWeightBudget(config, { requestId: "decision-a", identity, deployment: DEPLOYMENT, atIso: ISO, ...SMALL,
    source: DECISION_MODEL_CASH_SOURCE });
  const actualUsd = SMALL_USD / 2;
  settleOpenWeightBudget(config, { requestId: "decision-a", identity, actualUsd, atIso: ISO });
  const written = JSON.parse(readFileSync(path, "utf8")) as OpenWeightAllowanceState;
  assert.equal(written.decisionDailyUsd?.[DAY], actualUsd);
  const tomorrow = readOpenWeightAllowance(config, { deployments: [DEPLOYMENT], atIso: "2026-11-22T01:00:00.000Z" }).decisionShare;
  assert.ok(Math.abs(tomorrow.shareUsd - 3 * actualUsd) < 1e-15);
  assert.equal(tomorrow.committedUsd, 0);
});

test("W1-T14846 criterion 4: the day's total never exceeds the cap", (t) => {
  // Normal day: a decision request inside its share is still refused when the day's total would pass $10.
  const normal = fixture(t, { reservations: spent(10 - SMALL_USD / 2, false) });
  assert.equal(refusalLimit(() => reserveOpenWeightBudget(normal.config, { requestId: "decision-n", deployment: DEPLOYMENT,
    atIso: ISO, ...SMALL, source: DECISION_MODEL_CASH_SOURCE })), "fleet");
  // Squeeze day: the same request is refused when the total would pass the $50 squeeze-day cap.
  const squeeze = fixture(t, { reservations: spent(50 - SMALL_USD / 2, true) });
  assert.equal(refusalLimit(() => reserveOpenWeightBudget(squeeze.config, { requestId: "decision-s", deployment: DEPLOYMENT,
    atIso: ISO, ...SMALL, source: DECISION_MODEL_CASH_SOURCE })), "fleet");
  // And other traffic under the squeeze-day cap stops below it too.
  assert.equal(refusalLimit(() => reserveOpenWeightBudget(squeeze.config, { requestId: "other-s", deployment: DEPLOYMENT,
    atIso: ISO, ...SMALL, squeezed: true })), "fleet");
});
