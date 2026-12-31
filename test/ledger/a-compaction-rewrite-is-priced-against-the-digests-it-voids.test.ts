// W1-T16873: a compaction pass rewrote its sources whenever the merge produced fewer archives than it read, whatever
// the rewrite cost. Every per-rotation digest holder (cache/rotation-digests/<holder>/<archive>.json) that had
// digested a source must parse the whole output again, so a merge collapsing under 1% of its rows made dozens of
// holders re-read the archive. A pass now rewrites only when the decompressed bytes it retires exceed the bytes its
// outputs make those holders re-read, and reports both numbers.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { LEDGER_COLD_STORE_DIRNAME, ledgerCompactCommand } from "#src/lib/ledger-compact.js";
import { compactedArchiveName } from "#src/lib/ledger.js";
import { ledgerRotationDigests, ledgerRotationEntries } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const STEPS = ["run.start", "pr.terminal", "dispatch.claim", "sweep.full_prelude"];
// Readers that keep a durable digest of every archive, each reducing to the steps it reads, as the gardeners do.
const HOLDERS: Array<[string, string[]]> = [
  ["sweep-pr-terminal", ["pr.terminal"]],
  ["knowledge-garden", ["run.start", "dispatch.claim"]],
  ["ci-friction-gardener", ["sweep.full_prelude", "pr.terminal"]],
];

interface Report {
  mode: string; sourceCount: number; rowsWritten: number; duplicatesCollapsed: number; archiveName: string;
  archiveNames: string[]; eligibleCount: number; sizeSkippedCount?: number; reason?: string;
  retiredBytes?: number; rereadBytes?: number; digestHolders?: number; digestCache?: string;
}

function stateDir(t: TestContext): string {
  const dir = nodeFs.mkdtempSync(join(tmpdir(), "rmd-priced-compaction-"));
  t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");

type Row = Record<string, unknown>;
const lineBytes = (rows: readonly Row[]) => rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)) + 1, 0);

/** A row as the fleet writes one: stamped, attributed to a run and a task, with the shas and detail rows carry. */
function fleetRow(ts: string, i: number): Row {
  const task = `W1-T${16_000 + (i % 97)}`;
  const step = STEPS[i % STEPS.length]!;
  return {
    ts, run_id: `run-${task}-${Date.parse(ts)}`, task_id: task, step,
    ...(step === "pr.terminal" ? { pr_url: `https://github.com/o/r/pull/${22_000 + i}`, state: "merged" } : {}),
    ...(step === "sweep.full_prelude" ? { fleet_state_parts: { union_ms: (i * 37) % 4_000, archives: 400 + (i % 23) } } : {}),
    head_sha: sha(`head-${i}`), base_sha: sha(`base-${i}`), tree_sha: sha(`tree-${i}`),
    detail: `pass ${i} of ${task}: ${"observed ".repeat(8 + (i % 13))}`,
  };
}

/** Rows stamped every 20 s from `startIso`. */
function rowsFrom(startIso: string, count: number, first = 0): Row[] {
  return Array.from({ length: count }, (_, k) => fleetRow(new Date(Date.parse(startIso) + k * 20_000).toISOString(), first + k));
}

/** Seeds the live ledger and rotations through the shared fixture, which names each rotation as rotateLedger does (its
 *  cut time with `:` and `.` as `-`, gzip or plain); returns the rotations' names in the order given. */
function seed(dir: string, rotations: Array<{ at: string; rows: Row[]; gz: boolean }>, live: Row[] = []): string[] {
  writeLedger(live, { dir, rotations });
  return rotations.map(({ at, gz }) => `ledger.${at.replace(/[:.]/g, "-")}.ndjson${gz ? ".gz" : ""}`);
}

/** Three same-day rotations, the middle one cut short by a restart; each repeats the previous rotation's last two
 *  rows, as a carried prefix does (4 duplicates of 362 rows). */
function productionDay(dir: string): { sources: string[]; duplicateBytes: number; recent: string } {
  const a = rowsFrom("2026-12-03T20:00:00.000Z", 150, 0);
  const b = [...a.slice(-2), ...rowsFrom("2026-12-03T21:00:00.000Z", 58, 150)];
  const c = [...b.slice(-2), ...rowsFrom("2026-12-03T22:00:00.000Z", 148, 300)];
  // The last is a rotation inside the age window: never selected, still digested by every reader.
  const names = seed(dir, [
    { at: "2026-12-03T20:59:59.412Z", rows: a, gz: true },
    { at: "2026-12-03T21:59:58.901Z", rows: b, gz: false },
    { at: "2026-12-03T23:11:12.834Z", rows: c, gz: true },
    { at: "2026-12-13T11:30:00.000Z", rows: rowsFrom("2026-12-13T11:00:00.000Z", 40, 900), gz: true },
  ], rowsFrom("2026-12-13T11:40:00.000Z", 5, 950));
  return { sources: names.slice(0, 3), duplicateBytes: lineBytes([...a.slice(-2), ...b.slice(-2)]), recent: names[3]! };
}

/** Each holder digests the named archives through the real reader hook, which writes its durable digest. */
function digest(dir: string, names: readonly string[], holders = HOLDERS): void {
  const entries = ledgerRotationEntries(nodeFs.readdirSync(dir), dir).filter((entry) => names.some((name) => entry.path.endsWith(`/${name}`)));
  assert.equal(entries.length, names.length, "every named archive is a rotation entry");
  for (const [holder, steps] of holders) {
    const wanted = new Set(steps);
    const { rotationRecords, counts } = ledgerRotationDigests(dir, (rows) => rows.filter((row) => wanted.has(row.step as string)),
      { holder, reducerVersion: "1" });
    for (const entry of entries) rotationRecords(entry, () => undefined as never);
    assert.equal(counts().parsed, entries.length, `${holder} digested every named archive`);
    for (const name of names) assert.ok(nodeFs.existsSync(join(dir, "cache", "rotation-digests", holder, `${name}.json`)));
  }
}

function pass(dir: string, opts: { dryRun?: boolean; maxArchiveBytes?: number } = {}): Report {
  const out: string[] = [], errors: string[] = [];
  const code = ledgerCompactCommand([...(opts.dryRun ? ["--dry-run"] : []), "--older-than", "1"], {
    stateDir: dir, clock: fixedClock(NOW), out: (line) => out.push(line), error: (line) => errors.push(line),
    ...(opts.maxArchiveBytes === undefined ? {} : { maxArchiveBytes: opts.maxArchiveBytes }),
  });
  assert.equal(code, 0, errors.join("\n"));
  assert.equal(out.length, 1, "one report line");
  return JSON.parse(out[0]!) as Report;
}

const onDisk = (dir: string) => nodeFs.readdirSync(dir).filter((n) => n.startsWith("ledger.")).sort();
const rotationsIn = (dir: string) => onDisk(dir).filter((n) => n !== "ledger.ndjson");
/** Name, bytes and (for a before/after look at one directory) mtime of every ledger and cold-stored file. */
function corpus(dir: string, mtimes = true): Array<[string, string, number]> {
  const cold = join(dir, LEDGER_COLD_STORE_DIRNAME);
  const coldNames = nodeFs.existsSync(cold) ? nodeFs.readdirSync(cold).sort().map((n) => join(LEDGER_COLD_STORE_DIRNAME, n)) : [];
  return [...onDisk(dir), ...coldNames].map((n) => {
    const path = join(dir, n);
    return [n, nodeFs.readFileSync(path).toString("base64"), mtimes ? nodeFs.statSync(path).mtimeMs : 0];
  });
}
const body = (dir: string, name: string) => {
  const raw = nodeFs.readFileSync(join(dir, name));
  return (name.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
};
/** The report as origin/main printed it: the pricing fields removed. */
function mainShape(report: Report): Omit<Report, "retiredBytes" | "rereadBytes" | "digestHolders" | "digestCache"> {
  const { retiredBytes: _r, rereadBytes: _p, digestHolders: _h, digestCache: _c, ...rest } = report;
  return rest;
}

/** What compactRotations writes for one day: first occurrences in source order, sorted by each row's ts. */
function expectedDay(dir: string, sources: readonly string[]): { body: string; rows: number; duplicates: number; name: string } {
  const seen = new Set<string>();
  let read = 0;
  for (const name of sources) {
    for (const line of body(dir, name).split("\n")) {
      if (!line.trim()) continue;
      read += 1;
      seen.add(line.trim());
    }
  }
  const tsOf = (line: string) => Date.parse(JSON.parse(line).ts as string);
  const rows = [...seen].sort((a, b) => tsOf(a) - tsOf(b));
  return { body: `${rows.join("\n")}\n`, rows: rows.length, duplicates: read - rows.length,
    name: compactedArchiveName(new Date(Math.max(...rows.map(tsOf))).toISOString()) };
}

test("W1-T16873 criterion 1: a merge retiring fewer bytes than its digest holders must re-read writes nothing and reports the decline", (t) => {
  const dir = stateDir(t);
  const { sources, duplicateBytes, recent } = productionDay(dir);
  digest(dir, [...sources, recent]);
  const before = corpus(dir);
  const sourceBytes = sources.reduce((sum, name) => sum + Buffer.byteLength(body(dir, name)), 0);
  const outputBytes = sourceBytes - duplicateBytes;

  const preview = pass(dir, { dryRun: true });
  const applied = pass(dir);

  for (const report of [preview, applied]) {
    assert.equal(report.eligibleCount, 3, JSON.stringify(report));
    assert.equal(report.sourceCount, 0, JSON.stringify(report));
    assert.equal(report.rowsWritten, 0);
    assert.deepEqual(report.archiveNames, []);
    assert.match(report.reason ?? "", /^unprofitable — /, JSON.stringify(report));
    assert.equal(report.retiredBytes, duplicateBytes, "the bytes retired are the collapsed duplicates");
    assert.equal(report.digestHolders, HOLDERS.length);
    assert.equal(report.rereadBytes, HOLDERS.length * outputBytes);
    for (const figure of [report.retiredBytes, report.digestHolders, report.rereadBytes]) {
      assert.ok(report.reason!.includes(String(figure)), `the reason names ${figure}`);
    }
  }
  assert.deepEqual(corpus(dir), before, "every source keeps its bytes and mtime");
  assert.equal(nodeFs.existsSync(join(dir, LEDGER_COLD_STORE_DIRNAME)), false, "nothing moved to the cold store");
});

test("W1-T16873 criterion 2: a pass retiring more than it voids, or whose sources no holder digested, rewrites exactly as before", (t) => {
  // A carried prefix that spans whole rotations: each repeats every row of the one before it.
  const heavy = (dir: string) => {
    const a = rowsFrom("2026-12-05T01:00:00.000Z", 100, 0);
    const b = [...a, ...rowsFrom("2026-12-05T02:00:00.000Z", 50, 100)];
    const c = [...b, ...rowsFrom("2026-12-05T03:00:00.000Z", 50, 150)];
    return seed(dir, [{ at: "2026-12-05T01:59:59.000Z", rows: a, gz: true }, { at: "2026-12-05T02:59:59.000Z", rows: b, gz: false },
      { at: "2026-12-05T03:59:59.000Z", rows: c, gz: true }]);
  };
  const profitable = stateDir(t), twin = stateDir(t);
  const sources = heavy(profitable);
  heavy(twin);
  digest(profitable, [sources[0]!], HOLDERS.slice(0, 1));
  const expected = expectedDay(profitable, sources);
  const sourceBytes = sources.reduce((sum, name) => sum + Buffer.byteLength(body(profitable, name)), 0);

  const priced = pass(profitable);
  const unpriced = pass(twin);
  assert.equal(priced.sourceCount, 3, JSON.stringify(priced));
  assert.equal(priced.reason, undefined);
  assert.equal(priced.rowsWritten, expected.rows);
  assert.equal(priced.duplicatesCollapsed, expected.duplicates);
  assert.deepEqual(priced.archiveNames, [expected.name]);
  assert.equal(priced.digestHolders, 1);
  assert.equal(priced.retiredBytes, sourceBytes - Buffer.byteLength(expected.body));
  assert.equal(priced.rereadBytes, Buffer.byteLength(expected.body));
  assert.ok(priced.retiredBytes! > priced.rereadBytes!);
  assert.deepEqual(mainShape(priced), mainShape(unpriced), "the same counts and names as a pass with no digests");
  assert.deepEqual(corpus(profitable, false), corpus(twin, false), "the same outputs and cold-store moves");
  assert.equal(nodeFs.readdirSync(join(profitable, LEDGER_COLD_STORE_DIRNAME)).length, 3, "every source went cold");

  // The production day, digested by every holder, but only for the rotation the pass does not select.
  const unheld = stateDir(t), bare = stateDir(t), broken = stateDir(t);
  const day = productionDay(unheld);
  productionDay(bare);
  productionDay(broken);
  digest(unheld, [day.recent]);
  nodeFs.mkdirSync(join(broken, "cache"));
  nodeFs.writeFileSync(join(broken, "cache", "rotation-digests"), "not a directory\n");
  const reports = [pass(unheld), pass(bare), pass(broken)];
  for (const report of reports) {
    assert.equal(report.sourceCount, 3, JSON.stringify(report));
    assert.equal(report.reason, undefined);
    assert.equal(report.duplicatesCollapsed, 4);
    assert.equal(report.digestHolders, 0);
    assert.equal(report.rereadBytes, 0);
    assert.equal(report.retiredBytes, day.duplicateBytes);
    assert.deepEqual(mainShape(report), mainShape(reports[1]!));
  }
  assert.equal(reports[0]!.digestCache, undefined, "a readable cache needs no note");
  assert.equal(reports[1]!.digestCache, "absent", "an absent cache counts no holder and says so");
  assert.match(reports[2]!.digestCache ?? "", /^unreadable — /, "an unreadable cache counts no holder and says so");
  assert.deepEqual(corpus(unheld, false), corpus(bare, false));
  assert.deepEqual(corpus(broken, false), corpus(bare, false));

  // Rotations with no row in common retire nothing; with no holder of them there is nothing to void either, so the
  // pass merges them as it always did.
  const disjoint = stateDir(t);
  const [first, second, recent] = seed(disjoint, [
    { at: "2026-12-07T01:59:59.000Z", rows: rowsFrom("2026-12-07T01:00:00.000Z", 60, 0), gz: true },
    { at: "2026-12-07T02:59:59.000Z", rows: rowsFrom("2026-12-07T02:00:00.000Z", 60, 60), gz: true },
    { at: "2026-12-13T11:30:00.000Z", rows: rowsFrom("2026-12-13T11:00:00.000Z", 40, 900), gz: true },
  ]) as [string, string, string];
  digest(disjoint, [recent]);
  const merged = pass(disjoint);
  assert.equal(merged.sourceCount, 2, JSON.stringify(merged));
  assert.ok(![first, second].some((name) => rotationsIn(disjoint).includes(name) && !merged.archiveNames.includes(name)));
  assert.equal(merged.reason, undefined);
  assert.equal(merged.duplicatesCollapsed, 0);
  assert.equal(merged.retiredBytes, 0);
  assert.equal(merged.rereadBytes, 0);
  assert.deepEqual(rotationsIn(disjoint), [...merged.archiveNames, recent].sort());
});

test("W1-T16873 criterion 3: invariant rewrite-semantics-unchanged, outputs are byte-identical and the oversized repair is never priced", (t) => {
  // A profitable rewrite under digest holders: its output is exactly what compactRotations writes.
  const dir = stateDir(t);
  const a = rowsFrom("2026-12-06T01:00:00.000Z", 80, 0);
  const b = [...a, ...rowsFrom("2026-12-06T02:00:00.000Z", 20, 80)];
  const c = [...b.slice(10), ...rowsFrom("2026-12-06T00:10:00.000Z", 20, 100)];
  const sources = seed(dir, [{ at: "2026-12-06T01:59:59.000Z", rows: a, gz: false }, { at: "2026-12-06T02:59:59.000Z", rows: b, gz: true },
    { at: "2026-12-06T03:59:59.000Z", rows: c, gz: true }]);
  digest(dir, [sources[2]!], HOLDERS.slice(1, 2));
  const expected = expectedDay(dir, sources);
  const report = pass(dir);
  assert.equal(report.sourceCount, 3, JSON.stringify(report));
  assert.equal(report.rowsWritten, expected.rows);
  assert.equal(report.duplicatesCollapsed, expected.duplicates);
  assert.deepEqual(report.archiveNames, [expected.name]);
  assert.equal(body(dir, expected.name), expected.body, "rows and their order are exactly compactRotations' output");
  assert.equal(report.digestHolders, 1);

  // A legacy merged archive over the ceiling, digested by every holder, is deferred (W1-T13385). With one small archive
  // beside it nothing pairs, so the pass is declined as no-reduction, as with no digests; this pricing never decides it.
  const repairCase = (target: string) => {
    const legacy = Array.from({ length: 3 }, (_, i) =>
      ({ ts: `2026-11-30T0${i}:00:00.000Z`, step: "run.start", run_id: `legacy-${i}`, pad: randomBytes(800).toString("hex") }));
    const small = ["01"].map((hour) =>
      ({ at: `2026-12-09T${hour}:00:00.000Z`, rows: rowsFrom(`2026-12-09T${hour}:00:00.000Z`, 1, Number(hour)), gz: true }));
    return seed(target, [{ at: "2026-11-30T23:59:59.000Z", rows: legacy, gz: true }, ...small])[0]!;
  };
  const repair = stateDir(t), plainRepair = stateDir(t);
  const oversized = repairCase(repair);
  repairCase(plainRepair);
  digest(repair, rotationsIn(repair));
  const before = corpus(repair);
  const repaired = pass(repair, { maxArchiveBytes: 4096 });
  const reference = pass(plainRepair, { maxArchiveBytes: 4096 });
  assert.ok(Buffer.byteLength(body(repair, oversized)) > 4096);
  assert.equal(repaired.sizeSkippedCount, rotationsIn(repair).length - 1, JSON.stringify(repaired));
  assert.match(repaired.reason ?? "", /^no-reduction/, JSON.stringify(repaired));
  assert.deepEqual(mainShape(repaired), mainShape(reference));
  assert.deepEqual(corpus(repair), before, "the repair pass writes nothing, as before");
});
