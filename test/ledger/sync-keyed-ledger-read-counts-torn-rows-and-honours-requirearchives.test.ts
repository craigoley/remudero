import assert from "node:assert/strict";
import { appendFileSync, readFileSync, unlinkSync, writeFileSync, utimesSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { ledgerKeyManifestDirectory, ledgerRowMatchesKeys, realLedgerKeyManifestFs, type LedgerKeyQuery } from "#src/lib/ledger-key-manifest.js";
import { ledgerRowsFor, ledgerRowsForSync, readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const day = (n: number): string => `2026-10-0${n}T00:00:00.000Z`;
const rotation = (n: number, gzip = false): string => `ledger.${day(n).replace(/[:.]/g, "-")}.ndjson${gzip ? ".gz" : ""}`;
const task = { task_id: "W1-T7" };
const archived = { ...task, ts: day(3), step: "dispatch", run_id: "run-seven", pr_number: 41 };
const live = { ...task, ts: day(7), step: "verdict", pr: "41" };
const other = { ts: day(3), task_id: "W1-T8", step: "review.posted", pr_url: "https://github.com/o/r/pull/41" };
const taskQuery = { taskIds: [task.task_id] };
const fragment = '{"step":';

test("ledgerRowsForSync counts torn rows across the live file and every listed rotation", (t) => {
  const { dir, path } = writeLedger([live], { scope: t, rotations: [
    { at: day(2), rows: [{ ...archived, ts: "invalid" }] },
    { at: day(4), gz: true, rows: [other] },
    { at: day(5), rows: [archived] },
  ] });
  const skipped = join(dir, rotation(4, true));
  appendFileSync(path, `  \nnull\n${fragment}`);
  appendFileSync(join(dir, rotation(2)), fragment);
  writeFileSync(skipped, gzipSync(`${JSON.stringify(other)}\n[]\n${fragment}\n${fragment}`));
  appendFileSync(join(dir, rotation(5)), fragment);

  const query = { ...taskQuery, since: day(3) };
  const first = ledgerRowsForSync(dir, query);
  assert.deepEqual(first.rows, [archived, live]);
  assert.deepEqual(first.archivesOpened, [join(dir, rotation(5))]);
  assert.equal(first.archivesSkipped, 1);
  assert.equal(first.torn, 5);

  const manifestPath = join(ledgerKeyManifestDirectory(dir), `${basename(skipped)}.json`);
  const stored = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(stored.manifest.torn, 2);
  for (const invalid of [undefined, -1, 1.5, "2"]) {
    writeFileSync(manifestPath, JSON.stringify({ ...stored, manifest: { ...stored.manifest, torn: invalid } }));
    const rebuilt = ledgerRowsForSync(dir, query);
    assert.equal(rebuilt.manifestsBuilt, 1);
    assert.equal(rebuilt.torn, first.torn);
  }

  const unreadPath = join(dir, rotation(5));
  const refused = ledgerRowsForSync(dir, query, { refuseIncomplete: true }, {
    ...realLedgerFs,
    readFileSync: (file) => {
      if (file === unreadPath) throw new Error("ledger rotation became unreadable");
      return readFileSync(file);
    },
  });
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.rows, []);
  assert.deepEqual(refused.unread, [unreadPath]);
  assert.equal(refused.torn, first.torn);
});

test("keyed sync read returns identical rows in identical order for every query", (t) => {
  const late = { ...archived, ts: day(1), step: "late.note" };
  const { dir } = writeLedger([live, archived], { scope: t, rotations: [
    { at: day(4), gz: true, rows: [archived, other] },
    { at: day(5), rows: [archived, late] },
  ] });
  const { rows } = ledgerRowsForSync(dir, {});
  assert.deepEqual(rows, [archived, other, late, live]);
  for (const name of [rotation(4, true), rotation(5)]) {
    const file = join(ledgerKeyManifestDirectory(dir), `${name}.json`);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    delete stored.manifest.torn;
    writeFileSync(file, JSON.stringify({ ...stored, reducerVersion: "2" }));
  }

  const queries: LedgerKeyQuery[] = [
    {}, taskQuery, { prNumbers: [41] }, { runIds: ["run-seven"] },
    { taskIds: ["absent"] }, { taskIds: [], steps: [] }, { steps: ["dispatch", "late.note"] },
    { since: day(4) }, { since: "invalid" },
    { ...taskQuery, prNumbers: [41], steps: ["dispatch", "review.posted"], since: day(3) },
  ];
  for (const [i, query] of queries.entries()) {
    const expected = readLedgerUnionRecordsSync(dir, {
      since: query.since,
      step: query.steps?.length ? query.steps : undefined,
      where: (row) => ledgerRowMatchesKeys(row, query),
    });
    const actual = ledgerRowsForSync(dir, query);
    assert.deepEqual(actual.rows, expected.rows, JSON.stringify(query));
    assert.equal(actual.manifestsBuilt, i === 0 ? 2 : 0);
  }
});

test("keyed sync read never opens an archive its key manifest rules out", async (t) => {
  const { dir, path } = writeLedger([live], { scope: t, rotations: [
    { at: day(4), gz: true, rows: [archived] },
    { at: day(5), rows: [other] },
  ] });
  const matched = join(dir, rotation(4, true));
  const skipped = join(dir, rotation(5));
  appendFileSync(skipped, fragment);
  assert.equal((await ledgerRowsFor(dir, taskQuery)).manifestsBuilt, 2);

  // This process remembers both manifests. Rewritten ones are read again.
  for (const file of [matched, skipped]) {
    utimesSync(join(ledgerKeyManifestDirectory(dir), `${basename(file)}.json`), new Date(day(6)), new Date(day(6)));
  }
  const manifestReads = t.mock.method(realLedgerKeyManifestFs, "readFileSync");
  const opened: string[] = [];
  const result = ledgerRowsForSync(dir, taskQuery, {}, {
    ...realLedgerFs,
    readFileSync: (file) => { opened.push(file); return readFileSync(file); },
  });
  assert.deepEqual(opened, [matched, path]);
  assert.deepEqual(manifestReads.mock.calls.map(({ arguments: [file] }) => file),
    [matched, skipped].map((file) => join(ledgerKeyManifestDirectory(dir), `${basename(file)}.json`)));
  assert.deepEqual(result.rows, [archived, live]);
  assert.equal(result.archivesSkipped, 1);
  assert.equal(result.torn, 1);
});

test("requireArchives returns ok false and no rows for a corpus without rotations", (t) => {
  const { dir, path } = writeLedger([live], { scope: t });
  appendFileSync(path, fragment);
  assert.deepEqual(ledgerRowsForSync(dir, taskQuery).rows, [live]);

  const result = ledgerRowsForSync(dir, taskQuery, { requireArchives: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.archivesOpened, []);
  assert.equal(result.torn, 1);
});

test("requireArchives reads a corpus with one rotation through keyed selection", (t) => {
  const { dir } = writeLedger([live], { scope: t, rotations: [{ at: day(4), rows: [archived] }] });
  const file = join(dir, rotation(4));
  const opts = { requireArchives: true };
  const matched = ledgerRowsForSync(dir, taskQuery, opts);
  assert.equal(matched.ok, true);
  assert.deepEqual(matched.rows, [archived, live]);
  assert.deepEqual(matched.archivesOpened, [file]);

  const liveOnly = { steps: ["verdict"], ...taskQuery };
  const skipped = ledgerRowsForSync(dir, liveOnly, opts);
  assert.equal(skipped.ok, true);
  assert.deepEqual(skipped.rows, [live]);
  assert.deepEqual(skipped.archivesOpened, []);
  assert.equal(skipped.archivesSkipped, 1);

  unlinkSync(file);
  assert.equal(ledgerRowsForSync(dir, liveOnly, opts).ok, false);
});
