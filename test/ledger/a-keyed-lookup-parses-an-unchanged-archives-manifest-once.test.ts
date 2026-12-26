/**
 * A keyed ledger lookup asks every archive the same question. The stored manifests it asks are parsed once per
 * process, and again only when an archive or a manifest changed, or when only the run ids on disk can decide.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ledgerArchiveMayHold, ledgerArchiveMayHoldSync, ledgerKeyManifestDirectory, pruneLedgerKeyManifests, realLedgerKeyManifestFs,
  rememberedArchiveSpan, type LedgerKeyManifestFs, type LedgerKeyQuery,
} from "#src/lib/ledger-key-manifest.js";
import { ledgerRowsFor, readLedgerUnionRecords } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const at = (day: number) => `2026-10-0${day}T00:00:00.000Z`;
const ARCHIVE = "ledger.2026-10-03T00-00-00-000Z.ndjson.gz";

function corpus(scope: TestContext) {
  const { dir } = writeLedger([{ ts: at(5), run_id: "run-live", task_id: "W1-T9", step: "verdict" }], {
    scope,
    rotations: [
      { at: at(3), gz: true, rows: [{ ts: at(2), run_id: "run-a", task_id: "W1-T1", step: "run.start", pr_number: 41 }] },
      { at: at(4), gz: true, rows: [{ ts: at(3), run_id: "run-b", task_id: "W1-T2", step: "verdict" }] },
    ],
  });
  return { dir, entry: { path: join(dir, ARCHIVE), form: "gzip" as const } };
}

/** The real files, counting how often a stored manifest or an archive is read. */
function counted(): { fs: LedgerKeyManifestFs; reads: () => number } {
  let reads = 0;
  return { fs: { ...realLedgerKeyManifestFs, readFileSync: (path) => { reads += 1; return realLedgerKeyManifestFs.readFileSync(path); } }, reads: () => reads };
}

test("a keyed lookup parses an unchanged archive's stored manifest once", async (t) => {
  const { dir, entry } = corpus(t);
  const { fs, reads } = counted();
  assert.deepEqual(await ledgerArchiveMayHold(dir, entry, { steps: ["run.start"] }, fs), { kind: "built", mayHold: true, torn: 0 });
  const afterFirst = reads();
  const questions: Array<[LedgerKeyQuery, boolean]> = [
    [{ steps: ["run.start"] }, true], [{ steps: ["verdict"] }, false], [{ taskIds: ["W1-T1"] }, true], [{ taskIds: ["W1-T2"] }, false],
    [{ prNumbers: [41] }, true], [{ prNumbers: [42] }, false], [{ since: at(3) }, false], [{ since: at(1) }, true],
    [{ taskIds: ["W1-T1"], steps: ["verdict"] }, false], [{ runIds: ["run-a"], steps: ["verdict"] }, false], [{ runIds: ["run-z"], taskIds: ["W1-T1"] }, true],
  ];
  for (const [query, mayHold] of questions) {
    assert.deepEqual(await ledgerArchiveMayHold(dir, entry, query, fs), { kind: "hit", mayHold, torn: 0 }, JSON.stringify(query));
    assert.deepEqual(ledgerArchiveMayHoldSync(dir, entry, query, fs), { kind: "hit", mayHold, torn: 0 }, JSON.stringify(query));
  }
  assert.equal(reads(), afterFirst, "no question read a file again");
  assert.deepEqual(rememberedArchiveSpan(dir, entry, fs), { minTs: at(2), maxTs: at(2) });
});

test("a question that turns on a run id is answered from the stored manifest", async (t) => {
  const { dir, entry } = corpus(t);
  const { fs, reads } = counted();
  await ledgerArchiveMayHold(dir, entry, {}, fs);
  const before = reads();
  assert.equal((await ledgerArchiveMayHold(dir, entry, { runIds: ["run-a"] }, fs) as { mayHold: boolean }).mayHold, true);
  assert.equal((ledgerArchiveMayHoldSync(dir, entry, { runIds: ["run-z"] }, fs) as { mayHold: boolean }).mayHold, false);
  assert.equal(reads(), before + 2);
});

test("a changed archive, a rewritten manifest and a missing one are each read again", async (t) => {
  const { dir, entry } = corpus(t);
  const manifest = join(ledgerKeyManifestDirectory(dir), `${ARCHIVE}.json`);
  const kind = async (): Promise<string> => (await ledgerArchiveMayHold(dir, entry, {})).kind;
  assert.equal(await kind(), "built");
  assert.equal(await kind(), "hit");
  utimesSync(entry.path, new Date(at(6)), new Date(at(6)));
  assert.equal(rememberedArchiveSpan(dir, entry), undefined, "a touched archive is not answered from memory");
  assert.equal(await kind(), "built");
  writeFileSync(manifest, "{not json");
  assert.equal(await kind(), "built");
  unlinkSync(manifest);
  assert.equal(await kind(), "built");
  assert.equal(await kind(), "hit");
});

test("an archive that is gone is unbuildable, and a manifest that could not be stored is not remembered", async (t) => {
  const { dir, entry } = corpus(t);
  const readOnly: LedgerKeyManifestFs = { ...realLedgerKeyManifestFs, writeFileSync: () => { throw Object.assign(new Error("read-only"), { code: "EROFS" }); } };
  assert.equal((await ledgerArchiveMayHold(dir, entry, {}, readOnly)).kind, "built");
  assert.equal(rememberedArchiveSpan(dir, entry), undefined);
  await ledgerArchiveMayHold(dir, entry, {});
  rmSync(entry.path);
  assert.deepEqual(ledgerArchiveMayHoldSync(dir, entry, {}), { kind: "unbuildable", error: "ENOENT" });
  const manifests = ledgerKeyManifestDirectory(dir);
  pruneLedgerKeyManifests(dir, new Set());
  assert.deepEqual(readdirSync(manifests), []);
});

test("rows read through remembered manifests are the full union's rows", async (t) => {
  const { dir } = corpus(t);
  const query: LedgerKeyQuery = { steps: ["verdict"] };
  const expected = (await readLedgerUnionRecords(dir, { step: ["verdict"] })).map((row) => row.run_id);
  for (let pass = 0; pass < 2; pass += 1) {
    const read = await ledgerRowsFor(dir, query);
    assert.deepEqual(read.rows.map((row) => row.run_id), expected);
    assert.deepEqual([read.archivesOpened.length, read.archivesSkipped, read.manifestsBuilt], [1, 1, pass === 0 ? 2 : 0]);
  }
  assert.ok(readFileSync(join(ledgerKeyManifestDirectory(dir), `${ARCHIVE}.json`), "utf8").includes("run-a"), "the stored manifest keeps the run ids");
});
