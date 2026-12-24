import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import {
  drainEscalationSpool, escalationSpoolDir, recordHostDeliveredEscalation, spoolEscalation, withdrawSpooledEscalation, type SpoolMeta,
} from "#src/lib/host-escalation-spool.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const T0 = Date.parse("2026-12-24T13:43:48Z");
const MINUTE = 60_000;
const URL_POSTED = "https://github.com/o/r/issues/1";
const at = (minutes: number): SpoolMeta => ({ source: "gate", host: "fleet-host", clock: fixedClock(T0 + minutes * MINUTE) });
const alarm = (detail = "three gates in a row gave no result"): Escalation => ({
  class: "BLOCKED", taskId: "HARNESS", summary: "fleet pre-open gates are unmeasured", detail,
  options: [{ label: "repair", detail: "look at the gate" }], recommendation: "repair",
});

/** The daemon's passes over one spool. Posting takes minutes on a real host; `meanwhile` is what happens during it. */
function fleet(t: TestContext) {
  const dir = ownedFixtureDir(t, "alert-ends-while-posted").dir;
  const page = { opened: 0, closedWith: undefined as string | undefined, comments: 0 };
  const pass = (minutes: number, meanwhile: () => void = () => {}) => drainEscalationSpool(dir, {
    clock: fixedClock(T0 + minutes * MINUTE),
    escalate: async () => { meanwhile(); page.opened += 1; return URL_POSTED; },
    close: async (url, body) => { assert.equal(url, URL_POSTED); page.closedWith = body; },
    comment: async () => { page.comments += 1; },
  });
  const waiting = () => readdirSync(escalationSpoolDir(dir)).filter((name) => name.endsWith(".json"));
  return { dir, page, pass, waiting };
}

test("an alert that ends while it is being posted closes its own page on the next pass", async (t) => {
  const { dir, page, pass, waiting } = fleet(t);
  spoolEscalation(dir, alarm(), at(0));
  await pass(1, () => withdrawSpooledEscalation(dir, alarm(), "the gate recovered", at(5)));
  assert.equal(page.opened, 1, "the post was already on its way");
  await pass(16);
  assert.match(page.closedWith ?? "still open", /ended while this alert was being posted/);
  assert.deepEqual(waiting(), [], "nothing is left to post");
  assert.equal(spoolEscalation(dir, alarm(), at(60)), "", "the next episode opens a page of its own");
});

test("invariant: an alert that is raised again while it is being posted keeps its page", async (t) => {
  const { dir, page, pass } = fleet(t);
  spoolEscalation(dir, alarm(), at(0));
  await pass(1, () => {
    withdrawSpooledEscalation(dir, alarm(), "the gate recovered", at(5));
    spoolEscalation(dir, alarm("three more gates gave no result"), at(6));
  });
  await pass(16);
  assert.equal(page.closedWith, undefined);
});

test("invariant: a page that the host posted itself meanwhile stays open", async (t) => {
  const { dir, page, pass } = fleet(t);
  spoolEscalation(dir, alarm(), at(0));
  await pass(1, () => recordHostDeliveredEscalation(dir, alarm(), URL_POSTED, at(5)));
  await pass(16);
  assert.equal(page.closedWith, undefined);
});
