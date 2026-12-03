/**
 * 2026-11-29: scripts/fleet-heartbeat.sh publishes when the inbox draft rung last ran a batch, and the
 * depends_on shortlist's recall summed across beats, so an off-host weekly check can see a drafting stall
 * and know when the shortlist is ready to switch on (at least 100 measurable rows, recall at least 95%).
 * Each case runs the real beat through the shared harness.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { test } from "node:test";

import { rotateLedger } from "#src/lib/ledger.js";
import { runBeat } from "#test/helpers/fleet-heartbeat-harness.js";

const BATCH = (ts: string): string => JSON.stringify({ ts, run_id: "DAEMON-1", step: "inbox.draft_batch", eligible: 77, drafting: 3 });
const RECALL = (ts: string, cited: number, inShortlist: number): string =>
  JSON.stringify({ ts, run_id: "DAEMON-1", step: "inbox.draft_shortlist_recall", proposal_id: `p-${ts}`, mode: "full", k: 200, cited, in_shortlist: inShortlist, missed: [] });

function field(published: string, key: string): string | undefined {
  for (const line of published.split("\n")) if (line.startsWith(`${key}=`)) return line.slice(key.length + 1);
  return undefined;
}

test("the beat publishes the newest draft batch's time and age, and no age when there is none", () => {
  const beat = runBeat({ ledger: [BATCH("2026-11-28T14:44:04.000Z"), BATCH("2026-11-28T17:02:37.000Z")] });
  assert.equal(field(beat.published, "draft_last_batch_ts"), "2026-11-28T17:02:37.000Z");
  const age = Number(field(beat.published, "draft_last_batch_age_s"));
  assert.ok(Number.isInteger(age) && age > 0, `the age is a whole number of seconds: ${age}`);
  const none = runBeat({ ledger: [] });
  assert.equal(field(none.published, "draft_last_batch_ts"), "none");
  assert.equal(field(none.published, "draft_last_batch_age_s"), undefined, "no batch row means no age, never 0");
});

test("the beat sums recall over measurable rows only, and says it is still collecting below 100 of them", () => {
  const beat = runBeat({ ledger: [RECALL("2026-11-28T12:16:47.000Z", 2, 2), RECALL("2026-11-28T13:00:00.000Z", 0, 0), RECALL("2026-11-29T05:39:53.000Z", 4, 3)] });
  assert.equal(field(beat.published, "draft_recall_rows"), "3");
  assert.equal(field(beat.published, "draft_recall_measurable"), "2", "a row that cites no open task measures nothing");
  assert.equal(field(beat.published, "draft_recall_cited"), "6");
  assert.equal(field(beat.published, "draft_recall_in_shortlist"), "5");
  assert.equal(field(beat.published, "draft_recall_pct"), "83.3");
  assert.equal(field(beat.published, "draft_recall_since"), "2026-11-28T12:16:47.000Z");
  assert.equal(field(beat.published, "draft_recall_verdict"), "collecting — 2 of 100 measurable rows");
  // 100 measurable rows, each citing one task, plus one that measures nothing: 95 found is ready, 94 is BELOW.
  const hundred = (found: number) => [RECALL("2026-11-27T00:00:00.000Z", 0, 0), ...Array.from({ length: 100 }, (_, i) =>
    RECALL(new Date(Date.parse("2026-11-28T00:00:00.000Z") + i * 60_000).toISOString(), 1, i < found ? 1 : 0))];
  const ready = runBeat({ ledger: hundred(95) }).published;
  assert.equal(field(ready, "draft_recall_measurable"), "100", "the row citing nothing is not measurable");
  assert.equal(field(ready, "draft_recall_verdict"), "ready — 95.0% over 100 measurable rows");
  assert.equal(field(runBeat({ ledger: hundred(94) }).published, "draft_recall_verdict"), "BELOW — 94.0% over 100 measurable rows, under 95%");
});

test("the beat adds only rows newer than the ones an earlier beat counted, so rotation cannot cap the count", () => {
  const earlier = "since=2026-11-01T00:00:00.000Z\nlast_ts=2026-11-28T12:00:00.000Z\nrows=150\nmeasurable=99\ncited=200\nin_shortlist=192\n";
  const beat = runBeat({
    stateFiles: { "heartbeat-draft-recall.txt": earlier },
    ledger: [RECALL("2026-11-28T11:00:00.000Z", 9, 0), RECALL("2026-11-28T12:00:00.000Z", 9, 0), RECALL("2026-11-28T12:30:00.000Z", 2, 2)],
  });
  assert.equal(field(beat.published, "draft_recall_rows"), "151", "the two rows at or before the last counted one are not counted again");
  assert.equal(field(beat.published, "draft_recall_measurable"), "100");
  assert.equal(field(beat.published, "draft_recall_cited"), "202");
  assert.equal(field(beat.published, "draft_recall_in_shortlist"), "194");
  assert.equal(field(beat.published, "draft_recall_since"), "2026-11-01T00:00:00.000Z", "the count keeps its original start");
  assert.equal(field(beat.published, "draft_recall_verdict"), "ready — 96.0% over 100 measurable rows");
  const below = runBeat({ stateFiles: { "heartbeat-draft-recall.txt": earlier.replace("in_shortlist=192", "in_shortlist=150") }, ledger: [RECALL("2026-11-28T12:30:00.000Z", 2, 2)] });
  assert.equal(field(below.published, "draft_recall_verdict"), "BELOW — 75.2% over 100 measurable rows, under 95%");
});

test("two beats over one root count each recall row once, after the live file has rotated", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-beat-recall-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  const live = (lines: string[]) => writeFileSync(join(root, "state", "ledger.ndjson"), lines.join("\n") + "\n");
  live([RECALL("2026-11-28T12:00:00.000Z", 3, 3)]);
  assert.equal(field(runBeat({ env: { RMD_ROOT: root } }).published, "draft_recall_cited"), "3");
  // The first row has rotated out of the live file; the second beat must keep it and add only the new one.
  live([RECALL("2026-11-28T13:00:00.000Z", 2, 1)]);
  const second = runBeat({ env: { RMD_ROOT: root } }).published;
  assert.equal(field(second, "draft_recall_cited"), "5");
  assert.equal(field(second, "draft_recall_in_shortlist"), "4");
  assert.equal(field(second, "draft_recall_since"), "2026-11-28T12:00:00.000Z");
  assert.equal(field(runBeat({ env: { RMD_ROOT: root } }).published, "draft_recall_cited"), "5", "a beat with nothing new adds nothing");
});

test("a real ledger rotation keeps the newest batch and the uncounted recall rows live for the beat", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-beat-rotation-"));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const noise = Array.from({ length: 250 }, (_, n) =>
      JSON.stringify({ ts: "2026-11-29T10:00:00.000Z", run_id: "DAEMON-1", step: "sweep.noise", n, pad: "x".repeat(40) }));
    writeFileSync(ledgerPath, [BATCH("2026-11-29T09:00:00.000Z"), RECALL("2026-11-29T09:00:01.000Z", 4, 3), ...noise].join("\n") + "\n");
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 2000, smoothingWindowMs: 0 }).rotated, true, "setup: the live file rotated");
    const live = readFileSync(ledgerPath, "utf8").split("\n").filter((line) => line !== "");
    const beat = runBeat({ ledger: live });
    assert.equal(field(beat.published, "draft_last_batch_ts"), "2026-11-29T09:00:00.000Z", "the batch row survives rotation");
    assert.equal(field(beat.published, "draft_recall_rows"), "1", "a recall row no beat has counted yet survives rotation");
    assert.equal(field(beat.published, "draft_recall_in_shortlist"), "3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const SKIP = (ts: string, reason: string): string => JSON.stringify({ ts, run_id: "DAEMON-1", step: "inbox.draft_batch.skipped", reason });
const DEFER = (ts: string, until: string): string => JSON.stringify({ ts, run_id: "DAEMON-1", step: "inbox.draft_batch.deferred", until, remaining_ms: 1 });
const RUNG_ERROR = (ts: string, error: string): string => JSON.stringify({ ts, run_id: "DAEMON-1", step: "inbox.draft_rung.error", error });

test("2026-12-03: the beat names why the draft rung has gone without a batch, and calls a gap with no reason a stall", () => {
  const verdict = (ledger: string[]) => runBeat({ ledger }).published;
  const recent = verdict([BATCH(ago(30)), SKIP(ago(5), "the previous draft batch is still running")]);
  assert.equal(field(recent, "draft_stall_verdict"), "ok", "a batch inside twice the gap is no stall, whatever came after it");
  assert.equal(field(recent, "draft_last_outcome"), "skipped: the previous draft batch is still running");

  const idle = verdict([BATCH(ago(180)), SKIP(ago(20), "nothing due")]);
  assert.match(field(idle, "draft_stall_verdict") ?? "", /^idle — nothing due at /, "nothing due since the last batch is idle, not a stall");

  const locked = verdict([BATCH(ago(180)), SKIP(ago(10), "another draft batch holds the lock")]);
  assert.match(field(locked, "draft_stall_verdict") ?? "", /^STALLED — no batch for \d+s; newest rung outcome: skipped: another draft batch holds the lock at /);

  const silent = verdict([SKIP(ago(240), "nothing due"), BATCH(ago(180))]);
  assert.match(field(silent, "draft_stall_verdict") ?? "", /^STALLED — no draft rung row for \d+s; full passes are not reaching the rung$/,
    "an outcome older than the last batch explains nothing about the gap after it");
  // Every start writes a row, so an old "nothing due" with nothing after it is a rung no pass has reached since
  // (an operator pause, a stuck sweep), not an idle one.
  const paused = verdict([BATCH(ago(300)), SKIP(ago(240), "nothing due")]);
  assert.match(field(paused, "draft_stall_verdict") ?? "", /^STALLED — no draft rung row for \d+s; full passes are not reaching the rung$/,
    "a reason older than twice the gap explains nothing about the time since it");
  assert.equal(field(paused, "draft_last_outcome"), "skipped: nothing due", "the old reason is still published beside the verdict");

  const deferred = verdict([BATCH(ago(180)), DEFER(ago(15), new Date(Date.now() + 3_600_000).toISOString())]);
  assert.match(field(deferred, "draft_stall_verdict") ?? "", /^deferred — deferred until /);
  const lapsed = verdict([BATCH(ago(180)), DEFER(ago(90), ago(60))]);
  assert.match(field(lapsed, "draft_stall_verdict") ?? "", /^STALLED — .* now past$/, "a usage window that has ended explains no later gap");

  const failing = verdict([BATCH(ago(180)), RUNG_ERROR(ago(10), "registry unreadable")]);
  assert.equal(field(failing, "draft_last_outcome"), "error: registry unreadable");
  assert.match(field(failing, "draft_stall_verdict") ?? "", /^STALLED — .*error: registry unreadable at /);

  const empty = verdict([]);
  assert.equal(field(empty, "draft_stall_verdict"), "unknown — no draft rung row in the live ledger");
  assert.equal(field(empty, "draft_last_outcome"), "none");
  // A daemon paused before its first full pass writes a boot and no rung row: past the bound since boot, that is a stall.
  const BOOT = (ts: string): string => JSON.stringify({ ts, run_id: "DAEMON-1", task_id: "DAEMON", step: "daemon.boot", head_sha: "abc" });
  const pausedFromBoot = verdict([BOOT(ago(240))]);
  assert.match(field(pausedFromBoot, "draft_stall_verdict") ?? "",
    /^STALLED — no draft rung row in the \d+s since daemon boot; full passes are not reaching the rung$/);
  assert.equal(field(verdict([BOOT(ago(30))]), "draft_stall_verdict"), "unknown — no draft rung row in the live ledger",
    "a daemon booted inside the bound has not yet had time to reach the rung");
  // A restart 30 minutes ago, after a rotation archived the boot from four hours ago: the clock runs from the restart.
  const root = mkdtempSync(join(tmpdir(), "rmd-beat-draft-boot-"));
  try {
    mkdirSync(join(root, "state"), { recursive: true });
    const earlier = ago(240);
    writeFileSync(join(root, "state", `ledger.${earlier.replace(/[:.]/g, "-")}.ndjson.gz`), gzipSync(BOOT(earlier) + "\n"));
    const restart = ago(30);
    writeFileSync(join(root, "state", "ledger.ndjson"), BOOT(restart) + "\n");
    const restarted = runBeat({ env: { RMD_ROOT: root } }).published;
    assert.equal(field(restarted, "daemon_boot_ts"), restart, "the beat's boot is the restart, not the archived boot");
    assert.equal(field(restarted, "draft_stall_verdict"), "unknown — no draft rung row in the live ledger",
      "the draft clock runs from the newest boot, not the archived one");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("2026-12-03: a real ledger rotation keeps the newest draft rung outcomes live for the beat", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-beat-outcome-rotation-"));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const noise = Array.from({ length: 250 }, (_, n) =>
      JSON.stringify({ ts: ago(1), run_id: "DAEMON-1", step: "sweep.noise", n, pad: "x".repeat(40) }));
    writeFileSync(ledgerPath, [BATCH(ago(300)), DEFER(ago(250), ago(240)), RUNG_ERROR(ago(200), "boom"),
      SKIP(ago(150), "another draft batch holds the lock"), ...noise].join("\n") + "\n");
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 2000, smoothingWindowMs: 0 }).rotated, true, "setup: the live file rotated");
    const live = readFileSync(ledgerPath, "utf8").split("\n").filter((line) => line !== "");
    for (const step of ["inbox.draft_batch.deferred", "inbox.draft_rung.error", "inbox.draft_batch.skipped"]) {
      assert.ok(live.some((line) => line.includes(`"step":"${step}"`)), `${step} survives rotation`);
    }
    const beat = runBeat({ ledger: live }).published;
    assert.equal(field(beat, "draft_last_outcome"), "skipped: another draft batch holds the lock");
    assert.match(field(beat, "draft_stall_verdict") ?? "", /^STALLED — /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
