// W1-T15785: Phase 0 of moving old ledger archives to Azure Blob cold storage. Nothing moves: the union readers read
// the cold index, tell a read whose window reaches a cold archive what it skipped, and record shadow evidence of
// which call sites a move would reach.
// @source-text-subject: the last test reads the cold index module's import list, which IS the no-network invariant.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  ledgerColdShadowStats,
  readLedgerColdIndex,
  resetLedgerColdShadowForTest,
  shadowColdCutoff,
  writeLedgerColdShadowCutoff,
  type LedgerColdExcluded,
} from "#src/lib/ledger-cold-index.js";
import { readLedgerCorpusPressure } from "#src/lib/ledger-compaction-rung.js";
import {
  auditLedgerUnion,
  openLedgerUnion,
  readLedgerUnionRawLinesSync,
  readLedgerUnionRecordsSync,
  resolveLedgerUnion,
  resolveLedgerUnionAsync,
} from "#src/lib/ledger-union.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OLD = "ledger.2026-11-01T00-00-00-000Z.ndjson";
const NEW = "ledger.2026-11-20T00-00-00-000Z.ndjson";

function corpus(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t15785-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, OLD), `${JSON.stringify({ ts: "2026-10-31T12:00:00.000Z", step: "a", n: 1 })}\n`);
  writeFileSync(join(dir, NEW), `${JSON.stringify({ ts: "2026-11-19T12:00:00.000Z", step: "a", n: 2 })}\n`);
  writeFileSync(join(dir, "ledger.ndjson"), `${JSON.stringify({ ts: "2026-11-25T12:00:00.000Z", step: "a", n: 3 })}\n`);
  return dir;
}

function coldIndex(dir: string, rows: unknown[]): void {
  mkdirSync(join(dir, "ledger-cold"), { recursive: true });
  writeFileSync(join(dir, "ledger-cold", "index.ndjson"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

const COLD_ROWS = [
  { archive: "ledger.2026-09-01T00-00-00-000Z.ndjson.gz", bytes: 10, sha256: "x", first_ts: "2026-08-30T00:00:00.000Z",
    last_ts: "2026-09-01T00:00:00.000Z", blob: "a", tier: "Cold", moved_at: "2026-12-01T00:00:00.000Z" },
  { archive: "ledger.2026-10-01T00-00-00-000Z.ndjson.gz", bytes: 10, sha256: "y", first_ts: "2026-09-01T00:00:00.000Z",
    last_ts: "2026-10-01T00:00:00.000Z", blob: "b", tier: "Cold", moved_at: "2026-12-01T00:00:00.000Z" },
];

async function openRead(dir: string, sinceTs?: string): Promise<{ rows: unknown[]; cold: LedgerColdExcluded[] }> {
  const cold: LedgerColdExcluded[] = [];
  const rows: unknown[] = [];
  for await (const row of openLedgerUnion(dir, { ...(sinceTs ? { sinceTs } : {}), onColdExcluded: (c) => cold.push(c) })) rows.push(row);
  return { rows, cold };
}

const audit = (dir: string, sinceTs?: string) =>
  auditLedgerUnion(dir, { dedupeWindowPerStep: 200, onRecord: () => {}, ...(sinceTs ? { sinceTs } : {}) });

test("W1-T15785 an audited full-history read is not ok when the cold index holds an archive", async (t) => {
  const dir = corpus(t);
  const before = await audit(dir);
  assert.equal(before.ok, true, "positive control: the same corpus audits ok with no cold index");
  coldIndex(dir, COLD_ROWS.slice(0, 1));
  const after = await audit(dir);
  assert.equal(after.ok, false);
  assert.deepEqual(after.coldExcluded, { count: 1, throughTs: "2026-09-01T00:00:00.000Z" });
  assert.equal(after.unread.length, 0, "the refusal is the cold reach, not an unread archive");
});

test("W1-T15785 a read windowed after the cold through-ts is not told about cold archives", async (t) => {
  const dir = corpus(t);
  coldIndex(dir, COLD_ROWS);
  const since = "2026-10-01T00:00:00.001Z";
  const opened = await openRead(dir, since);
  assert.deepEqual(opened.cold, []);
  assert.equal(opened.rows.length, 3);
  assert.equal(resolveLedgerUnion(dir, /"step"/, undefined, { sinceTs: since }).coldExcluded, undefined);
  assert.equal((await audit(dir, since)).ok, true);
  const atThrough = await openRead(dir, "2026-10-01T00:00:00.000Z");
  assert.equal(atThrough.cold.length, 1, "a window starting AT the through-ts still reaches the last cold archive");
});

test("W1-T15785 a reaching read names the count and through-ts of the cold archives it skipped", async (t) => {
  const dir = corpus(t);
  coldIndex(dir, COLD_ROWS);
  const want = { count: 2, throughTs: "2026-10-01T00:00:00.000Z" };
  const opened = await openRead(dir);
  assert.deepEqual(opened.cold, [want], "called exactly once per read");
  assert.equal(opened.rows.length, 3, "the read still answers from the host's archives");
  const resolved = resolveLedgerUnion(dir, /"step"/);
  assert.deepEqual(resolved.coldExcluded, want);
  assert.equal(resolved.matches.length, 3);
  assert.deepEqual((await resolveLedgerUnionAsync(dir, /"step"/)).coldExcluded, want);
  assert.deepEqual(readLedgerUnionRecordsSync(dir).coldExcluded, want);
  assert.deepEqual(readLedgerUnionRawLinesSync(dir).coldExcluded, want);
});

test("W1-T15785 a malformed cold index row makes every reaching read report it unreadable", async (t) => {
  const dir = corpus(t);
  coldIndex(dir, [COLD_ROWS[0], { archive: "ledger.x.ndjson.gz", bytes: 1 }]);
  const read = readLedgerColdIndex(dir);
  assert.equal(read.state, "unreadable");
  const opened = await openRead(dir, "2026-11-30T00:00:00.000Z");
  assert.equal(opened.cold.length, 1, "an unreadable index reaches every window, however late");
  assert.match(opened.cold[0]!.unreadable ?? "", /row 2 lacks archive or last_ts/);
  assert.match(resolveLedgerUnion(dir, /"step"/).coldExcluded?.unreadable ?? "", /row 2/);
  assert.equal((await audit(dir)).ok, false);
  writeFileSync(join(dir, "ledger-cold", "index.ndjson"), "{not json\n");
  assert.deepEqual(readLedgerColdIndex(dir), { state: "unreadable", reason: "index row 1 is not JSON" });
  rmSync(join(dir, "ledger-cold", "index.ndjson"));
  mkdirSync(join(dir, "ledger-cold", "index.ndjson"));
  assert.equal(readLedgerColdIndex(dir).state, "unreadable", "an index path that cannot be read is not absent");
});

test("W1-T15785 the shadow cutoff stops at the first archive that brings the corpus under its bound", (t) => {
  const r = (day: string, bytes: number) => ({ name: `ledger.2026-11-${day}T00-00-00-000Z.ndjson.gz`, bytes });
  const rotations = [r("03", 100), r("01", 100), r("02", 100), r("04", 100)];
  assert.equal(shadowColdCutoff(rotations, 250), "2026-11-02T00:00:00.000Z", "oldest first, by name, not input order");
  assert.equal(shadowColdCutoff(rotations, 200), "2026-11-02T00:00:00.000Z", "to OR under the bound");
  assert.equal(shadowColdCutoff(rotations, 199), "2026-11-03T00:00:00.000Z");
  assert.equal(shadowColdCutoff(rotations, 400), undefined, "already under: no cutoff");

  const dir = corpus(t);
  const sized: Array<{ name: string; bytes: number }> = [];
  const pressure = readLedgerCorpusPressure(dir, { readdir: () => [OLD, NEW, "ledger.ndjson"], sizeOf: () => 500,
    onRotation: (name, bytes) => sized.push({ name, bytes }) });
  assert.deepEqual(pressure, { archiveCount: 2, archiveBytes: 1000 }, "the pressure's own fields are unchanged");
  const writes: Array<[string, string]> = [];
  assert.equal(writeLedgerColdShadowCutoff(dir, sized, 600, fixedClock(Date.parse("2026-12-02T00:00:00.000Z")),
    (path, content) => void writes.push([path, content])), true);
  assert.deepEqual(writes, [[join(dir, "ledger-cold", "shadow-cutoff.json"),
    `${JSON.stringify({ cutoff_ts: "2026-11-01T00:00:00.000Z", computed_at: "2026-12-02T00:00:00.000Z" })}\n`]]);
  assert.equal(writeLedgerColdShadowCutoff(dir, sized, 2000, fixedClock(0), () => { throw new Error("disk full"); }), false,
    "a failed shadow write is reported to the caller, never thrown");
});

test("W1-T15785 a reaching read records its call site once per hour in the shadow file", async (t) => {
  resetLedgerColdShadowForTest();
  const dir = corpus(t);
  mkdirSync(join(dir, "ledger-cold"));
  writeFileSync(join(dir, "ledger-cold", "shadow-cutoff.json"),
    JSON.stringify({ cutoff_ts: "2026-11-01T00:00:00.000Z", computed_at: "2026-12-02T00:00:00.000Z" }));
  const shadow = join(dir, "ledger-cold", "would-exclude.ndjson");
  const lines = () => existsSync(shadow) ? readFileSync(shadow, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];

  const fullRead = () => openRead(dir);
  await fullRead();
  await fullRead();
  assert.equal(lines().length, 1, "one line per site per hour per process");
  const [row] = lines();
  assert.equal(row.cutoff_ts, "2026-11-01T00:00:00.000Z");
  assert.equal(row.since_ts, null);
  assert.equal(row.pid, process.pid);
  assert.match(row.hour, /^\d{4}-\d{2}-\d{2}T\d{2}$/);
  assert.match(row.site, /the-union-reader-names-the-cold-archives-it-did-not-read\.test\.ts:\d+/,
    "the site is the first frame outside the union reader");
  assert.deepEqual((await fullRead()).cold, [], "no archive is cold, so the reader itself is told nothing");

  resolveLedgerUnion(dir, /"step"/, undefined, { sinceTs: "2026-11-05T00:00:00.000Z" });
  assert.equal(lines().length, 1, "a window that starts after the cutoff records nothing");
  resolveLedgerUnion(dir, /"step"/, undefined, { sinceTs: "2026-10-15T00:00:00.000Z" });
  assert.equal(lines().length, 2, "another site whose window reaches the cutoff records its own line");
  assert.equal(lines()[1].since_ts, "2026-10-15T00:00:00.000Z");

  resetLedgerColdShadowForTest();
  rmSync(shadow);
  mkdirSync(shadow);
  const read = await fullRead();
  assert.equal(read.rows.length, 3, "a failed append never reaches the reader");
  assert.equal(ledgerColdShadowStats.appendFailures, 1);
  resetLedgerColdShadowForTest();
});

test("W1-T15785 with no cold directory every union reader returns what it returned before", async (t) => {
  const dir = corpus(t);
  const opened = await openRead(dir);
  assert.deepEqual(opened.cold, []);
  assert.deepEqual(opened.rows.map((r) => (r as { n: number }).n), [1, 2, 3]);
  const audited = await audit(dir);
  assert.deepEqual(Object.keys(audited).sort(),
    ["archiveCount", "archiveFiles", "auxiliary", "malformed", "ok", "records", "stateDir", "unclassified", "unread"]);
  assert.equal(audited.ok, true);
  assert.equal(audited.records, 2);
  const resolved = resolveLedgerUnion(dir, /"step"/);
  assert.deepEqual(Object.keys(resolved).sort(),
    ["archiveCount", "archiveFiles", "auxiliary", "liveFileRead", "matches", "ok", "stateDir", "unclassified", "unread"]);
  assert.equal(resolved.matches.length, 3);
  assert.deepEqual(await resolveLedgerUnionAsync(dir, /"step"/), resolved);
  const raw = readLedgerUnionRawLinesSync(dir);
  assert.ok(!("coldExcluded" in raw) && raw.ok && raw.rawLines.length === 3);
  const records = readLedgerUnionRecordsSync(dir);
  assert.ok(!("coldExcluded" in records) && records.ok && records.rows.length === 3);
  assert.equal(existsSync(join(dir, "ledger-cold")), false, "no reader creates the cold directory");
});

test("W1-T15785 the cold index module imports no process or network module", () => {
  const text = readFileSync(join(REPO_ROOT, "src/lib/ledger-cold-index.ts"), "utf8");
  const specifiers = [...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(specifiers.length >= 2, `positive control: the module's imports were read, saw ${specifiers.length}`);
  assert.deepEqual([...new Set(specifiers)].sort(), ["./clock.js", "node:fs", "node:path"]);
  const clockText = readFileSync(join(REPO_ROOT, "src/lib/clock.ts"), "utf8");
  assert.doesNotMatch(clockText, /^\s*import\b/m, "the Clock port it imports imports nothing itself");
  assert.doesNotMatch(text, /\brequire\(|\bimport\(/, "no dynamic import can reach a process or network module");
});
