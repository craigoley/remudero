import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { logRequestGuide, parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// W1-T20487, OBSERVED 2026-12-31 on core #25881: 17 passes left a red pull request alone and each row said why, but a log
// answer printed "(not one word)" for every one of them. Two threads searched the code for more than an hour instead.
const SINCE = "2026-12-20T00:00:00Z";
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 20, 2, minute)).toISOString();
const HELD = "the last fix round at 5a88f1b ruled FLAKE at 2026-12-31T20:08:40.817Z and no required check has completed on this head since";

async function ask(t: TestContext, reasons: readonly string[], request: Record<string, unknown>): Promise<string> {
  const { dir } = writeLedger(reasons.map((stand_down_reason, i) => ({ step: "sweep.disposed", ts: at(i), run_id: `r${i}`, task_id: "W1-T1",
    pr_number: 7, acted: false, stand_down_reason, prior_round_hold: "FLAKE", hold_class: "wait" })), { scope: t });
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, steps: ["sweep.disposed"], ...request }));
  assert.ok(parsed.ok, JSON.stringify(parsed));
  return renderLogAnswer("q-1", "{}", (await answerLogRequests(dir, [parsed.request]))[0]!, at(59));
}

test("W1-T20487 criterion 1: an answer shows why a pass left a pull request alone, as a counted class without its ids and times", async (t) => {
  const held = [1, 2, 3].map(() => HELD);
  const rows = await ask(t, held, { form: "rows", fields: ["stand_down_reason", "prior_round_hold", "hold_class"] });
  assert.match(rows, /the last fix round at .* ruled FLAKE/);
  assert.match(rows, /\| FLAKE \| wait \|/);
  assert.doesNotMatch(rows, /not one word|5a88f1b/);
  const counted = await ask(t, held, { form: "count_by", by: ["stand_down_reason"] });
  assert.match(counted, /the last fix round at .* ruled FLAKE.*\| 3 \|/);
  assert.match(logRequestGuide(), /`stand_down_reason` come back only as counted classes/);
});

test("W1-T20487 criterion 2: a person's own words in that field stay hidden, and a request cannot search it", async (t) => {
  const page = await ask(t, ["please pause it because my reasons are private", "asked by @some-login"], { form: "rows", fields: ["stand_down_reason"] });
  assert.doesNotMatch(page, /my reasons are private|some-login/);
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, steps: ["sweep.disposed"], form: "count", where: { stand_down_reason: ["x"] } }));
  assert.equal(parsed.ok, false);
});
