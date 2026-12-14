// W1-T16870: on the fleet host (2026-12-13) the compaction rung fired every ~12 minutes over a corpus above its bound
// that no pass could relieve: 90 of 99 fires found nothing to compact, and 61 of those ran over a corpus no different
// from the one the pass before had judged. The rung now remembers a pass that compacted nothing, keyed by the
// rotations it judged, and waits for that corpus to change. Every input here is what production produces: fleet-named
// gzip and plain rotations on disk, sized by readLedgerCorpusPressure as the daemon's check sizes them, and the report
// `rmd ledger-compact` prints when run with the --older-than-hours the daemon computes.
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { compactedArchiveName, ledgerRotationLockPath, tryAcquireRotationLock } from "#src/lib/ledger.js";
import { ledgerCompactCommand } from "#src/lib/ledger-compact.js";
import {
  decideLedgerCompaction,
  DEFAULT_LEDGER_COMPACTION_TRIGGER,
  ledgerCompactionIntervalMs,
  ledgerCompactionNothingEligible,
  ledgerCompactionProtectedHours,
  ledgerCorpusKey,
  readLedgerCorpusPressure,
  type LedgerCompactionNothingEligible,
} from "#src/lib/ledger-compaction-rung.js";
import { ledgerLivePath } from "#src/lib/ledger-union.js";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function stateDir(t: TestContext): string {
  const dir = nodeFs.mkdtempSync(join(tmpdir(), "rmd-nothing-eligible-"));
  t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Rows as the daemon appends them; the run ids and steps vary so no two rotations hold the same bytes. */
function rows(ts: string, n: number, extra = 0): string {
  const at = Date.parse(ts);
  return Array.from({ length: n + extra }, (_, i) => JSON.stringify({
    ts: new Date(at - (n + extra - i) * 1_000).toISOString(),
    run_id: `run-W1-T${16000 + i}-${at - i}`,
    task: `W1-T${16000 + i}`,
    step: i % 2 === 0 ? "dispatch.claim" : "ledger_compaction.skipped",
    reason: "over bound (420 archive(s) > 400) but throttled — last compaction 64s ago, interval 1714s",
  })).join("\n") + "\n";
}

/** Writes one rotation named as rotateLedger names it: gzip, or plain when `plain` (a rotation whose gzip step failed). */
function rotation(dir: string, ts: string, { plain = false, extra = 0 } = {}): string {
  const gz = compactedArchiveName(ts);
  const name = plain ? gz.replace(/\.gz$/, "") : gz;
  const body = rows(ts, 3, extra);
  nodeFs.writeFileSync(join(dir, name), plain ? body : gzipSync(Buffer.from(body)));
  return name;
}

/** The fleet's shape: hundreds of rotations cut every few minutes, every tenth left plain, none old enough to compact. */
function fleetCorpus(dir: string, count = 420): string[] {
  return Array.from({ length: count }, (_, i) =>
    rotation(dir, new Date(NOW - 5 * MINUTE - i * 2.5 * MINUTE).toISOString(), { plain: i % 10 === 9 }));
}

/** What the daemon's check sees at `nowMs`: the pressure, each sized rotation, and the corpus key. */
function judge(dir: string, nowMs: number) {
  const sized: Array<{ name: string; bytes: number }> = [];
  const pressure = readLedgerCorpusPressure(dir, {
    readdir: nodeFs.readdirSync,
    sizeOf: (path) => nodeFs.statSync(path).size,
    onRotation: (name, bytes) => sized.push({ name, bytes }),
  });
  return { pressure, sized, key: ledgerCorpusKey(pressure, sized, nowMs) };
}

/** One daemon pass: the real command with the age the daemon computes from the same pressure. */
function pass(dir: string, nowMs: number): { code: number; report: string | undefined; errors: string[] } {
  const { pressure } = judge(dir, nowMs);
  const out: string[] = [], errors: string[] = [];
  const code = ledgerCompactCommand(["--older-than-hours", String(ledgerCompactionProtectedHours(pressure))], {
    stateDir: dir, clock: fixedClock(nowMs), out: (line) => out.push(line), error: (line) => errors.push(line),
  });
  return { code, report: out.at(-1), errors };
}

/** The rung's decision with the memory, and the decision origin/main makes over the same corpus (no memory). */
function decide(dir: string, lastFiredAtMs: number | undefined, nowMs: number, memory: LedgerCompactionNothingEligible | undefined) {
  const { pressure, key } = judge(dir, nowMs);
  return {
    withMemory: decideLedgerCompaction(pressure, lastFiredAtMs, nowMs, DEFAULT_LEDGER_COMPACTION_TRIGGER, { corpusKey: key, lastNothingEligible: memory }),
    asOnMain: decideLedgerCompaction(pressure, lastFiredAtMs, nowMs),
  };
}

/** Fires at NOW, runs the pass, and returns what the rung remembers plus the next decision time past the interval. */
function firePass(dir: string) {
  const judged = judge(dir, NOW);
  const first = decideLedgerCompaction(judged.pressure, undefined, NOW, DEFAULT_LEDGER_COMPACTION_TRIGGER, { corpusKey: judged.key, lastNothingEligible: undefined });
  assert.equal(first.fire, true, first.reason);
  const result = pass(dir, NOW);
  const memory = ledgerCompactionNothingEligible(judged.key, result.code, result.report);
  const next = NOW + ledgerCompactionIntervalMs(judged.pressure) + MINUTE;
  return { judged, result, memory, next };
}

const sizes = (sized: Array<{ name: string; bytes: number }>) => sized.map(({ name, bytes }) => `${name}:${bytes}`).sort();

test("W1-T16870 criterion 1: after a pass over fleet-named rotations found nothing eligible, the next decision past the interval over the same rotations does not fire and names why", (t) => {
  const dir = stateDir(t);
  fleetCorpus(dir);
  const { judged, result, memory, next } = firePass(dir);
  assert.equal(result.code, 0, result.errors.join("\n"));
  const report = JSON.parse(result.report!) as { sourceCount: number; eligibleCount: number; reason?: string };
  assert.equal(report.sourceCount, 0, result.report);
  assert.equal(report.eligibleCount, 0, result.report);
  assert.ok(memory, "a reported nothing is remembered");

  const later = judge(dir, next);
  assert.deepEqual(sizes(later.sized), sizes(judged.sized), "the same rotations, same names and sizes");
  const { withMemory, asOnMain } = decide(dir, NOW, next, memory);
  assert.equal(asOnMain.fire, true, `origin/main fires again: ${asOnMain.reason}`);
  assert.equal(withMemory.fire, false, withMemory.reason);
  assert.equal(withMemory.overBound, true);
  assert.match(withMemory.reason, /420 archive\(s\) > 400/);
  assert.match(withMemory.reason, /eligibleCount 0/);
  assert.match(withMemory.reason, /sizeSkippedCount 0/);
  assert.match(withMemory.reason, /unparseableAgeCount 0/);

  // It keeps waiting, interval after interval, while nothing changes.
  const later2 = next + ledgerCompactionIntervalMs(later.pressure) + MINUTE;
  assert.equal(decide(dir, NOW, later2, memory).withMemory.fire, false);
});

test("W1-T16870 criterion 1: a no-reduction pass's reason and an unparseable rotation's count reach the skip reason", (t) => {
  const dir = stateDir(t);
  fleetCorpus(dir);
  // One rotation old enough to select alone, which the pass declines as no-reduction, and a hand-named archive whose
  // date-only stamp the rotation-name parser cannot read.
  rotation(dir, new Date(NOW - 3 * 24 * HOUR).toISOString());
  nodeFs.writeFileSync(join(dir, "ledger.2026-12-01.ndjson.gz"), gzipSync(Buffer.from(rows("2026-12-01T00:00:00.000Z", 2))));
  const { result, memory, next } = firePass(dir);
  assert.equal(result.code, 0, result.errors.join("\n"));
  const report = JSON.parse(result.report!) as { sourceCount: number; eligibleCount: number; unparseableAgeCount: number; reason?: string };
  assert.equal(report.sourceCount, 0, result.report);
  assert.equal(report.eligibleCount, 1, result.report);
  assert.equal(report.unparseableAgeCount, 1, result.report);
  assert.match(report.reason ?? "", /^no-reduction — /, result.report);

  const { withMemory, asOnMain } = decide(dir, NOW, next, memory);
  assert.equal(asOnMain.fire, true, asOnMain.reason);
  assert.equal(withMemory.fire, false, withMemory.reason);
  assert.match(withMemory.reason, /422 archive\(s\) > 400/);
  assert.match(withMemory.reason, /eligibleCount 1/);
  assert.match(withMemory.reason, /unparseableAgeCount 1/);
  assert.ok(withMemory.reason.includes(report.reason!), withMemory.reason);
});

test("W1-T16870 criterion 2: a new, rewritten or removed rotation after a pass that found nothing fires the next decision exactly as on origin/main", (t) => {
  const changes: Array<[string, (dir: string, names: string[]) => void]> = [
    ["a new rotation", (dir) => { rotation(dir, new Date(NOW + 20 * MINUTE).toISOString()); }],
    ["a rewritten archive whose size changed", (dir, names) => {
      const name = names.find((n) => n.endsWith(".gz"))!;
      const ts = new Date(NOW - 5 * MINUTE).toISOString();
      nodeFs.writeFileSync(join(dir, name), gzipSync(Buffer.from(rows(ts, 3, 4))));
    }],
    ["a rotation removed", (dir, names) => { nodeFs.unlinkSync(join(dir, names[7]!)); }],
  ];
  for (const [label, change] of changes) {
    const dir = stateDir(t);
    const names = fleetCorpus(dir);
    const { judged, memory, next } = firePass(dir);
    assert.ok(memory, `${label}: the pass found nothing`);
    change(dir, names);
    const later = judge(dir, next);
    assert.notDeepEqual(sizes(later.sized), sizes(judged.sized), `${label}: the corpus changed`);
    assert.equal(later.pressure.archiveCount > DEFAULT_LEDGER_COMPACTION_TRIGGER.maxArchives, true, `${label}: still over bound`);
    const { withMemory, asOnMain } = decide(dir, NOW, next, memory);
    assert.equal(withMemory.fire, true, `${label}: ${withMemory.reason}`);
    assert.deepEqual(withMemory, asOnMain, label);
  }
});

test("W1-T16870 criterion 2: a rotation whose stamp crosses the pass's age cutoff, with no file changed, fires the next decision", (t) => {
  const dir = stateDir(t);
  fleetCorpus(dir);
  // 421 rotations protect 21 hours; this one sits ten minutes inside that window when the pass runs.
  const hours = ledgerCompactionProtectedHours({ archiveCount: 421, archiveBytes: 0 });
  rotation(dir, new Date(NOW - hours * HOUR + 10 * MINUTE).toISOString());
  const { judged, result, memory, next } = firePass(dir);
  assert.equal(JSON.parse(result.report!).eligibleCount, 0, result.report);
  assert.ok(memory);
  const later = judge(dir, next);
  assert.deepEqual(sizes(later.sized), sizes(judged.sized), "no file changed");
  assert.ok(next - NOW > 10 * MINUTE, "the next decision is past the moment the rotation ages");
  const { withMemory, asOnMain } = decide(dir, NOW, next, memory);
  assert.equal(withMemory.fire, true, withMemory.reason);
  assert.deepEqual(withMemory, asOnMain);
  // The pass that fires now finds the rotation that aged.
  assert.equal(JSON.parse(pass(dir, next).report!).eligibleCount, 1);
});

test("W1-T16870 criterion 3: a pass that compacted, one refused by the rotation lock, one that exited non-zero, and one with a missing or invalid report are not remembered", (t) => {
  // A pass that compacted: six rotations of one old day merge into one archive.
  const compacted = stateDir(t);
  fleetCorpus(compacted);
  for (let i = 0; i < 6; i++) rotation(compacted, new Date(NOW - 3 * 24 * HOUR + i * 5 * MINUTE).toISOString());
  const ran = firePass(compacted);
  assert.equal(ran.result.code, 0, ran.result.errors.join("\n"));
  assert.equal(JSON.parse(ran.result.report!).sourceCount, 6, ran.result.report);
  assert.equal(ran.memory, undefined, "a pass that compacted is not remembered");
  const afterRan = decide(compacted, NOW, ran.next, ran.memory);
  assert.deepEqual(afterRan.withMemory, afterRan.asOnMain);

  // A pass refused because a rotation holds the lock: exit 1, no report, the corpus untouched.
  const locked = stateDir(t);
  fleetCorpus(locked);
  const release = tryAcquireRotationLock(ledgerRotationLockPath(ledgerLivePath(locked)));
  assert.ok(release, "the test holds the rotation lock");
  const refused = firePass(locked);
  release();
  assert.equal(refused.result.code, 1);
  assert.match(refused.result.errors.join("\n"), /holds the rotation lock; nothing was compacted/);
  assert.equal(refused.memory, undefined, "a refused pass is not remembered");
  const afterRefused = decide(locked, NOW, refused.next, refused.memory);
  assert.equal(afterRefused.withMemory.fire, true);
  assert.deepEqual(afterRefused.withMemory, afterRefused.asOnMain);

  // A nothing-eligible report from a pass that then exited non-zero, and reports missing, unreadable or invalid.
  const nothing = stateDir(t);
  fleetCorpus(nothing);
  const judged = judge(nothing, NOW);
  const good = pass(nothing, NOW);
  assert.equal(good.code, 0);
  assert.ok(ledgerCompactionNothingEligible(judged.key, good.code, good.report), "control: the valid report is remembered");
  const parsed = JSON.parse(good.report!) as Record<string, unknown>;
  const without = (field: string) => JSON.stringify(Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== field)));
  const outcomes: Array<[string, number, string | undefined]> = [
    ["exited non-zero after reporting", 1, good.report],
    ["no report", 0, undefined],
    ["an unreadable report", 0, good.report!.slice(0, -1)],
    ["a report that is not an object", 0, "null"],
    ["a report with no sourceCount", 0, without("sourceCount")],
    ["a report with no eligibleCount", 0, without("eligibleCount")],
    ["a report with no unparseableAgeCount", 0, without("unparseableAgeCount")],
    ["a report with no archiveName", 0, without("archiveName")],
    ["a report with a negative rowsWritten", 0, JSON.stringify({ ...parsed, rowsWritten: -1 })],
    ["a report with a fractional duplicatesCollapsed", 0, JSON.stringify({ ...parsed, duplicatesCollapsed: 0.5 })],
    ["a report with a non-numeric sizeSkippedCount", 0, JSON.stringify({ ...parsed, sizeSkippedCount: "1" })],
    ["a report with a non-string reason", 0, JSON.stringify({ ...parsed, reason: 1 })],
  ];
  const next = NOW + ledgerCompactionIntervalMs(judged.pressure) + MINUTE;
  for (const [label, code, report] of outcomes) {
    const memory = ledgerCompactionNothingEligible(judged.key, code, report);
    assert.equal(memory, undefined, label);
    const { withMemory, asOnMain } = decide(nothing, NOW, next, memory);
    assert.deepEqual(withMemory, asOnMain, label);
  }
  // No key from the check (a check the daemon did not compute) remembers nothing either.
  assert.equal(ledgerCompactionNothingEligible(undefined, good.code, good.report), undefined);
});

test("W1-T16870 criterion 3: an under-bound or throttled corpus is decided exactly as on origin/main, whatever is remembered", (t) => {
  // Throttled: the remembered corpus is unchanged, but the interval has not passed.
  const over = stateDir(t);
  fleetCorpus(over);
  const { memory } = firePass(over);
  assert.ok(memory);
  const soon = decide(over, NOW, NOW + MINUTE, memory);
  assert.equal(soon.withMemory.fire, false);
  assert.match(soon.withMemory.reason, /throttled/);
  assert.deepEqual(soon.withMemory, soon.asOnMain);

  // Under bound: a pass found nothing, and the decision is still origin/main's.
  const under = stateDir(t);
  fleetCorpus(under, 50);
  const judged = judge(under, NOW);
  const result = pass(under, NOW);
  const underMemory = ledgerCompactionNothingEligible(judged.key, result.code, result.report);
  assert.ok(underMemory, "the pass over the small corpus found nothing");
  const later = decide(under, NOW, NOW + DEFAULT_LEDGER_COMPACTION_TRIGGER.minIntervalMs + MINUTE, underMemory);
  assert.equal(later.withMemory.fire, false);
  assert.match(later.withMemory.reason, /^corpus under bound/);
  assert.deepEqual(later.withMemory, later.asOnMain);
});
