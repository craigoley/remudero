/**
 * W1-T19470: the analytics checkpoint is written in parts, and a resume copies no record that never changes.
 * MEASURED 2026-12-27 on core: a new server's first refresh went from 2.2 to 4.0 GB, 679 MiB of it in its last three
 * seconds, while the 213 MiB checkpoint was made as one text. The falsifiers are a text as long as the file, a file that
 * differs from `JSON.stringify`, a half-written checkpoint, and a shared record that a refresh changes.
 */
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as analytics from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";
import { withTempDir } from "#src/lib/tmp.js";

const CHECKPOINT = ".analytics-console-v1.checkpoint.json";
const NOW = fixedClock(Date.parse("2026-12-27T12:00:00.000Z"));
type State = Awaited<ReturnType<typeof analytics.deriveAnalyticsSnapshotFromCheckpointedLedger>>["checkpoint"];

const line = (row: Record<string, unknown>): string => `${JSON.stringify({ ts: "2026-12-27T10:00:00.000Z", ...row })}\n`;
const assignment = (id: string): string => line({ step: "worker.assignment", run_id: `run-${id}`,
  worker_assignment: { id, selected: { provider: "claude", model: "opus", effort: "high" }, requested: { model: "opus" }, routing: {} } });
const attempt = (id: string): string => line({ step: "worker.attempt", run_id: `run-${id}`, selection_assignment_id: id, success: true,
  tokens: { input: 3, output: 4 }, worker_duration_ms: 5, total_cost_usd: 0.5, provider: "claude", model: "opus" });
const verdict = (id: string): string => line({ step: "verdict", run_id: `run-${id}`, selection_assignment_id: id, success: true,
  tokens: { input: 3, output: 4 }, worker_duration_ms: 5, total_cost_usd: 0.5, provider: "claude", model: "opus", served_model: "opus" });

const derive = (dir: string, prior?: State) => analytics.deriveAnalyticsSnapshotFromCheckpointedLedger(dir, NOW, undefined, prior);
const records = (checkpoint: State): Array<[string, readonly [string, object][]]> => {
  const telemetry = checkpoint.state.routingTelemetry;
  return [["assignments", telemetry.assignmentsById], ["attempts", telemetry.attemptsByAssignmentId ?? []],
    ["terminals", telemetry.terminalsByAssignmentId], ["pending", telemetry.pendingTerminalsByAssignmentId]];
};

/** A checkpoint of a small log, its tail filled to `entries` rows with text that JSON must escape. */
async function largeCheckpoint(dir: string, entries: number): Promise<State> {
  writeFileSync(join(dir, "ledger.ndjson"), assignment("a") + attempt("a") + verdict("a"));
  const { checkpoint } = await derive(dir);
  checkpoint.tail = Array.from({ length: entries }, (_, i) => ({ step: `step "${i}" é 漢 😀 \n \u2028`, fingerprint: `${i}`.padStart(600, "0") }));
  return checkpoint;
}

for (const entries of [0, 1, 1_999, 2_000, 2_001, 4_000, 5_003]) {
  test(`W1-T19470: the saved file equals one JSON text, with a list of ${entries}`, () =>
    withTempDir("analytics-parts-same", async (dir) => {
      const checkpoint = await largeCheckpoint(dir, entries);
      // What a plain JSON text leaves out, turns into null or asks for its own form.
      Object.assign(checkpoint, { left: undefined, call: () => 1, empty: {}, none: [], when: new Date(0), map: new Map([[1, 2]]), "ké\"y": null,
        holes: Array.from({ length: entries }, (_, i) => (i % 3 === 0 ? undefined : { i, gone: undefined })) });
      analytics.writeAnalyticsCheckpoint(dir, checkpoint);
      const written = readFileSync(join(dir, CHECKPOINT), "utf8");
      const { snapshotHidden } = JSON.parse(written) as { snapshotHidden: unknown };
      assert.ok(snapshotHidden !== undefined, "the hidden fields travel in the file");
      assert.ok(written === JSON.stringify({ ...checkpoint, snapshotHidden }), "the file is the same to the byte");
    }));
}

test("W1-T19470: no text is as long as the saved file, which is the same to the byte", (t) =>
  withTempDir("analytics-parts-short", async (dir) => {
    const checkpoint = await largeCheckpoint(dir, 20_000);
    const real = JSON.stringify;
    let longest = 0;
    t.mock.method(JSON, "stringify", (...args: Parameters<typeof JSON.stringify>) => {
      const text = real(...args);
      longest = Math.max(longest, text?.length ?? 0);
      return text;
    });
    analytics.writeAnalyticsCheckpoint(dir, checkpoint);
    const file = readFileSync(join(dir, CHECKPOINT), "utf8");
    const size = file.length;
    assert.ok(size > 12_000_000, `positive control: the file is large (${size})`);
    assert.ok(longest < size / 8, `the longest text is one part of it (${longest} of ${size})`);
    const { snapshotHidden } = JSON.parse(file) as { snapshotHidden: unknown };
    assert.ok(file === real({ ...checkpoint, snapshotHidden }), "the file is what one text would have been");
  }));

test("W1-T19470: a save that fails halfway leaves the last checkpoint whole", () =>
  withTempDir("analytics-parts-half", async (dir) => {
    const checkpoint = await largeCheckpoint(dir, 6_000);
    analytics.writeAnalyticsCheckpoint(dir, checkpoint);
    const before = readFileSync(join(dir, CHECKPOINT), "utf8");
    let halfway = "";
    const breaking = { toJSON: () => {
      halfway = readdirSync(dir).filter((name) => name.startsWith(`${CHECKPOINT}.tmp`)).map((name) => readFileSync(join(dir, name), "utf8")).join("");
      assert.equal(readFileSync(join(dir, CHECKPOINT), "utf8"), before, "the last checkpoint stands while the new one is being written");
      throw new Error("the save ends here");
    } };
    analytics.writeAnalyticsCheckpoint(dir, { ...checkpoint, tail: [...checkpoint.tail, breaking as never] });
    assert.ok(halfway.length > 1_000_000, "positive control: parts of the new one were on disk, under another name");
    assert.equal(readFileSync(join(dir, CHECKPOINT), "utf8"), before);
    assert.ok(analytics.readAnalyticsCheckpoint(dir) !== undefined, "and it still reads");
  }));

test("W1-T19470: a resume shares the records that never change, and leaves them as they were", () =>
  withTempDir("analytics-shared", async (dir) => {
    const live = join(dir, "ledger.ndjson");
    writeFileSync(live, assignment("a") + attempt("a") + verdict("a") + assignment("b") + verdict("early"));
    const { checkpoint: first } = await derive(dir);
    assert.deepEqual(records(first).map(([name, list]) => [name, list.map(([id]) => id)]),
      [["assignments", ["a", "b"]], ["attempts", ["a"]], ["terminals", ["a"]], ["pending", ["early"]]], "positive control: every list has a record");
    const text = JSON.stringify(first);
    // Frozen: in this strict module graph a change throws, and the refresh would fail.
    for (const [, list] of records(first)) for (const [, record] of list) Object.freeze(record);

    // Each record is met again: a result for b, a second one for a, the assignment that "early" waited for.
    appendFileSync(live, attempt("b") + verdict("b") + verdict("a") + attempt("a") + assignment("a") + assignment("early"));
    const resumed = await derive(dir, first);
    assert.equal(resumed.scan?.mode, "resume");
    const next = new Map(records(resumed.checkpoint).flatMap(([name, list]) => list.map(([id, record]) => [`${name === "pending" ? "terminals" : name} ${id}`, record])));
    for (const [name, list] of records(first)) {
      for (const [id, record] of list) assert.ok(next.get(`${name === "pending" ? "terminals" : name} ${id}`) === record, `${name} ${id} is the same record`);
    }
    assert.equal(JSON.stringify(first), text, "the checkpoint it resumed from is unchanged, so a stopped refresh can start from it again");

    const scratch = await derive(dir);
    assert.equal(scratch.scan?.mode, "full");
    assert.deepEqual(resumed.snapshot, scratch.snapshot, "the same figures as a read from nothing");
  }));
