// W1-T19763: compaction merges archives and rotation moves the live file away while a read of the whole log is under way.
import assert from "node:assert/strict";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { compactedArchiveName } from "#src/lib/ledger.js";
import {
  openLedgerUnion, readLedgerUnionRawLinesAsync, readLedgerUnionRawLinesSync, readLedgerUnionRecordsSync, realLedgerFs,
  type LedgerGrepFsDeps, type OpenLedgerUnionOptions,
} from "#src/lib/ledger-union.js";
import { createLedgerExactDedupe } from "#src/lib/ledger-exact-dedupe.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const row = (id: string, hour: number) => ({ ts: `2026-11-24T0${hour}:10:00.000Z`, step: "verdict", run_id: id });
const [A, B, C, D, LIVE] = [row("A", 1), row("B", 2), row("C", 3), row("D", 4), row("LIVE", 5)];
const archive = (hour: number): string => `ledger.2026-11-24T0${hour}-30-00-000Z.ndjson.gz`;
const text = (...rows: object[]): string => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const ids = (rows: Iterable<Record<string, unknown>>): unknown[] => [...rows].map((r) => r.run_id);
const parsed = (lines: readonly string[]): Record<string, unknown>[] => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

/** Four archives of one row each and a live file of one row. */
function log(scope: TestContext) {
  const { dir } = writeLedger([LIVE], { scope });
  [A, B, C, D].forEach((r, at) => { writeFileSync(join(dir, archive(at + 1)), gzipSync(text(r))); });
  return {
    dir,
    /** Compaction, as it leaves the folder: the merged file first, then its sources gone. */
    merge: () => {
      writeFileSync(join(dir, compactedArchiveName(C.ts)), gzipSync(text(B, C)));
      for (const hour of [2, 3]) rmSync(join(dir, archive(hour)));
    },
    /** Rotation: the live file becomes an archive and a new one starts with a later row. */
    rotate: () => {
      renameSync(join(dir, "ledger.ndjson"), join(dir, "ledger.2026-11-24T05-30-00-000Z.ndjson"));
      writeFileSync(join(dir, "ledger.ndjson"), text(row("NEXT", 6)));
    },
  };
}

/** The ids a streamed read yields when `change` lands after its first row, and the files it calls unread. */
async function streamed(dir: string, change: () => void, opts: OpenLedgerUnionOptions = {}) {
  const seen: unknown[] = [];
  const unread: string[] = [];
  const note = (path: string): void => { unread.push(basename(path)); };
  for await (const r of openLedgerUnion(dir, { ...opts, onUnreadArchive: note, onUnreadLive: note })) {
    if (seen.push(r.run_id) === 1) change();
  }
  return { seen, unread };
}

/** A file system on which `change` lands as the first archive is opened. */
function changingFs(change: () => void): LedgerGrepFsDeps {
  let changed = false;
  return { ...realLedgerFs, readFileSync: (path) => {
    const body = realLedgerFs.readFileSync(path);
    if (!changed && path.endsWith(archive(1))) { changed = true; change(); }
    return body;
  } };
}

test("W1-T19763: a streamed read finds archives merged during it in their merged file, in order, and calls nothing unread", async (scope) => {
  for (const opts of [{}, { dedupe: false }, { afterRotation: archive(1).replace("01-30", "00-30") }] satisfies OpenLedgerUnionOptions[]) {
    const { dir, merge } = log(scope);
    assert.deepEqual(await streamed(dir, merge, opts), { seen: ["A", "B", "C", "D", "LIVE"], unread: [] }, JSON.stringify(opts));
  }
});

test("W1-T19763: a row the read already gave comes once from the merged file, or again for a read that keeps no index", async (scope) => {
  const exactDedupe = { createLedgerExactDedupe };
  // A rotation copies rows into the next live file, so a read with `dedupe: false` always meets copies and drops them itself.
  for (const [opts, first] of [[{}, ["A"]], [{ exactDedupe }, ["A"]], [{ dedupe: false }, ["A", "A"]]] as Array<[OpenLedgerUnionOptions, string[]]>) {
    const { dir } = log(scope);
    const change = (): void => {
      writeFileSync(join(dir, compactedArchiveName(C.ts)), gzipSync(text(A, B, C)));
      for (const hour of [1, 2, 3]) rmSync(join(dir, archive(hour)));
    };
    assert.deepEqual(await streamed(dir, change, opts), { seen: [...first, "B", "C", "D", "LIVE"], unread: [] });
  }
});

test("W1-T19763: a streamed read still reads the live file that a rotation moves away during it", async (scope) => {
  const { dir, rotate } = log(scope);
  assert.deepEqual(await streamed(dir, rotate), { seen: ["A", "B", "C", "D", "LIVE"], unread: [] });
});

test("W1-T19763: a merged file put where an archive was already read is read too", async (scope) => {
  const { dir } = log(scope);
  const change = (): void => {
    writeFileSync(join(dir, "new"), gzipSync(text(A, B)));
    renameSync(join(dir, "new"), join(dir, archive(1)));
    rmSync(join(dir, archive(2)));
  };
  assert.deepEqual(await streamed(dir, change), { seen: ["A", "B", "C", "D", "LIVE"], unread: [] });
});

test("W1-T19763: the reads that return the whole log at once find the same rows after a merge and a rotation", async (scope) => {
  for (const name of ["merge", "rotate"] as const) {
    const records = log(scope);
    const read = readLedgerUnionRecordsSync(records.dir, { refuseIncomplete: true }, changingFs(records[name]));
    const raw = log(scope);
    const lines = readLedgerUnionRawLinesSync(raw.dir, { refuseIncomplete: true }, changingFs(raw[name]));
    const later = log(scope);
    let asked = 0;
    const awaited = await readLedgerUnionRawLinesAsync(later.dir, { refuseIncomplete: true, heldLines: async () => {
      if (++asked === 2) later[name]();
      return undefined;
    } });
    for (const [reader, got] of Object.entries({ records: ids(read.rows), raw: ids(parsed(lines.rawLines)), awaited: ids(parsed(awaited.rawLines)) })) {
      assert.deepEqual(got.filter((id) => id !== "NEXT"), ["A", "B", "C", "D", "LIVE"], `${name}: ${reader}`);
    }
    assert.deepEqual([read.ok, lines.ok, awaited.ok], [true, true, true], name);
  }
});

test("W1-T19763: an archive that is there but damaged stays unread, and so does a gone one that the read cannot replace", async (scope) => {
  const damaged = log(scope);
  const cut = (): void => writeFileSync(join(damaged.dir, archive(3)), gzipSync(text(C)).subarray(0, 12));
  assert.deepEqual(await streamed(damaged.dir, cut), { seen: ["A", "B", "D", "LIVE"], unread: [archive(3)] });

  const ruled: OpenLedgerUnionOptions[] = [{ dedupeWindowPerStep: 5 }, { throughRotation: archive(4) }, { stopAfterRotation: () => false },
    { selectRotation: ({ path }) => [1, 2, 3, 4].some((hour) => path.endsWith(archive(hour))) }];
  for (const opts of ruled) {
    const { dir, merge } = log(scope);
    assert.deepEqual(await streamed(dir, merge, opts), { seen: ["A", "D", "LIVE"], unread: [archive(2), archive(3)] }, JSON.stringify(opts));
  }
});
