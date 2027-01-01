import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildGather, checkRetroIntegrity, gatherRuns, loadMarker, markerForPublishedGather, MarkerCorruptError,
  ownBranchOf, renderGather, retroCreditsForPass, retroRunWindow, RETRO_MAX_RUNS_PER_PASS, saveMarker, shippedSince,
  type LedgerRecord, type RetroMarker, type ShippedGithub,
} from "#src/lib/retro.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 30, 0, minute)).toISOString();
const runId = (id: number) => `attempt-${id}`;
const taskId = (id: number) => `W1-T${id}`;
const url = (id: number) => `https://github.com/o/r/pull/${id}`;
const key = (id: number) => `${runId(id)}|${url(id)}`;
const start = (id: number, minute: number): LedgerRecord =>
  ({ ts: at(minute), run_id: runId(id), task_id: taskId(id), task_class: "src", step: "run.start", type: "implement" });
const credited = (id: number, started: number, merged: number): LedgerRecord[] => [
  start(id, started),
  { ts: at(started), run_id: runId(id), step: "verdict", verdict: "blocked_ci", pr_url: url(id) },
  { ts: at(merged), run_id: "credit-sweep", task_id: taskId(id), step: "verdict.merged", pr_url: url(id) },
];
const github: ShippedGithub = {
  findMergedByTrailer: () => null,
  headRefName: (prUrl) => ownBranchOf(runId(Number(prUrl.split("/").at(-1)))),
};

function gather(rows: LedgerRecord[], marker?: RetroMarker, gateway = github) {
  return buildGather({
    ledgerNdjson: rows.map((row) => JSON.stringify(row)).join("\n"),
    learningsMd: "",
    sinceTs: marker?.ts,
    creditedKeys: new Set(marker?.credited_keys),
    github: gateway,
  });
}

test("W1-T20115 criterion 1: a merge the prior retro listed is not re-listed when the marker precedes its credit batch", (t) => {
  const path = join(ownedFixtureDir(t, "retro-credit-marker").dir, "last-retro.json");
  const rows = [...credited(1, 1, 8), start(2, 2)];
  const first = gather(rows);
  assert.deepEqual(first.mergedSince.map((row) => row.runId), [runId(1)]);
  assert.deepEqual(first.shipped.map((row) => row.runId), [runId(1)]);
  saveMarker(path, markerForPublishedGather(first, at(2)));
  const marker = loadMarker(path);
  assert.deepEqual(marker?.credited_keys, [key(1)]);

  rows.push(...credited(3, 3, 4));
  const next = gather(rows, marker);
  assert.deepEqual(next.shipped.map((row) => row.runId), [runId(3)]);
  assert.deepEqual(next.mergedSince.map((row) => row.runId), [runId(3)]);
  const runSummaries = gatherRuns(rows);
  const { deferredRunIds } = retroRunWindow(runSummaries, marker?.ts);
  const seenAtTrigger = retroCreditsForPass(shippedSince(runSummaries, marker?.ts, github).shipped,
    deferredRunIds, new Set(marker?.credited_keys));
  assert.deepEqual(seenAtTrigger, next.shipped);
  assert.deepEqual(checkRetroIntegrity(seenAtTrigger.length, next.shipped.length), { ok: true });

  const middleMarker = markerForPublishedGather(next, at(3));
  assert.deepEqual(new Set(middleMarker.credited_keys), new Set([key(1), key(3)]));
  const third = gather([...rows, start(4, 8)], middleMarker);
  assert.deepEqual(third.shipped, []);
  assert.deepEqual(markerForPublishedGather(third, at(8)).credited_keys, []);
});

test("W1-T20115 criterion 2: a run deferred past the cap is listed once, by the cycle that consumes it", () => {
  const last = RETRO_MAX_RUNS_PER_PASS + 1;
  const rows = [...Array.from({ length: last - 1 }, (_, i) => start(i + 1, i + 1)), ...credited(last, last, last + 2)];
  const first = gather(rows);
  assert.deepEqual(first.shipped, []);
  assert.deepEqual(first.mergedSince, []);
  assert.equal(first.closureByClass.find((row) => row.taskClass === "src")?.merged, 1);
  const marker = markerForPublishedGather(first, at(last - 1));
  assert.deepEqual(marker.credited_keys, []);
  const second = gather(rows, marker);
  assert.deepEqual(second.shipped.map((row) => row.runId), [runId(last)]);
  assert.deepEqual(second.mergedSince.map((row) => row.runId), [runId(last)]);
  assert.deepEqual(gather(rows, markerForPublishedGather(second, at(last))).shipped, []);
});

test("W1-T20115 criterion 3: the published marker records the keys it rendered and prunes those at or before it", (t) => {
  const path = join(ownedFixtureDir(t, "retro-credit-prune").dir, "last-retro.json");
  const result = gather([
    ...credited(1, 1, 2), ...credited(2, 2, 3), ...credited(3, 3, 5),
    start(4, 1), { run_id: runId(4), step: "verdict", verdict: "merged" },
  ]);
  const report = renderGather(result);
  assert.ok(report.includes(url(1)) && report.includes(url(2)) && report.includes(url(3)));
  saveMarker(path, markerForPublishedGather(result, at(3)));
  assert.deepEqual(loadMarker(path)?.credited_keys, [key(3)]);
  const beforeStart = markerForPublishedGather(result, at(0));
  assert.ok(beforeStart.credited_keys?.includes(`${runId(4)}|`));
  writeFileSync(path, JSON.stringify({ ...beforeStart, credited_keys: [123] }));
  assert.throws(() => loadMarker(path), MarkerCorruptError);
});

test("W1-T20115 criterion 4: a merge whose run started before the marker is still credited", () => {
  const result = gather(credited(1, 1, 3), { ts: at(2), learnings_count: 0, runs_seen: 1, credited_keys: [] });
  assert.equal(result.totalRuns, 0);
  assert.deepEqual(result.shipped.map((row) => row.prUrl), [url(1)]);
  assert.deepEqual(markerForPublishedGather(result, at(2)).credited_keys, [key(1)]);
});

test("W1-T20115 criterion 5: a foreign PR head is still rejected and never credited", () => {
  const result = gather(credited(1, 1, 3), { ts: at(2), learnings_count: 0, runs_seen: 1, credited_keys: [] },
    { ...github, headRefName: () => "run-someone-else" });
  assert.deepEqual(result.shipped, []);
  assert.ok(result.discrepancies.some((line) => line.includes("REJECTED") && line.includes(url(1))));
  assert.deepEqual(markerForPublishedGather(result, at(2)).credited_keys, []);
});

test("W1-T20115 criterion 6: a marker without credited_keys scopes the window as before", (t) => {
  const path = join(ownedFixtureDir(t, "retro-legacy-marker").dir, "last-retro.json");
  const legacy = { ts: at(2), learnings_count: 7, runs_seen: 2 };
  writeFileSync(path, JSON.stringify(legacy));
  const marker = loadMarker(path);
  assert.deepEqual(marker, legacy);
  const result = gather([...credited(1, 1, 2), ...credited(2, 2, 4), ...credited(3, 3, 4)], marker);
  assert.equal(result.totalRuns, 1);
  assert.equal(result.consumedThroughTs, at(3));
  assert.deepEqual(result.mergedSince.map((row) => row.runId), [runId(3)]);
  assert.deepEqual(result.shipped.map((row) => row.runId), [runId(2), runId(3)]);
  assert.deepEqual(new Set(markerForPublishedGather(result, at(3)).credited_keys), new Set([key(2), key(3)]));
});

test("W1-T20115 criterion 7: the run cap and consumed cursor for the same ledger are unchanged", () => {
  const cap = RETRO_MAX_RUNS_PER_PASS;
  const rows = [...credited(1, 1, cap + 4), ...Array.from({ length: cap + 2 }, (_, i) => start(i + 2, i + 2))];
  const marker = { ts: at(0), learnings_count: 0, runs_seen: 0 };
  const without = gather(rows, marker);
  const withKeys = gather(rows, { ...marker, credited_keys: [key(1)] });
  assert.equal(without.totalRuns, cap);
  assert.equal(without.runsDeferred, 3);
  assert.equal(without.consumedThroughTs, at(cap));
  assert.equal(withKeys.totalRuns, cap);
  assert.equal(withKeys.runsDeferred, 3);
  assert.equal(withKeys.consumedThroughTs, at(cap));
  assert.deepEqual(withKeys.shipped, []);
  assert.deepEqual(withKeys.byClass, without.byClass);
  assert.deepEqual(withKeys.closureByClass, without.closureByClass);
});
