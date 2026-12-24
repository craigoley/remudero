// W1-T17905: every daemon start decompressed and parsed the ledger's archives twice, for the run-child settlements and for
// the restart history, though an archive never changes. The rows a start needs are now kept beside the ledger.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { bootLedgerDigests } from "#src/lib/boot-ledger-digests.js";
import { readRestartHistoryLines, restartHistoryDigests } from "#src/lib/daemon.js";
import { createLedgerRotationCache } from "#src/lib/ledger-rotation-cache.js";
import type { LedgerRotationHook } from "#src/lib/ledger-union.js";
import { bootRunChildMode, readRunChildModeUnion, runChildModeDigests } from "#src/lib/run-child-mode.js";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const EXTRA = ["ops.example_refreshed"];
/** The read as it was: every archive parsed from disk. */
const fromDisk: LedgerRotationHook = (_entry, parse) => parse();
const row = (at: string, step: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ ts: `2026-11-24T${at}.000Z`, step, ...extra });

function ledger(t: TestContext): { dir: string; archives: string[]; live: string } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1t17905-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archives = ["ledger.2026-11-24T09-00-00-000Z.ndjson.gz", "ledger.2026-11-24T10-00-00-000Z.ndjson.gz"].map((name) => join(dir, name));
  writeFileSync(archives[0]!, gzipSync([row("08:00:00", "run_child.settled", { run_id: "R1" }), row("08:00:01", "daemon.tick"), row("08:00:02", "run.start", { run_id: "R1", task_id: "A" }),
    row("08:00:03", EXTRA[0]!), '{"ts":"2026-11-24T08:00:04.000Z","step":"run_child.settled","run_', "not a row"].join("\n") + "\n"));
  writeFileSync(archives[1]!, gzipSync([row("09:30:00", "daemon.start"), row("09:30:01", "verdict", { run_id: "R1", note: 'names "run.start"' }),
    row("09:30:02", "daemon.tick", { note: "run_child.settled" })].join("\n") + "\n"));
  // Whole seconds, so that spoil can put the same time back.
  for (const archive of archives) utimesSync(archive, NOW / 1000, NOW / 1000);
  const live = join(dir, "ledger.ndjson");
  writeFileSync(live, [row("11:00:00", "run_child.settled", { run_id: "R2" }), row("11:00:01", "run.start", { run_id: "R3", task_id: "B" })].join("\n") + "\n");
  return { dir, archives, live };
}
/** Replaces an archive's bytes and nothing a reader can see from outside, so any later read of it fails. */
function spoil(path: string): void {
  const { size, atime, mtime } = statSync(path);
  writeFileSync(path, Buffer.alloc(size));
  utimesSync(path, atime, mtime);
}
const history = (dir: string, hook?: LedgerRotationHook): readonly string[] => readRestartHistoryLines(dir, NOW, hook, EXTRA);

test("W1-T17905 criterion 1: a second start reads no archive the first one read, for the settlements and the restart history", (t) => {
  const { dir, archives, live } = ledger(t);
  const boot = (): string[] => [...bootRunChildMode({ stateDir: dir, auto: true, liveRows: [], log: () => {} }).settledRunIds].sort();
  assert.deepEqual(boot(), ["R1", "R2"]);
  const first = history(dir);
  assert.equal(first.length, 4);
  archives.forEach(spoil);
  assert.throws(() => history(dir, fromDisk), /restart history unreadable/, "control: the archives can no longer be read");
  assert.deepEqual(boot(), ["R1", "R2"]);
  assert.deepEqual(history(dir), first);

  // A file rotated since the last start is the only one read; the live file is always read.
  writeFileSync(join(dir, "ledger.2026-11-24T11-30-00-000Z.ndjson.gz"), gzipSync(readFileSync(live)));
  writeFileSync(live, `${row("11:45:00", "run_child.settled", { run_id: "R4" })}\n`);
  assert.deepEqual(boot(), ["R1", "R2", "R4"]);
});

test("W1-T17905 criterion 2: every read returns the rows a read of each archive returns, before and after they are kept", (t) => {
  const { dir, archives } = ledger(t);
  const union = readRunChildModeUnion(dir, undefined, fromDisk);
  const lines = history(dir, fromDisk);
  const plain = readRestartHistoryLines(dir, NOW, fromDisk);
  assert.ok(union.rows.length === 3 && lines.length === 4 && plain.length === 3, "control: the reads differ in what they ask for");
  for (const when of ["first", "kept"]) {
    assert.deepEqual(readRunChildModeUnion(dir), union, when);
    assert.deepEqual(history(dir), lines, when);
    assert.deepEqual(readRestartHistoryLines(dir, NOW), plain, `${when}: a read without the extra step`);
  }

  // An archive whose size or time changed is read again, and one that cannot be read still refuses the start.
  writeFileSync(archives[0]!, gzipSync(`${row("08:00:00", "run_child.settled", { run_id: "R9" })}\n`));
  assert.deepEqual(readRunChildModeUnion(dir), readRunChildModeUnion(dir, undefined, fromDisk));
  writeFileSync(archives[0]!, "damaged");
  assert.deepEqual(readRunChildModeUnion(dir).unread, [archives[0]]);
  assert.throws(() => history(dir), /restart history unreadable/);
});

test("W1-T17905 criterion 3: a standby's warm read is answered from the same kept rows, and read once more from none", (t) => {
  const { dir, archives } = ledger(t);
  readRunChildModeUnion(dir);
  const first = history(dir);
  archives.forEach(spoil);
  const cache = createLedgerRotationCache();
  const steps = [...first.map((line) => (JSON.parse(line) as { step: string }).step)];
  const warm = (): readonly string[] => history(dir, cache.hook(steps, restartHistoryDigests(dir, EXTRA)));
  assert.deepEqual(warm(), first);
  assert.deepEqual(cache.counts(), { hits: 0, misses: 2 });
  rmSync(join(dir, "cache"), { recursive: true });
  assert.deepEqual(warm(), first, "the boot after the hand-over reads neither the archives nor the kept rows");
  assert.deepEqual(cache.counts(), { hits: 2, misses: 2 });
});

test("W1-T17905: rows kept for one list of steps never answer for another", (t) => {
  const { dir, archives } = ledger(t);
  const entry = { path: archives[0]!, form: "gzip" } as Parameters<LedgerRotationHook>[0];
  const parse = (): never => { throw new Error("the digest reads the archive itself"); };
  const steps = (wanted: string[]): unknown[] => bootLedgerDigests(dir, "probe", wanted)(entry, parse).rows.map((kept) => kept.step);
  assert.deepEqual(steps(["run.start"]), ["run.start"]);
  assert.deepEqual(steps(["run.start", "daemon.tick"]), ["daemon.tick", "run.start"]);
  assert.equal(bootLedgerDigests(dir, "probe", ["run.start"])(entry, parse).torn, 2, "a torn line is counted as a full read counts it");
  runChildModeDigests(dir)(entry, parse);
  assert.deepEqual(readdirSync(join(dir, "cache", "rotation-digests")).sort(), ["boot%2Erun-child-mode", "probe"]);
});
