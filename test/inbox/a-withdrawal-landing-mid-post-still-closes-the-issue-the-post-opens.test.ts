import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import {
  drainEscalationSpool, escalationSpoolDir, escalationSpoolKey, HOST_ESCALATION_STEPS,
  spoolEscalation, withdrawSpooledEscalation, type SpoolEntry, type SpoolPoster,
} from "#src/lib/host-escalation-spool.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const START = Date.parse("2026-12-26T00:00:00Z");
const FIRST_ISSUE = "https://github.com/o/r/issues/1";
const NEXT_ISSUE = "https://github.com/o/r/issues/2";
const RECOVERY = "The same check passed again on this instance and provider.";
const alert: Escalation = {
  class: "BLOCKED", taskId: "HARNESS", summary: "a worker safety check is failing",
  detail: "the provider reported a failed result", options: [{ label: "repair", detail: "inspect the failure" }],
  recommendation: "repair",
};
const key = escalationSpoolKey(alert);

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "withdraw-mid-post");
  const spool = escalationSpoolDir(dir);
  const meta = { source: "containment.probe", host: "fleet", clock: fixedClock(START) };
  const closed: { url: string; body: string }[] = [];
  return {
    raise: (e = alert, offset = 0) => spoolEscalation(dir, e, { ...meta, clock: fixedClock(START + offset) }),
    withdraw: () => withdrawSpooledEscalation(dir, alert, RECOVERY, meta),
    drain: (escalate: SpoolPoster["escalate"] = async () => FIRST_ISSUE) => drainEscalationSpool(dir, {
      clock: meta.clock,
      escalate,
      close: async (url, body) => { closed.push({ url, body }); },
      comment: async () => assert.fail("no comment action was queued"),
    }),
    pending: () => readdirSync(spool).filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(spool, name), "utf8")) as SpoolEntry),
    withdrawals: () => readdirSync(join(dir, "escalation-withdrawals")).filter((name) => name.endsWith(".withdrawn"))
      .map((name) => JSON.parse(readFileSync(join(dir, "escalation-withdrawals", name), "utf8")) as string),
    ledger: (step: string) => {
      const records = readLedgerUnionRecordsSync(dir, { step });
      assert.ok(records.ok);
      return records.rows;
    },
    closed,
  };
}

test("W1-T18213 criterion 1: a withdrawal landing while the escalation post is awaiting GitHub closes the issue that post opens", async (t) => {
  const f = fixture(t);
  f.raise();
  await f.drain();
  f.raise({ ...alert, detail: "the provider reported another failed result" }, 60_000);

  // GitHub can have closed the earlier issue since the spool recorded delivering it.
  // The post therefore returns a new URL even though the host still knows the earlier one.
  let start!: () => void;
  let finish!: (url: string) => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const posted = new Promise<string>((resolve) => { finish = resolve; });
  const draining = f.drain(async () => {
    start();
    return posted;
  });
  await started;
  f.withdraw();
  const waitingBeforeDelivery = f.pending();
  finish(NEXT_ISSUE);
  assert.deepEqual(await draining, { delivered: 1, failed: 0 });
  assert.deepEqual(waitingBeforeDelivery.map((entry) => entry.kind === "close" && entry.url), [FIRST_ISSUE]);

  const queued = f.pending().find((entry) => entry.kind === "close" && entry.url === NEXT_ISSUE);
  assert.ok(queued?.kind === "close", "the new issue has its own spooled close");
  assert.ok(queued.body.includes(RECOVERY));
  assert.deepEqual(await f.drain(), { delivered: 2, failed: 0 });
  assert.deepEqual(f.closed.filter(({ url }) => url === NEXT_ISSUE), [{ url: NEXT_ISSUE, body: queued.body }]);
  assert.deepEqual(f.pending(), []);
  assert.deepEqual(f.withdrawals(), []);
});

test("W1-T18213 criterion 2: a withdrawal with no post in flight drops the entry and closes only a delivered issue", async (t) => {
  const f = fixture(t);
  f.raise();
  f.withdraw();
  assert.deepEqual(f.pending(), []);
  assert.deepEqual(f.ledger(HOST_ESCALATION_STEPS.withdrawn).map((row) => row.key), [key]);
  assert.deepEqual(f.withdrawals(), [RECOVERY], "the intent survives until a drain can prune it");
  assert.deepEqual(await f.drain(), { delivered: 0, failed: 0 });
  assert.deepEqual(f.withdrawals(), []);

  f.raise();
  assert.deepEqual(await f.drain(), { delivered: 1, failed: 0 });
  f.withdraw();
  assert.deepEqual(await f.drain(), { delivered: 1, failed: 0 });
  assert.deepEqual(f.closed, [{ url: FIRST_ISSUE, body: RECOVERY }]);
});

test("W1-T18213 criterion 3: a failed escalation post stays spooled and is retried on the next pass", async (t) => {
  const f = fixture(t);
  f.raise();
  for (const message of ["HTTP 502", "HTTP 502", "HTTP 503"]) {
    assert.deepEqual(await f.drain(async () => { throw new Error(message); }), { delivered: 0, failed: 1 });
    assert.deepEqual(f.pending().map((entry) => entry.kind), ["escalate"]);
  }
  assert.deepEqual(f.ledger(HOST_ESCALATION_STEPS.drainFailed).map((row) => row.error), ["HTTP 502", "HTTP 503"]);
  assert.deepEqual(await f.drain(), { delivered: 1, failed: 0 });
  assert.deepEqual(f.pending(), []);

  f.raise({ ...alert, detail: "a subsequent check failed" }, 60_000);
  let recorded: string[] = [];
  assert.deepEqual(await f.drain(async () => {
    f.withdraw();
    recorded = f.withdrawals();
    throw new Error("HTTP 504");
  }), { delivered: 0, failed: 1 });
  assert.deepEqual(recorded, [RECOVERY]);
  assert.deepEqual(f.withdrawals(), [], "a post that opened nothing clears its withdrawal record");
  assert.deepEqual(f.pending().map((entry) => entry.kind), ["close"], "only the previously delivered issue can close");
});

test("a later episode raised in the same millisecond keeps its issue open", async (t) => {
  const f = fixture(t);
  f.raise();
  assert.deepEqual(await f.drain(async () => {
    f.withdraw();
    f.raise();
    return FIRST_ISSUE;
  }), { delivered: 1, failed: 0 });
  assert.deepEqual(f.pending().map((entry) => entry.kind), ["escalate"]);
  assert.deepEqual(await f.drain(), { delivered: 1, failed: 0 });
  assert.deepEqual(f.closed, []);
});
