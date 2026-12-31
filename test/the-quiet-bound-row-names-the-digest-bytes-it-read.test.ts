import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { ledgerRotationEntries } from "#src/lib/ledger-union.js";
import {
  createQuietBoundHistory, quietHistoryOptions, runQuietWorkerWatchdog, QUIET_BASIS_LEDGER_STEP, type QuietBoundHistory,
} from "#src/lib/quiet-worker-watchdog.js";
import { createEscalationTriageHistoryReader } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const history = () => createQuietBoundHistory({ holder: "test.w1-t10052", createReader: createEscalationTriageHistoryReader });

async function boundRow(dir: string, read: QuietBoundHistory): Promise<Record<string, unknown>> {
  let ms = 0;
  let row: Record<string, unknown> | undefined;
  const dog = runQuietWorkerWatchdog({
    taskId: "W1-T10052", runId: "quiet-bound", rootPid: () => undefined, provider: () => "codex",
    ...quietHistoryOptions(dir, read), clock: clockFromMillisFn(() => ms),
    fallbackBoundMs: 60_000, quietFloorMs: 1_000, judge: async () => undefined,
    ledger: (step, extra) => { if (step === QUIET_BASIS_LEDGER_STEP) row = extra; },
  });
  ms = 2_000;
  await dog.tick();
  assert.ok(row, "the watchdog emitted its quiet-bound row");
  assert.equal(row.history_ok, true);
  return row;
}

test("W1-T10052: a first quiet-bound pass names the digest bytes it read", async (t) => {
  const rows = Array.from({ length: 1_000 }, (_, i) => ({
    ts: "2026-10-01T00:00:00.000Z", run_id: `run-${i}`, step: "worker.state", state: "quiet",
    detail: "routing evidence 🚀".repeat(30),
  }));
  const fixture = writeLedger([], { scope: t, rotations: [
    { at: "2026-10-01T01:00:00.000Z", gz: true, rows },
    { at: "2026-10-01T02:00:00.000Z", rows: rows.slice(0, 2) },
  ] });
  const entries = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir);
  const archiveBytes = entries.reduce((sum, entry) => sum + statSync(entry.path).size, 0);
  const first = await boundRow(fixture.dir, history());
  assert.equal(first.history_rows, rows.length);
  const digestDir = join(fixture.dir, "cache", "rotation-digests", "test%2Ew1-t10052");
  const digests = readdirSync(digestDir).map((name) => readFileSync(join(digestDir, name)));
  assert.equal(digests.length, entries.length, "the first reader published one digest per archive");
  assert.ok(digests.some((buf) => buf[0] === 0x28 && zstdDecompressSync(buf).length > buf.length), "a packed digest is in the corpus");
  const digestBytes = digests.reduce((sum, buf) => sum + buf.length, 0);
  assert.notEqual(digestBytes, archiveBytes, "digest sizes distinguish the counters from archive stat sizes");

  const fresh = history();
  const row = await boundRow(fixture.dir, fresh);
  assert.equal(row.history_rows, first.history_rows);
  assert.equal(row.history_digest_hits, entries.length);
  assert.equal(row.history_digest_misses, 0);
  assert.equal(row.history_digest_bytes, digestBytes);
  assert.equal(row.history_archive_bytes_read, 0);
  assert.equal(row.history_rotation_bytes_unseen, archiveBytes);
  assert.equal(row.history_rotation_bytes_reused, 0);

  const reused = await boundRow(fixture.dir, fresh);
  assert.equal(reused.history_rows, first.history_rows);
  assert.equal(reused.history_digest_hits, 0);
  assert.equal(reused.history_digest_misses, 0);
  assert.equal(reused.history_digest_bytes, 0);
  assert.equal(reused.history_archive_bytes_read, 0);
  assert.equal(reused.history_rotation_bytes_unseen, 0);
  assert.equal(reused.history_rotation_bytes_reused, archiveBytes);
});

test("W1-T10052: a digest miss names the archive bytes it read", async (t) => {
  const rows = [{ ts: "2026-10-01T00:00:00.000Z", run_id: "run", step: "worker.state", state: "quiet", detail: "🚀".repeat(1_000) }];
  const fixture = writeLedger([], { scope: t, rotations: [
    { at: "2026-10-01T01:00:00.000Z", gz: true, rows },
    { at: "2026-10-01T02:00:00.000Z", rows },
  ] });
  const entries = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir);
  const archiveBytes = entries.reduce((sum, entry) => sum + statSync(entry.path).size, 0);
  const first = await boundRow(fixture.dir, history());
  assert.equal(first.history_rows, 1);
  rmSync(join(fixture.dir, "cache", "rotation-digests"), { recursive: true });

  const row = await boundRow(fixture.dir, history());
  assert.equal(row.history_rows, first.history_rows);
  assert.equal(row.history_digest_hits, 0);
  assert.equal(row.history_digest_misses, entries.length);
  assert.equal(row.history_digest_bytes, 0, "writing replacement digests does not count as reading them");
  assert.equal(row.history_archive_bytes_read, archiveBytes, "compressed archives count their stored bytes");
  assert.equal(row.history_rotation_bytes_unseen, archiveBytes);
  assert.equal(row.history_rotation_bytes_reused, 0);
});
