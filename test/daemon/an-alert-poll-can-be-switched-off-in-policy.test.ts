// W1-T16426: policy.alertPoll.enabled is the operator's off switch for the daemon's security-alert poll. These drive the REAL
// runDaemon; only the poll dependency is a counter.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { decideAlertPoll, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TARGET = "acme/widget";
const NOW = hostIndependentDaemonDeps().now();

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "alert-poll-switch").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const ledgerPath = join(stateDir, "ledger.ndjson");
  return { ledgerPath, plan: loadPlan(planPath),
    inboxResponder: { scope: { repository: TARGET }, ledgerPath, threadStorePath: join(stateDir, "inbox-threads.jsonl"),
      readItems: () => [], reframe: () => {} } };
}

/** One idle tick of the real loop, which stops at its first sleep; `alertPollEnabled` is passed only when given. */
async function idleTick(f: ReturnType<typeof fixture>, enabled: boolean | undefined, lastPollIso?: string) {
  const rows: Array<Record<string, unknown>> = [];
  let polls = 0;
  let stop = false;
  await runDaemon(f.plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => (stop ? "test done" : undefined),
    log: (step, fields) => { rows.push({ step, ...fields }); },
    runOne: async () => { throw new Error("nothing is runnable"); },
    sleep: async () => { stop = true; },
    inboxResponder: f.inboxResponder,
    readLedgerLines: () => lastPollIso === undefined ? [] : [
      JSON.stringify({ ts: lastPollIso, step: "ops.alert_poll", repo: TARGET, sources_read: 3 }),
    ],
    alertPoll: async () => { polls++; return { state: "ok", sources_read: 3 } as never; },
    ...(enabled === undefined ? {} : { alertPollEnabled: enabled }),
  } as DaemonDeps, { laneCount: 1 });
  return { polls, rows, idle: rows.some((row) => row.step === "daemon.idle"),
    alertRows: rows.filter((row) => row.step === "ops.alert_poll") };
}

test("W1-T16426 criterion 7: an enabled alert poll fires on the first idle tick as before", async (t) => {
  for (const enabled of [true, undefined]) {
    const f = fixture(t);
    const tick = await idleTick(f, enabled);
    assert.equal(tick.idle, true, "positive control: the tick was idle");
    assert.equal(tick.polls, 1, `alertPollEnabled ${String(enabled)}`);
    assert.equal(tick.alertRows.length, 1);
    assert.equal(tick.alertRows[0]!.repo, TARGET);
  }
});

test("W1-T20521 criterion 1: criterion 8 drives true and absent alertPollEnabled through runDaemon for prior-poll cases", async (t) => {
  const base = { idle: true, now: NOW, minIntervalMinutes: 360 };
  const marks = [undefined, new Date(NOW.getTime() - 7 * 3_600_000).toISOString(), new Date(NOW.getTime() - 3_600_000).toISOString(), "not a date"];
  for (const lastPollIso of marks) {
    // Before the switch the daemon passed a literal `enabled: true`.
    const before = decideAlertPoll({ ...base, enabled: true, lastPollIso });
    for (const enabled of [true, undefined]) {
      const f = fixture(t);
      const fromDaemon = await idleTick(f, enabled, lastPollIso);
      const context = `alertPollEnabled ${String(enabled)}, lastPollIso ${String(lastPollIso)}`;
      assert.equal(fromDaemon.idle, true, `positive control: the tick was idle; ${context}`);
      assert.equal(fromDaemon.polls, Number(before.fire), context);
      assert.equal(fromDaemon.alertRows.length, Number(before.fire), context);
      if (before.fire) assert.equal(fromDaemon.alertRows[0]!.repo, TARGET, context);
    }
  }
  assert.deepEqual(decideAlertPoll({ ...base, enabled: true, lastPollIso: undefined }), { fire: true, reason: "no prior poll recorded — first run" });
  assert.equal(decideAlertPoll({ ...base, enabled: false, lastPollIso: undefined }).fire, false);
});

test("W1-T16426 criterion 9: a disabled alert poll neither calls the poll nor writes an ops.alert_poll row", async (t) => {
  const f = fixture(t);
  const tick = await idleTick(f, false);
  assert.equal(tick.idle, true, "positive control: the tick was idle, so only the switch held the poll back");
  assert.equal(tick.polls, 0);
  assert.deepEqual(tick.alertRows, []);
  const written = existsSync(f.ledgerPath) ? readLedgerLines(f.ledgerPath).filter((row) => row.step === "ops.alert_poll") : [];
  assert.deepEqual(written, []);
});
