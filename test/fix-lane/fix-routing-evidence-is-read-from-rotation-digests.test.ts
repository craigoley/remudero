import assert from "node:assert/strict";
import { appendFileSync, readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { systemClock } from "#src/lib/clock.js";
import { clearFixRoutingEvidenceCache, fixArmEvidence, FIX_ROUTING_READ_WINDOW_MS,
  readFixRoutingRows } from "#src/lib/fix-routing-learner.js";
import { readLedgerUnionRecords } from "#src/lib/ledger-union.js";
import { fixLearnedArmsFor } from "#src/run-task.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const ts = new Date(NOW).toISOString();
const done = { ts, step: "fix.done", provider: "codex", selected_model: "gpt-6.2-sol", task_id: "W1-T1" };

test("W1-T15199 criterion 1: a fresh reader decompresses no rotations after the first read", async t => {
  const rotations = [1, 2, 3].map(i => ({
    at: new Date(NOW - i * 3_600_000).toISOString(),
    gz: true,
    rows: [{ ...done, ts: new Date(NOW - i * 3_600_000).toISOString() }],
  }));
  const { dir } = writeLedger([], { scope: t, rotations });
  const streamed = t.mock.method(zlib, "createGunzip");
  const buffered = t.mock.method(zlib, "gunzipSync");
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); clearFixRoutingEvidenceCache(); });

  const cold = await readFixRoutingRows(dir, NOW);
  assert.equal(cold.length, rotations.length);
  assert.equal(streamed.mock.callCount() + buffered.mock.callCount(), rotations.length);
  streamed.mock.resetCalls();
  buffered.mock.resetCalls();

  clearFixRoutingEvidenceCache();
  assert.deepEqual(await readFixRoutingRows(dir, NOW), cold);
  assert.equal(streamed.mock.callCount() + buffered.mock.callCount(), 0);
  const names = readdirSync(join(dir, "cache", "rotation-digests", "fix-routing-evidence")).sort();
  assert.deepEqual(names, rotations.map(({ at }) => `ledger.${at.replace(/[:.]/g, "-")}.ndjson.gz.json`).sort());
});

test("W1-T15199 criterion 2: live and rotated worker attempts retain only the twelve learner fields", async t => {
  const attempt = {
    step: "worker.attempt", ts, task_id: "W1-T1", sha: "head", provider: "codex", selected_model: "gpt-6.2-sol",
    subtype: "error", worker_exit: "signal", worker_subtype: "error_exit_null",
    worker_failure: "orphaned-by-process-exit", selection_assignment_id: "rotated", pushed_head_sha: "prior",
  };
  const payload = { usage: "x".repeat(5_000) };
  const live = { ...attempt, selection_assignment_id: "live" };
  const { dir } = writeLedger([{ ...live, ...payload }], {
    scope: t, rotations: [{ at: ts, gz: true, rows: [{ ...attempt, ...payload }] }],
  });
  t.after(clearFixRoutingEvidenceCache);
  assert.deepEqual(await readFixRoutingRows(dir, NOW), [attempt, live]);
});

test("W1-T15199 criterion 3: cold and durable reads preserve arm evidence from the full ledger union", async t => {
  const cutoff = new Date(NOW - FIX_ROUTING_READ_WINDOW_MS).toISOString();
  const before = new Date(Date.parse(cutoff) - 1).toISOString();
  const edge = { ...done, ts: cutoff, pushed_head_sha: "red", run_id: "edge" };
  const distinct = { ...edge, run_id: "different", extra: "same learner fields as edge" };
  const orphan = { ...done, selection_assignment_id: "orphan", subtype: "commit_refused" };
  const red = { ts, step: "fix.ci_not_green", task_id: edge.task_id, sha: "red" };
  const attempt = { ts, step: "worker.attempt", worker_failure: "orphaned-by-process-exit",
    selection_assignment_id: "orphan" };
  const unrelated = { ...done, step: "run.done", description: "fix.done" };
  const { dir, path } = writeLedger([edge, distinct, orphan, red, unrelated], { scope: t, rotations: [
    { at: before, gz: true, rows: [{ ...done, ts: before }] },
    { at: cutoff, gz: true, rows: [{ ...done, ts: before }, edge, unrelated] },
    { at: ts, rows: [attempt] },
  ] });
  appendFileSync(path, `{"ts":"${ts}","step":"fix.done",`);
  t.after(clearFixRoutingEvidenceCache);

  const full = await readLedgerUnionRecords(dir, { since: cutoff, step: ["fix.done", "fix.ci_not_green", "worker.attempt"] });
  assert.deepEqual(full, [edge, attempt, distinct, orphan, red]);
  const evidence = fixArmEvidence(full, NOW);
  assert.equal(evidence.arms[0]?.rounds, 2);
  assert.equal(evidence.infrastructureExcluded, 1);
  assert.equal(evidence.priorMean, 0.5);

  const cold = await readFixRoutingRows(dir, NOW);
  assert.deepEqual(fixArmEvidence(cold, NOW), evidence);
  clearFixRoutingEvidenceCache();
  const warm = await readFixRoutingRows(dir, NOW);
  assert.deepEqual(fixArmEvidence(warm, NOW), evidence);
  assert.deepEqual(warm, cold);
  assert.equal(Object.hasOwn(warm[0]!, "run_id"), false);
});

test("W1-T15199 criterion 4: each evidence read logs counts, timing, and any read error", async t => {
  t.mock.method(systemClock, "now", () => NOW);
  const { path } = writeLedger([done], { scope: t, rotations: [
    { at: ts, gz: true, rows: [{ ...done, task_id: "W1-T2" }] },
  ] });
  t.after(clearFixRoutingEvidenceCache);
  const receipts: Array<Record<string, unknown>> = [];
  const ledger = { ledgerPath: path, log: (step: string, fields?: Record<string, unknown>) => {
    if (step === "fix.routing_evidence_read" && fields) receipts.push(fields);
  } };
  const strike = { strike: 1, round: "ci-log" };

  assert.ok(await fixLearnedArmsFor(ledger, strike));
  assert.ok(await fixLearnedArmsFor(ledger, strike));
  clearFixRoutingEvidenceCache();
  assert.ok(await fixLearnedArmsFor(ledger, strike));
  const unavailable = await fixLearnedArmsFor({
    ...ledger, readFixRoutingRows: async () => { throw new Error("ledger unreadable"); },
  }, strike);
  assert.equal(unavailable, undefined, "the auction in this round has only headroom");
  assert.deepEqual(receipts.map(({ elapsed_ms, ...fields }) => {
    assert.ok(typeof elapsed_ms === "number" && Number.isFinite(elapsed_ms) && elapsed_ms >= 0);
    return fields;
  }), [
    { ...strike, rotations_from_digest: 0, rotations_parsed: 1, rows: 2 },
    { ...strike, rotations_from_digest: 0, rotations_parsed: 0, rows: 2 },
    { ...strike, rotations_from_digest: 1, rotations_parsed: 0, rows: 2 },
    { ...strike, rotations_from_digest: 0, rotations_parsed: 0, rows: 0, error: "Error: ledger unreadable" },
  ]);
});
