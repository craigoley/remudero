import assert from "node:assert/strict";
import { test } from "node:test";
import { decideAutoTriage, failedFireBackoff } from "#src/lib/auto-triage.js";

const start = Date.parse("2026-11-26T00:00:00Z");
const at = (minutes: number) => new Date(start + minutes * 60_000);
const id = "fb-old";
const check = "design-invariant-proof";
const floor = 30;
const refused = (minutes: number, checks = [check], feedback = id) => ({
  step: "triage.relint_refused", task_id: `TRIAGE-${feedback}`, run_id: `TRIAGE-${feedback}-${at(minutes).getTime()}`,
  ts: at(minutes).toISOString(), checks,
});
const error = (minutes: number) => ({
  ...refused(minutes, []), step: "triage.error", error: "AMBIGUOUS but files were changed", host: "worker", actor_pid: 42,
});
const daemonRow = (step: string, minutes: number) => ({
  step, task_id: "DAEMON", run_id: "DAEMON-1", feedback: id, ts: at(minutes).toISOString(), host: "worker", actor_pid: 42,
});
const backoff = (rows: readonly Record<string, unknown>[], minutes: number, changedAt?: string) =>
  failedFireBackoff(rows, id, floor, at(minutes), changedAt);

function pick(minutes: number, retryAtMs?: number) {
  return decideAutoTriage({
    policy: { enabled: true, minIntervalMinutes: floor, maxPerDay: 50 },
    deferralPending: true, dispatchCount: 0, laneBudget: 1, lockHeld: false,
    marker: { kind: "ok", marker: { fires: [at(180).toISOString()] } }, now: at(minutes),
    candidates: [id, "fb-next"],
    backedOffCandidates: retryAtMs === undefined ? undefined : new Map([[id, retryAtMs]]),
  });
}

test("W1-T14905 repeated relint refusals back off", () => {
  for (const end of [refused, error]) {
    const minutes = [0, 60, 180];
    const rows = minutes.map((minute) => end(minute));
    for (const failures of [1, 2, 3]) {
      const retry = minutes[failures - 1] + floor * 2 ** failures;
      const pending = backoff(rows.slice(0, failures), retry - 1);
      assert.equal(pending.failures, failures);
      assert.equal(pending.retryAtMs, at(retry).getTime());
      assert.equal(pending.backedOff, true);
      assert.equal(backoff(rows.slice(0, failures), retry).backedOff, false);
    }
  }
  const thrownFire = [daemonRow("auto_triage.fired", 0), error(1), { ...error(1), error: "cleanup failed" },
    daemonRow("auto_triage.run_failed", 2)];
  assert.equal(backoff(thrownFire, 30).failures, 1);
  assert.equal(backoff([...thrownFire, daemonRow("auto_triage.fired", 61), daemonRow("auto_triage.run_failed", 62)], 90).failures, 2);
});

test("W1-T14905 edited feedback is retried at the floor interval", () => {
  const rows = [refused(0), refused(60), refused(180)];
  assert.equal(pick(210, backoff(rows, 210).retryAtMs).reason.includes(`${id} in failed-fire backoff`), true);
  const changedAt = at(185).toISOString();
  const reset = backoff(rows, 210, changedAt);
  assert.equal(reset.backedOff, false);
  assert.equal(pick(209, reset.retryAtMs).fire, false);
  const eligible = pick(210, reset.retryAtMs);
  assert.equal(eligible.fire && eligible.feedbackId, id);
  assert.equal(backoff([...rows, refused(210)], 240, changedAt).failures, 1);
});

test("W1-T14905 a repeated refusal check yields the entry once", () => {
  const first = [refused(0), refused(60, ["plan-load", check])];
  const otherEntryOpened = { step: "pr.opened", task_id: "TRIAGE-fb-other", ts: at(120).toISOString() };
  const three = [...first, otherEntryOpened, refused(180)];
  assert.equal(backoff(first, 210).repeatedRefusal, undefined);
  assert.deepEqual(backoff(three, 210).repeatedRefusal, { check, since: at(0).toISOString() });
  const yielded = pick(210, backoff(three, 210).retryAtMs);
  assert.equal(yielded.fire && yielded.feedbackId, "fb-next");
  const receipt = { ...daemonRow("auto_triage.refusal_repeated", 210), check, since: at(0).toISOString() };
  assert.equal(backoff([...three, receipt, refused(420)], 450).repeatedRefusal, undefined);
  assert.equal(backoff([...first, refused(180, ["plan-load"])], 210).repeatedRefusal, undefined);
  assert.equal(backoff([...first, daemonRow("auto_triage.run_failed", 180), refused(420)], 450).repeatedRefusal, undefined);
  assert.equal(backoff([...three, { ...otherEntryOpened, task_id: `TRIAGE-${id}`, ts: at(190).toISOString() }], 210).failures, 0);
});
