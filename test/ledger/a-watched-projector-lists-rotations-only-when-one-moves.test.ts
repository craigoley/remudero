import assert from "node:assert/strict";
import { renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import type { Clock } from "#src/lib/clock.js";
import { createLedgerProjector, DIR_GATE_RELIST_MS, DIR_GATE_SETTLE_MS, openProjectorReadModel, watchLedgerDir, type LedgerDirWatch } from "#src/lib/ledger-projector.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import { makeTempDir } from "#src/lib/tmp.js";

const T0 = Date.parse("2026-09-30T12:00:00.000Z");
const line = (ms: number, run: string): string => `${JSON.stringify({ ts: new Date(ms).toISOString(), host: "h1", step: "run.start", run_id: run })}\n`;
const archiveName = (ms: number): string => `ledger.${new Date(ms).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`;

/** A state dir as the host's is: a sidecar moves its mtime every tick, so the directory-mtime gate never closes. */
function busyDir(t: TestContext, watch: LedgerDirWatch | undefined, archives = 8) {
  const ledgerDir = makeTempDir("projector-watch");
  const stateDir = makeTempDir("projector-watch-state");
  for (let i = 0; i < archives; i++) writeFileSync(join(ledgerDir, archiveName(T0 + i * 1_000)), gzipSync(line(T0 + i * 1_000, `r${i}`)));
  writeFileSync(join(ledgerDir, "ledger.ndjson"), line(T0 + archives * 1_000, "live"));
  let ms = Date.now();
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const db = openProjectorReadModel(stateDir, "core", clock);
  const got = acquireLease(db, { clock });
  if (!got.ok) throw new Error("lease");
  const projector = createLedgerProjector({ ledgerDir, db, lease: got.lease, clock, ...(watch ? { watch } : {}) });
  t.after(() => { projector.close(); db.close(); rmSync(ledgerDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
  const tick = () => {
    ms += 250;
    writeFileSync(join(ledgerDir, "inbox-proposals.json"), String(ms)); // a sidecar, not a rotation
    const unsettled = (ms - DIR_GATE_SETTLE_MS / 4) / 1000;
    utimesSync(ledgerDir, unsettled, unsettled);
    return projector.tick();
  };
  return { ledgerDir, tick, advance: (by: number) => void (ms += by) };
}

/** Lets the watch deliver what the kernel queued: production ticks are a timer apart. */
const turn = () => new Promise((resolve) => setTimeout(resolve, 50));

test("W1-T17630 criterion 1: a watched projector on a busy state dir lists rotations only when a ledger name moves", async (t) => {
  const busy = busyDir(t, watchLedgerDir);
  assert.equal(busy.tick().archivesRead, 8, "the first tick lists and reads every archive");
  for (let i = 0; i < 10; i++) {
    await turn();
    assert.equal(busy.tick().listed, false, `tick ${i}: only a sidecar moved, so no listing`);
  }
  writeFileSync(join(busy.ledgerDir, archiveName(T0 + 60_000)), gzipSync(line(T0 + 60_000, "new")));
  await turn();
  const fresh = busy.tick();
  assert.deepEqual([fresh.listed, fresh.archivesRead, fresh.fresh], [true, 1, 1], "a new rotation is listed and read");
  await turn();
  assert.equal(busy.tick().listed, false);
});

test("W1-T17630 criterion 1: a watched projector reads an archive replaced or rewritten under its name", async (t) => {
  const busy = busyDir(t, watchLedgerDir);
  busy.tick();
  await turn();
  busy.tick();
  const name = join(busy.ledgerDir, archiveName(T0));
  writeFileSync(`${name}.tmp`, gzipSync(line(T0 + 70_000, "renamed-over")));
  renameSync(`${name}.tmp`, name);
  await turn();
  const replaced = busy.tick();
  assert.deepEqual([replaced.listed, replaced.archivesRead, replaced.fresh], [true, 1, 1]);
  const rewritten = join(busy.ledgerDir, archiveName(T0 + 1_000));
  writeFileSync(rewritten, gzipSync(line(T0 + 1_000, "r9")));
  await turn();
  const inPlace = busy.tick();
  assert.deepEqual([inPlace.listed, inPlace.archivesRead, inPlace.fresh], [true, 1, 1]);
});

test("W1-T17630 criterion 2: a watched projector still lists every relist interval", async (t) => {
  const busy = busyDir(t, watchLedgerDir);
  busy.tick();
  await turn();
  assert.equal(busy.tick().listed, false);
  busy.advance(DIR_GATE_RELIST_MS);
  assert.equal(busy.tick().listed, true, "the interval relist runs with no event");
});

test("W1-T17630 criterion 2: a watch that fails or cannot start falls back to listing on every directory move", async (t) => {
  let fail: ((error: Error) => void) | undefined;
  let closed = 0;
  const failing = busyDir(t, (_dir, _onName, onError) => { fail = onError; return { close: () => { closed++; } }; });
  failing.tick();
  assert.equal(failing.tick().listed, false, "watching: no ledger event, no listing");
  fail!(new Error("inotify gone"));
  assert.equal(closed, 1, "a failed watch is closed");
  for (let i = 0; i < 3; i++) assert.equal(failing.tick().listed, true, "the busy dir is listed on every tick again");
  const unstartable = busyDir(t, () => { throw new Error("ENOSPC: no watches left"); });
  for (let i = 0; i < 3; i++) assert.equal(unstartable.tick().listed, true);
  const unwatched = busyDir(t, undefined);
  for (let i = 0; i < 3; i++) assert.equal(unwatched.tick().listed, true, "no watch: the directory-mtime gate alone, as before");
});
