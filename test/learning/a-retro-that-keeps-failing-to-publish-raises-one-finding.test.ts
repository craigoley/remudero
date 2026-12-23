import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { productionGardenerOverseerPorts, runGardenerOverseer, type GardenerOverseerPorts } from "#src/lib/gardener-overseer.js";
import { nextRetroAttemptRecord, saveRetroAttemptRecord, type RetroAttemptRecord } from "#src/lib/retro.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-19T08:51:00Z");
type Row = Record<string, unknown>;
const row = (step: string, at: number, extra: Row = {}): Row => ({ step, ts: new Date(at).toISOString(), ...extra });

/** The production ports over a real state directory, with only the network and the escalation ledger replaced. */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}retro-streak-`));
  const rows: Row[] = [row("retro.marker.advanced", T0 - 3 * HOUR)];
  const logs: Row[] = [];
  const escalations: Escalation[] = [];
  const closes: string[] = [];
  let record: RetroAttemptRecord | undefined;
  const attempt = (at: number, markerTs = "2026-12-19T01:46:20.905Z"): void => {
    record = nextRetroAttemptRecord(record, new Date(at), markerTs, 0);
    saveRetroAttemptRecord(join(dir, "last-retro-attempt.json"), record);
  };
  const pass = (at: number): void => {
    writeFileSync(join(dir, "ledger.ndjson"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const production = productionGardenerOverseerPorts({ stateDir: dir, repoRoot: dir, owner: "o", repo: "r", clock: fixedClock(at),
      fetch: () => ({}), log: () => {}, registeredGardenNames: () => [] });
    const deps: GardenerOverseerPorts = { ...production, clock: fixedClock(at),
      log: (step, extra) => { logs.push({ step, ...extra }); },
      escalate: (e) => { escalations.push(e); return `https://github.com/o/r/issues/${escalations.length}`; },
      closeIssue: (url) => { closes.push(url); },
      readEscalationRows: () => logs.filter((r) => r.step === "gardener_overseer.escalated" || r.step === "gardener_overseer.cleared") };
    runGardenerOverseer(deps);
  };
  const events = (step: string): Row[] => logs.filter((r) => r.step === `gardener_overseer.${step}`);
  const retroEpisode = (): unknown => JSON.parse(readFileSync(join(dir, "gardener-overseer.json"), "utf8")).episodes.retro;
  return { dir, rows, escalations, closes, attempt, pass, events, retroEpisode };
}

test("W1-T17949: retro attempts that die without an outcome row raise one finding, and only one", () => {
  const h = harness();
  try {
    // Every six hours an attempt starts and is killed: a synthesis row at most, never a failure row.
    for (let i = 0; i < 6; i++) {
      const at = T0 + i * 6 * HOUR;
      h.attempt(at);
      h.rows.push(row("retro.synthesized", at + HOUR));
      for (let hour = 1; hour < 6; hour++) h.pass(at + hour * HOUR);
      if (i === 0) assert.equal(h.events("noticed").length, 0, "one attempt may still be running");
      if (i === 1) assert.deepEqual(h.events("noticed").map((r) => [r.gardener, r.kind, r.failures]), [["retro", "failure", 1]]);
      assert.equal(h.escalations.length, i < 2 ? 0 : 1, `after attempt ${i + 1}`);
    }
    assert.equal(h.escalations[0]!.summary, "the retro is unhealthy: its passes have failed 2 times in a row");
    assert.match(h.escalations[0]!.detail, /2 automated retro attempt\(s\) in a row published nothing, by state\/last-retro-attempt\.json/);
    assert.match(h.escalations[0]!.detail, /no pre-publish check recorded a failure/);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("W1-T17949: the finding names how the newest pre-publish check ended", () => {
  const h = harness();
  try {
    for (let i = 0; i < 3; i++) {
      h.attempt(T0 + i * 6 * HOUR);
      h.rows.push(row("retro.preflight_failed", T0 + i * 6 * HOUR + 2 * HOUR, { exit_class: i === 0 ? "tests_failed" : "process_timeout" }));
      for (let hour = 3; hour < 6; hour++) h.pass(T0 + (i * 6 + hour) * HOUR);
    }
    assert.equal(h.escalations.length, 1);
    assert.match(h.escalations[0]!.detail, /the newest failed pre-publish check ended `process_timeout`/);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("W1-T17949: a finished draft does not clear the streak, and a publication does", () => {
  const h = harness();
  try {
    for (let i = 0; i < 3; i++) {
      h.attempt(T0 + i * 6 * HOUR);
      for (let hour = 1; hour < 4; hour++) h.pass(T0 + (i * 6 + hour) * HOUR);
    }
    assert.equal(h.escalations.length, 1);
    h.rows.push(row("retro.synthesized", T0 + 16 * HOUR));
    h.pass(T0 + 16 * HOUR);
    assert.notEqual(h.retroEpisode(), undefined, "a draft is not a publication");
    assert.deepEqual(h.closes, []);

    h.rows.push(row("retro.marker.advanced", T0 + 17 * HOUR));
    h.pass(T0 + 17 * HOUR);
    assert.equal(h.retroEpisode(), undefined);
    assert.deepEqual(h.closes, ["https://github.com/o/r/issues/1"], "the overseer closes the finding it opened");

    h.attempt(T0 + 24 * HOUR, "2026-12-20T01:00:00.000Z");
    h.pass(T0 + 25 * HOUR);
    assert.equal(h.retroEpisode(), undefined, "a new marker cycle starts a new streak");
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("W1-T17949: a streak the retro's own notice already raised is not raised again unless it was never delivered", () => {
  for (const delivered of [true, false]) {
    const h = harness();
    try {
      h.rows.push(row("retro.publication.escalated", T0 + 2 * HOUR, { delivered }));
      for (let i = 0; i < 4; i++) {
        h.attempt(T0 + i * 6 * HOUR);
        for (let hour = 3; hour < 6; hour++) h.pass(T0 + (i * 6 + hour) * HOUR);
      }
      assert.equal(h.escalations.length, delivered ? 0 : 1, `delivered ${delivered}`);
      assert.equal(h.events("deferred").length, delivered ? 1 : 0);
    } finally { rmSync(h.dir, { recursive: true, force: true }); }
  }
});

test("W1-T17949: an absent, damaged, future or outdated attempt record raises nothing", () => {
  const records: Array<[string, string | undefined]> = [
    // The control: the same record, readable and recent, IS noticed. Without it the zeros below would hold with no reader at all.
    ["readable", JSON.stringify({ retroAttemptAt: new Date(T0 - HOUR).toISOString(), markerTs: null, mergesSinceMarker: 0, streak: 9 })],
    ["absent", undefined], ["damaged", "{"],
    ["no date", JSON.stringify({ retroAttemptAt: "soon", markerTs: null, mergesSinceMarker: 0, streak: 9 })],
    ["future", JSON.stringify({ retroAttemptAt: new Date(T0 + 30 * DAY).toISOString(), markerTs: null, mergesSinceMarker: 0, streak: 9 })],
    ["older than the ledger window", JSON.stringify({ retroAttemptAt: new Date(T0 - 15 * DAY).toISOString(), markerTs: null, mergesSinceMarker: 0, streak: 9 })]];
  for (const [name, text] of records) {
    const h = harness();
    try {
      if (text !== undefined) writeFileSync(join(h.dir, "last-retro-attempt.json"), text);
      h.pass(T0);
      assert.equal(h.events("noticed").length, name === "readable" ? 1 : 0, name);
    } finally { rmSync(h.dir, { recursive: true, force: true }); }
  }
});
