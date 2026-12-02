// W1-T15628. OBSERVED in source at e408120d27: the stuck-state garden reads through ledgerRowsFor, which streams
// every manifest-selected rotation through openLedgerUnion on each pass, in a fresh child process, with no row
// cache. A rotation is written once, so its step-matching lines are stored on disk, and a later read answers it
// from the store without opening or decompressing it.
import assert from "node:assert/strict";
import { createReadStream, existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ledgerLineDigests, ledgerRowsFor, openLedgerUnion, type LedgerUnionStreamIO, type OpenLedgerUnionOptions } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const now = Date.now();
const iso = (hoursAgo: number) => fixedClock(now - hoursAgo * 3_600_000).iso();
const STEPS = ["garden.stuck", "pr.terminal"];
const rows = (hoursAgo: number, id: string) => [
  { ts: iso(hoursAgo), step: "garden.stuck", task: id },
  { ts: iso(hoursAgo), step: "pr.terminal", pr: id },
  { ts: iso(hoursAgo), step: "garden.stuck", task: id },
  { ts: iso(hoursAgo), step: "worker.activity", detail: `outside the steps ${id}` },
];
const fixture = () => writeLedger(rows(1, "live"), { rotations: [
  { at: iso(24 * 365), gz: true, rows: rows(24 * 365 + 1, "old") },
  { at: iso(30), gz: true, rows: rows(31, "a") },
  { at: iso(20), gz: false, rows: rows(21, "b") },
] });

function countingIo() {
  const opened: string[] = [];
  const io: LedgerUnionStreamIO = {
    readdirSync: (dir) => readdirSync(dir),
    existsSync: (path) => existsSync(path),
    createReadStream: (path, options) => (opened.push(path), createReadStream(path, options)),
    readFileSync: (path) => readFileSync(path),
  };
  const archives = () => opened.filter((path) => !path.endsWith("ledger.ndjson"));
  return { io, archives };
}

async function read(dir: string, opts: OpenLedgerUnionOptions, io?: LedgerUnionStreamIO) {
  const out: Array<Record<string, unknown>> = [];
  for await (const row of openLedgerUnion(dir, opts, io)) out.push(row);
  return out;
}

const store = (dir: string, steps = STEPS) => ledgerLineDigests(dir, { holder: "stuck-test", version: "1", steps });

test("W1-T15628 criterion 1: a second union read opens no archive, a new rotation is the only one opened, and the rows equal the unstored read's", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const full = await read(dir, { step: STEPS });
  assert.equal(full.filter((row) => row.task === "old").length, 1, "positive control: the oldest archive is read and its replay deduped");
  assert.ok(!full.some((row) => row.step === "worker.activity"), "positive control: the step filter holds");

  const first = countingIo();
  const s1 = store(dir);
  assert.deepEqual(await read(dir, { step: STEPS, rotationLines: s1 }, first.io), full, "stored rows equal the unstored read, in order");
  assert.equal(first.archives().length, 3, "a first read opens each archive");
  assert.deepEqual(s1.counts(), { hits: 0, parsed: 3, writeFailed: 0, pruned: 0 });

  const second = countingIo();
  const s2 = store(dir);
  assert.deepEqual(await read(dir, { step: STEPS, rotationLines: s2 }, second.io), full);
  assert.equal(second.archives().length, 0, "no archive is opened again");
  assert.equal(s2.counts().hits, 3);

  // A narrower read than the store's steps, with a window, is still answered by it and still filtered.
  const narrow = await read(dir, { step: "pr.terminal", since: iso(40), rotationLines: store(dir) });
  assert.deepEqual(narrow, await read(dir, { step: "pr.terminal", since: iso(40) }));
  assert.ok(narrow.length > 0 && narrow.every((row) => row.step === "pr.terminal"));

  writeLedger([], { dir, rotations: [{ at: iso(10), gz: true, rows: rows(11, "c") }] });
  const third = countingIo();
  assert.deepEqual(await read(dir, { step: STEPS, rotationLines: store(dir) }, third.io), await read(dir, { step: STEPS }));
  assert.equal(third.archives().length, 1, "only the new rotation is opened");
});

test("W1-T15628 criterion 2: ledgerRowsFor passes rotationLines through, and its second read opens no archive", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const query = { steps: STEPS };
  const plain = await ledgerRowsFor(dir, query);
  assert.ok(plain.archivesOpened.length >= 3, "positive control: the manifests select every archive");
  const s1 = store(dir);
  assert.deepEqual((await ledgerRowsFor(dir, query, { rotationLines: s1 })).rows, plain.rows);
  assert.equal(s1.counts().parsed, 3);
  const s2 = store(dir);
  assert.deepEqual((await ledgerRowsFor(dir, query, { rotationLines: s2 })).rows, plain.rows);
  assert.deepEqual(s2.counts(), { hits: 3, parsed: 0, writeFailed: 0, pruned: 0 }, "every archive is answered from the store");
});

test("W1-T15628 criterion 3: a store that cannot answer the read is refused", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = store(dir);
  await assert.rejects(read(dir, { rotationLines: s }), TypeError, "an unfiltered read needs every line");
  await assert.rejects(read(dir, { step: ["garden.stuck", "worker.activity"], rotationLines: s }), TypeError, "a step the store lacks");
  await assert.rejects(read(dir, { step: STEPS, rotationLines: s, onMalformedRow: () => {} }), TypeError);
  await assert.rejects(read(dir, { step: STEPS, rotationLines: s, onOversizedRow: () => {} }), TypeError);
  await assert.rejects(read(dir, { step: STEPS, rotationLines: s, rotationStartOffset: { name: "x", offset: 1 } }), TypeError);
  assert.throws(() => ledgerLineDigests(dir, { holder: "h", version: "1", steps: [] }), /at least one step/);
  assert.throws(() => ledgerLineDigests(dir, { holder: "", version: "1", steps: STEPS }), /holder/);
});

test("W1-T15628 criterion 4: an unread archive is still reported and never stored, and a changed rotation is read again", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gz = readdirSync(dir).filter((name) => name.endsWith(".ndjson.gz")).sort();
  const damaged = join(dir, gz[0]!);
  const good = readFileSync(damaged);
  writeFileSync(damaged, good.subarray(0, Math.floor(good.length / 2)));
  const unread: string[] = [];
  const s1 = store(dir);
  await read(dir, { step: STEPS, rotationLines: s1, onUnreadArchive: (path) => unread.push(path) });
  assert.deepEqual(unread, [damaged], "the torn archive is reported unread");
  assert.equal(s1.counts().parsed, 2, "a torn archive is not stored");
  const holderDir = join(dir, "cache", "rotation-digests", "stuck-test");
  assert.ok(!readdirSync(holderDir).includes(`${gz[0]}.lines.json`));

  const unreadAgain: string[] = [];
  await read(dir, { step: STEPS, rotationLines: store(dir), onUnreadArchive: (path) => unreadAgain.push(path) });
  assert.deepEqual(unreadAgain, [damaged], "still unread on the next pass: no store answers it");

  writeFileSync(damaged, good);
  utimesSync(damaged, new Date(now), new Date(now));
  const s3 = store(dir);
  const after = await read(dir, { step: STEPS, rotationLines: s3 });
  assert.deepEqual(after, await read(dir, { step: STEPS }));
  assert.equal(s3.counts().parsed, 1, "the repaired rotation is streamed, the others answered from the store");
  assert.equal(s3.counts().hits, 2);
});

test("W1-T15628 criterion 5: a store file for a rotation that is gone is pruned, and a foreign file is a miss", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await read(dir, { step: STEPS, rotationLines: store(dir) });
  const holderDir = join(dir, "cache", "rotation-digests", "stuck-test");
  const files = readdirSync(holderDir).sort();
  assert.equal(files.length, 3);
  writeFileSync(join(holderDir, files[0]!), JSON.stringify({ schema: 1, holder: "other", version: "1", lines: [] }));
  writeFileSync(join(holderDir, "ledger.2000-01-01T00-00-00-000Z.ndjson.gz.lines.json"), "{}");
  const s = store(dir);
  assert.deepEqual(await read(dir, { step: STEPS, rotationLines: s }), await read(dir, { step: STEPS }));
  assert.deepEqual(s.counts(), { hits: 2, parsed: 1, writeFailed: 0, pruned: 1 });
});
