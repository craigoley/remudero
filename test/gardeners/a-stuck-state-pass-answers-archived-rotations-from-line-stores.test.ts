// W1-T15629. OBSERVED in source at e408120d27 (Sol-lane RECON, 2026-12-01): each stuck-state pass, a fresh child
// process, streamed every manifest-selected rotation through ledgerRowsFor with no row cache. Its archived rotations
// are now answered from durable line stores (W1-T15628), so a pass streams only a rotation it has not seen.
import assert from "node:assert/strict";
import { readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  readStuckStateRows, stuckStateDigestHolder, stuckStateLineDigests, stuckStateReadSteps,
} from "#src/lib/stuck-state-gardener.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const now = Date.now();
const iso = (hoursAgo: number) => fixedClock(now - hoursAgo * 3_600_000).iso();
const rows = (hoursAgo: number, id: string) => [
  { ts: iso(hoursAgo), step: "daemon.boot", id },
  { ts: iso(hoursAgo), step: "flow.garden_filing_failed", reason: `unreadable ${id}` },
  { ts: iso(hoursAgo), step: "scout.garden_filing_failed", reason: `not read for flow ${id}` },
  { ts: iso(hoursAgo), step: "worker.activity", detail: `outside the steps ${id}` },
];
const archives = (dir: string) => readdirSync(dir).filter((name) => /^ledger\..+\.ndjson\.gz$/.test(name)).map((name) => join(dir, name));
/** A whole-second mtime, so {@link scramble} can restore it exactly: a Date keeps only milliseconds. */
const STAMP = new Date(Math.floor(now / 1000) * 1000 - 3_600_000);
function fixture() {
  const written = writeLedger(rows(1, "live"), { rotations: [
    { at: iso(24 * 365), gz: true, rows: rows(24 * 365 + 1, "old") },
    { at: iso(30), gz: true, rows: rows(31, "a") },
  ] });
  for (const path of archives(written.dir)) utimesSync(path, STAMP, STAMP);
  return written;
}
/** Same size, same mtime, unreadable bytes: a rotation that is opened now fails, and one answered from a store does not. */
function scramble(path: string): void {
  const { size, mtimeMs } = statSync(path);
  writeFileSync(path, Buffer.alloc(size, 0x2a));
  utimesSync(path, STAMP, STAMP);
  assert.equal(statSync(path).mtimeMs, mtimeMs, "fixture: the scrambled archive keeps its mtime");
}
const store = (dir: string) => join(dir, "cache", "rotation-digests", stuckStateDigestHolder(stuckStateReadSteps(["flow"])));

test("W1-T15629 criterion 1: a second stuck-state read opens no archive and returns the streamed read's rows", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const streamed = await readStuckStateRows(dir, ["flow"], null);
  assert.deepEqual(streamed.filter((row) => row.step === "daemon.boot").map((row) => row.id), ["old", "a", "live"], "positive control: every archive is read");
  assert.ok(!streamed.some((row) => row.step === "scout.garden_filing_failed"), "positive control: only the named gardens' refusals");

  const first = stuckStateLineDigests(dir, stuckStateReadSteps(["flow"]));
  assert.deepEqual(await readStuckStateRows(dir, ["flow"], first), streamed, "stored rows equal the streamed read, in order");
  assert.equal(first.counts().parsed, 2);
  for (const path of archives(dir)) scramble(path);
  assert.equal((await readStuckStateRows(dir, ["flow"], null)).length, 2, "positive control: a scrambled archive is unreadable when opened");
  const second = stuckStateLineDigests(dir, stuckStateReadSteps(["flow"]));
  assert.deepEqual(await readStuckStateRows(dir, ["flow"], second), streamed, "no archive is opened again");
  assert.deepEqual(second.counts(), { hits: 2, parsed: 0, writeFailed: 0, pruned: 0 });
});

test("W1-T15629 criterion 2: readStuckStateRows' default read writes one line store per step set, and the next pass reads it", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(stuckStateDigestHolder(stuckStateReadSteps(["flow", "scout"])), stuckStateDigestHolder(stuckStateReadSteps(["scout", "flow"])),
    "a store is named by its step set, not its order");
  assert.notEqual(stuckStateDigestHolder(stuckStateReadSteps(["flow"])), stuckStateDigestHolder(stuckStateReadSteps(["flow", "scout"])));
  const streamed = await readStuckStateRows(dir, ["flow"], null);
  assert.throws(() => readdirSync(store(dir)), /ENOENT/, "a null store writes nothing");
  assert.deepEqual(await readStuckStateRows(dir, ["flow"]), streamed);
  assert.equal(readdirSync(store(dir)).filter((name) => name.endsWith(".lines.json")).length, 2, "the default read stores each archive");
  for (const path of archives(dir)) scramble(path);
  assert.deepEqual(await readStuckStateRows(dir, ["flow"]), streamed, "the next default pass answers from the store");
});

test("W1-T15629 criterion 3: a new rotation is the only one streamed, and its rows join the stored ones", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await readStuckStateRows(dir, ["flow"]);
  writeLedger([], { dir, rotations: [{ at: iso(10), gz: true, rows: rows(11, "c") }] });
  const next = stuckStateLineDigests(dir, stuckStateReadSteps(["flow"]));
  const read = await readStuckStateRows(dir, ["flow"], next);
  assert.deepEqual(read, await readStuckStateRows(dir, ["flow"], null));
  // writeLedger([]) leaves the live file empty, so the read is the three rotations.
  assert.deepEqual(read.filter((row) => row.step === "daemon.boot").map((row) => row.id), ["old", "a", "c"]);
  assert.equal(next.counts().parsed, 1, "only the new rotation is streamed");
  assert.equal(next.counts().hits, 2);
});
