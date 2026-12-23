import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { readLedgerUnionRawLinesAsync, readLedgerUnionRawLinesSync } from "#src/lib/ledger-union.js";
import { checkReaderAgreement, type ReaderAgreementOptions, type ReaderFigures } from "#src/lib/reader-agreement.js";
import { readLedgerUnionBounded } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/**
 * W1-T18402 — THE READER AGREEMENT CHECK READS EACH LOG ARCHIVE ONCE. Every check unpacked the same week of archives
 * four times: about 10 GiB, twice an hour, on the core host.
 *
 * An archive is SPOILED by overwriting it in place with bytes that are not gzip, at the same size and mtime. A check
 * that opens a spoiled archive cannot read it, so equal figures afterwards prove that it was not opened.
 */

type Row = Record<string, unknown>;
type Finding = Awaited<ReturnType<typeof checkReaderAgreement>>;
const FIRST = "W1-T100";
const SECOND = "W1-T200";
const at = (day: number, hour: number, minute = 0): string =>
  `2026-10-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`;
const encode = (rows: Row[]): string => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const attempt = (day: number, hour: number, task_id: string, run_id: string): Row[] => [
  { ts: at(day, hour), task_id, run_id, step: "run.start" },
  { ts: at(day, hour, 10), task_id, run_id, step: "verdict", verdict: "no_pr" },
];
const halt = (day: number, hour: number, task: string): Row =>
  ({ ts: at(day, hour), task_id: task, task, run_id: "halt", step: "dispatch.circuit_broken" });
const deploy = (day: number, hour: number, instance: string): Row =>
  ({ ts: at(day, hour), task_id: "DEPLOY", run_id: `d-${day}-${hour}`, step: "deploy.ok", instance });
const noise = (day: number, hour: number): Row[] => Array.from({ length: 40 }, (_, i) =>
  ({ ts: at(day, hour, i), task_id: "DAEMON", run_id: `n-${day}-${hour}-${i}`, step: "daemon.alive" }));

function archive(dir: string, day: number, hour: number, rows: Row[]): string {
  const path = join(dir, `ledger.2026-10-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}-00-00-000Z.ndjson.gz`);
  writeFileSync(path, gzipSync(encode(rows)));
  // A whole-second stamp, which `spoil` can set again exactly.
  utimesSync(path, day * 86_400 + hour * 3_600, day * 86_400 + hour * 3_600);
  return path;
}

function corpus(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "w1-t18402-agreement");
  const shared = attempt(10, 2, FIRST, "a-2");
  const older = archive(dir, 10, 4, [...attempt(10, 1, FIRST, "a-1"), ...shared, ...attempt(10, 3, SECOND, "b-1"), deploy(10, 3, "W1"), ...noise(10, 3)]);
  // A rotation replays rows of the one before it, and its newest row is one that no figure reads.
  const newer = archive(dir, 10, 8, [...shared, halt(10, 5, FIRST), deploy(10, 6, "W1"), ...noise(10, 7)]);
  const path = join(dir, "ledger.ndjson");
  writeFileSync(path, encode([deploy(10, 9, "W2")]));
  return { dir, path, older, newer };
}

function spoil(path: string): void {
  const { size, mtimeMs } = statSync(path);
  writeFileSync(path, Buffer.alloc(size, 0x78));
  utimesSync(path, mtimeMs / 1_000, mtimeMs / 1_000);
  assert.equal(statSync(path).mtimeMs, mtimeMs, "the spoiled archive keeps its stamp");
}

/** Figures nothing real can equal, so each real figure comes back as a finding that carries its value. */
const sentinel: ReaderFigures = { dispatchStreaks: { [FIRST]: -1, [SECOND]: -1 }, healthyDeploys: { W1: "none", W2: "none" } };
const SIDES = ["boardReader", "independentReader"] as const;

/** Each reader's figures and the last check's `reader.agreement` counts. */
async function figures(path: string, extra: Partial<ReaderAgreementOptions> = {}): Promise<{ found: Finding[]; counts: unknown[] }> {
  const found: Finding[] = [];
  const counts: unknown[] = [];
  for (const side of SIDES) {
    found.push(await checkReaderAgreement({
      ledgerPath: path, runId: "SWEEP-t18402", ...extra, [side]: () => sentinel,
      appendLine: (_path, row) => { if (row.step === "reader.agreement") counts.push([row.lines_scanned, row.rows_kept]); },
    }));
  }
  return { found, counts };
}

/** The same figures from readers that hold nothing and open every archive. */
const fresh = (path: string) => figures(path, { boardCorpus: readLedgerUnionBounded, independentCorpus: readLedgerUnionRawLinesSync });

test("W1-T18402 criterion 1: a later check opens no archive that it has read and returns the same figures", async (t) => {
  const { path, older, newer } = corpus(t);
  const expected = await fresh(path);
  assert.deepEqual(await figures(path), expected, "the first check");
  assert.equal(expected.found[0]!.find((f) => f.subject === FIRST)?.independent_value, 2, "the streak spans both archives");
  spoil(older);
  spoil(newer);
  assert.deepEqual(await figures(path), expected, "the second check, with every archive unreadable");
  // Positive control: a check that opens the spoiled archives cannot give these figures.
  await assert.rejects(checkReaderAgreement({ ledgerPath: path, runId: "x", boardReader: () => sentinel,
    independentCorpus: readLedgerUnionRawLinesAsync, appendLine: () => {} }), /independent ledger corpus is incomplete/);
});

test("W1-T18402 criterion 2: a later check reads a new archive and a changed archive", async (t) => {
  const { dir, path, older, newer } = corpus(t);
  await figures(path);
  spoil(older);
  archive(dir, 10, 12, [...attempt(10, 11, FIRST, "a-3"), deploy(10, 11, "W2"), ...noise(10, 11)]);
  const next = await figures(path);
  for (const [i, value] of (["independent_value", "board_value"] as const).entries()) {
    assert.equal(next.found[i]!.find((f) => f.subject === FIRST)?.[value], 3, "the new archive's attempt counts");
    assert.equal(next.found[i]!.find((f) => f.subject === "W2")?.[value], at(10, 11), "and so does its deploy");
  }
  writeFileSync(newer, gzipSync(encode([halt(10, 5, FIRST), deploy(10, 7, "W1"), ...noise(10, 7)])));
  const changed = await figures(path);
  assert.equal(changed.found[0]!.find((f) => f.subject === "W1")?.independent_value, at(10, 7));
  assert.equal(changed.found[1]!.find((f) => f.subject === "W1")?.board_value, at(10, 7));
});

test("W1-T18402 criterion 3: a task halted after the first check gets its whole week counted", async (t) => {
  const { dir, path } = corpus(t);
  await figures(path);
  archive(dir, 10, 12, [...attempt(10, 11, SECOND, "b-2"), halt(10, 11, SECOND), ...noise(10, 11)]);
  const next = await figures(path);
  assert.deepEqual(next, await fresh(path));
  assert.equal(next.found[0]!.find((f) => f.subject === SECOND)?.independent_value, 2, "one attempt is in the oldest archive");
});

test("W1-T18402 criterion 4: each reader answers only from archives it read itself", async (t) => {
  const { path, older } = corpus(t);
  // Only the board reads here, so the independent reader has nothing held and must open the spoiled archive.
  await checkReaderAgreement({ ledgerPath: path, runId: "x", independentReader: () => sentinel, appendLine: () => {} });
  spoil(older);
  await checkReaderAgreement({ ledgerPath: path, runId: "x", independentReader: () => sentinel, appendLine: () => {} });
  await assert.rejects(checkReaderAgreement({ ledgerPath: path, runId: "x", boardReader: () => sentinel, appendLine: () => {} }),
    /independent ledger corpus is incomplete/);
});

test("W1-T18402 criterion 5: a malformed archive is refused by every check", async (t) => {
  const { dir, path } = corpus(t);
  writeFileSync(join(dir, "ledger.2026-10-10T10-00-00-000Z.ndjson.gz"), gzipSync(`${encode(noise(10, 9))}{"ts":"torn\n`));
  for (let check = 0; check < 2; check++) {
    for (const side of SIDES) {
      await assert.rejects(checkReaderAgreement({ ledgerPath: path, runId: "x", [side]: () => sentinel, appendLine: () => {} }), `${side} ${check}`);
    }
  }
});

test("W1-T18402 criterion 6: an archive that leaves the window is let go", async (t) => {
  const { dir, path, older } = corpus(t);
  await figures(path);
  mkdirSync(join(dir, "away"));
  const away = join(dir, "away", "older.gz");
  renameSync(older, away);
  await figures(path);
  renameSync(away, older);
  spoil(older);
  await assert.rejects(checkReaderAgreement({ ledgerPath: path, runId: "x", boardReader: () => sentinel, appendLine: () => {} }),
    /independent ledger corpus is incomplete/);
});

test("W1-T18402 criterion 7: held lines pass the same filter and dedupe as an archive's own", async (t) => {
  const { dir, older, newer } = corpus(t);
  const lines = readFileSync(join(dir, "ledger.ndjson"), "utf8").trim().split("\n");
  const asked: string[] = [];
  const read = await readLedgerUnionRawLinesAsync(dir, {
    liveFirst: true, order: "newest-first", keep: (line) => !line.includes("refused"),
    heldLines: async (entry) => { asked.push(entry.path); return entry.path === newer ? [lines[0]!, '{"a":"refused"}', '{"a":"held"}'] : undefined; },
  });
  assert.deepEqual(asked, [newer, older], "each archive is asked for once, in reading order");
  assert.deepEqual(read.rawLines.slice(0, 2), [lines[0], '{"a":"held"}']);
  assert.ok(read.rawLines.some((line) => line.includes('"a-1"')), "an archive with no held lines is read");
});
