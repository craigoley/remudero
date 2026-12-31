import assert from "node:assert/strict";
import { test } from "node:test";

import { createRunChildModeTracker, decideRunChildMode, runChildModeEvidence } from "#src/lib/run-child-mode.js";
import { detachedWorkModeNow } from "#src/lib/run-child.js";

// 2026-12-29T17:40Z: one lost review child moved every review and repair back inside the daemon.
// The loss counted for the rest of that boot and the whole next one, so a restart waited to its limit for two repairs.

type Row = Record<string, unknown> & { step: string };
const start = { step: "daemon.start", ts: "2026-12-29T17:25:42Z" };
const on = { step: "run_child.mode_decision", ts: "2026-12-29T17:25:50Z", to: "on" };
const lost = { step: "run_child.lost", ts: "2026-12-29T17:40:00Z", detail: "the child exited (SIGTERM) in state unreadable" };
/** The settlement every lost child also gets: the daemon received it, but the child did not send it. */
const lossSettled = { step: "run_child.settled", ts: "2026-12-29T17:40:01Z", outcome: "rejected", reason: "Error: run child run-1 lost: the child exited" };
const worked = { step: "run_child.settled", ts: "2026-12-29T17:44:00Z", outcome: "fulfilled" };
const probed = { step: "run_child.shadow", ts: "2026-12-29T17:44:00Z", contract: "ok", tree_peak_bytes: 100, class_estimate_bytes: 200 };

const detachedMode = (rows: Row[]) =>
  detachedWorkModeNow("/nowhere", () => "auto", () => { throw new Error("the tracker answers"); }, createRunChildModeTracker(rows));

test("detached work leaves the daemon again once a child works after a loss", () => {
  assert.equal(detachedMode([start, on]), "on", "control: no loss");
  assert.equal(detachedMode([start, on, lost, lossSettled]), "shadow", "a loss nothing has answered still demotes");
  assert.equal(detachedMode([start, on, lost, lossSettled, worked]), "on", "a later child came back");
  assert.equal(detachedMode([start, on, lost, lossSettled, probed]), "on", "a later probe came back");
});

test("a child that worked before the loss, or a second loss, does not answer it", () => {
  assert.equal(detachedMode([start, on, worked, lost, lossSettled]), "shadow", "the round trip came first");
  assert.equal(detachedMode([start, on, lost, lossSettled, worked, lost, lossSettled]), "shadow", "each loss needs its own answer");
  assert.equal(detachedMode([start, on, lost, { ...probed, contract: "unknown" }]), "shadow", "a probe that failed is no answer");
});

test("a loss nothing answered still demotes after a restart, and a misidentified child is never answered", () => {
  const boot = { step: "daemon.start", ts: "2026-12-29T20:08:51Z" };
  assert.equal(detachedMode([start, on, lost, lossSettled, boot]), "shadow", "the next boot inherits the open loss");
  assert.equal(detachedMode([start, on, lost, lossSettled, boot, worked]), "on", "and closes it when a child works");
  const reused = { ...lost, detail: "pid 41 was reused by another process" };
  assert.equal(detachedMode([start, on, reused, worked]), "shadow", "a wrong identity is not a matter of one bad start");
});

test("an answered loss is still counted and still escalated for build runs", () => {
  const decision = decideRunChildMode(runChildModeEvidence([start, on, lost, lossSettled, worked]));
  assert.deepEqual([decision.to, decision.contract_failing, decision.evidence.lost], ["on", true, 1]);
});
