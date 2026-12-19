// W1-T17059: W1-T16873 prices a compaction rewrite against the digests it voids and declines one that is unprofitable,
// reporting sourceCount 0. W1-T16870 remembers a pass that found nothing, but under a key of the WHOLE corpus, and the
// corpus gains a rotation every few minutes, so the key never held and the rung re-ran a pass whose answer could not
// change. The rung now also remembers a pricing decline under the key of the sources the pass selected (names and
// sizes), and waits for that selection to change. Every input is what production produces: fleet-named gzip and plain
// rotations on disk, the digest store the readers write, the report `rmd ledger-compact` prints, and the hooks the
// daemon builds.
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { buildLedgerCompactionDaemonHooks } from "#src/run-task.js";
import { fixedClock } from "#src/lib/clock.js";
import { loadConfig } from "#src/lib/config.js";
import { compactedArchiveName } from "#src/lib/ledger.js";
import { ledgerCompactCommand } from "#src/lib/ledger-compact.js";
import {
  decideLedgerCompaction,
  DEFAULT_LEDGER_COMPACTION_TRIGGER,
  ledgerCompactionDeclined,
  ledgerCompactionProtectedHours,
  ledgerCompactionSelectionKey,
  readLedgerCorpusPressure,
  type LedgerCompactionDeclined,
  type LedgerCompactionTrigger,
} from "#src/lib/ledger-compaction-rung.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ledgerRotationDigests, ledgerRotationEntries } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const MINUTE = 60_000;
const HOLDERS = ["sweep-pr-terminal", "knowledge-garden", "ci-friction-gardener"];

type Row = Record<string, unknown>;
const rows = (startIso: string, count: number, first: number): Row[] =>
  Array.from({ length: count }, (_, k) => ({
    ts: new Date(Date.parse(startIso) + k * 20_000).toISOString(), run_id: `run-${first + k}`, task_id: "W1-T1",
    step: k % 2 === 0 ? "run.start" : "pr.terminal", detail: `row ${first + k} ${"observed ".repeat(10)}`,
  }));

function tempDir(t: TestContext, prefix: string): string {
  const dir = nodeFs.mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${prefix}`));
  t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Three same-day rotations old enough to compact (2 carried duplicate rows each) beside `recent` rotations inside the
 *  age window, every one digested by three readers, so the pass prices the rewrite and declines it. */
function corpus(dir: string, recent: number): void {
  const a = rows("2026-12-03T20:00:00.000Z", 150, 0);
  const b = [...a.slice(-2), ...rows("2026-12-03T21:00:00.000Z", 60, 150)];
  const c = [...b.slice(-2), ...rows("2026-12-03T22:00:00.000Z", 150, 300)];
  const fill = Array.from({ length: recent }, (_, i) => ({
    at: new Date(Date.parse("2026-12-13T00:00:00.000Z") + i * MINUTE).toISOString(), rows: rows("2026-12-13T00:00:00.000Z", 1, 1_000 + i), gz: true,
  }));
  writeLedger(rows("2026-12-13T11:40:00.000Z", 3, 5_000), { dir, rotations: [
    { at: "2026-12-03T20:59:59.412Z", rows: a, gz: true },
    { at: "2026-12-03T21:59:58.901Z", rows: b, gz: false },
    { at: "2026-12-03T23:11:12.834Z", rows: c, gz: true },
    ...fill,
  ] });
  for (const holder of HOLDERS) {
    const { rotationRecords } = ledgerRotationDigests(dir, (r) => r, { holder, reducerVersion: "1" });
    for (const entry of ledgerRotationEntries(nodeFs.readdirSync(dir), dir)) rotationRecords(entry, () => undefined as never);
  }
}

const real = { readdir: nodeFs.readdirSync, sizeOf: (path: string) => nodeFs.statSync(path).size };

/** What the daemon's check sees, with the byte bound set just under the corpus so the rung reads it as over bound (the
 *  production way to be over bound with a declinable pass is the 700 MiB bytes axis, which a fixture cannot write). */
function judge(dir: string, nowMs: number) {
  const pressure = readLedgerCorpusPressure(dir, real);
  const trigger: LedgerCompactionTrigger = { ...DEFAULT_LEDGER_COMPACTION_TRIGGER, maxArchiveBytes: pressure.archiveBytes - 1 };
  return { pressure, trigger, key: ledgerCompactionSelectionKey(dir, pressure, nowMs, real, trigger) };
}

/** One daemon pass: the real command with the age the daemon computes from the same pressure. */
function pass(dir: string, nowMs: number): { code: number; report: string | undefined } {
  const { pressure, trigger } = judge(dir, nowMs);
  const out: string[] = [];
  const code = ledgerCompactCommand(["--older-than-hours", String(ledgerCompactionProtectedHours(pressure, trigger))], {
    stateDir: dir, clock: fixedClock(nowMs), out: (line) => out.push(line), error: (line) => assert.fail(line),
  });
  return { code, report: out.at(-1) };
}

/** The decision with the memory, and the decision origin/main makes over the same corpus (no memory). */
function decide(dir: string, nowMs: number, declined: LedgerCompactionDeclined | undefined) {
  const { pressure, trigger, key } = judge(dir, nowMs);
  return {
    key,
    withMemory: decideLedgerCompaction(pressure, undefined, nowMs, trigger,
      { corpusKey: "a corpus key that changed", lastNothingEligible: undefined, selectionKey: key, lastDeclined: declined }),
    asOnMain: decideLedgerCompaction(pressure, undefined, nowMs, trigger),
  };
}

function recentRotation(dir: string, nowMs: number): void {
  nodeFs.writeFileSync(join(dir, compactedArchiveName(new Date(nowMs - 5 * MINUTE).toISOString())),
    gzipSync(Buffer.from(rows("2026-12-13T11:00:00.000Z", 1, 9_000).map((r) => JSON.stringify(r)).join("\n") + "\n")));
}

function declinedPass(t: TestContext) {
  const dir = tempDir(t, "rmd-w1t17059-");
  corpus(dir, 10);
  const first = judge(dir, NOW);
  assert.ok(first.key, "the pass would select sources");
  assert.equal(first.pressure.archiveBytes > first.trigger.maxArchiveBytes, true, "the rung reads the corpus as over bound");
  const ran = pass(dir, NOW);
  assert.equal(ran.code, 0);
  const report = JSON.parse(ran.report!) as { sourceCount: number; reason?: string };
  assert.equal(report.sourceCount, 0, ran.report);
  assert.match(report.reason ?? "", /^unprofitable — /, ran.report);
  const declined = ledgerCompactionDeclined(first.key, ran.code, ran.report);
  assert.ok(declined, "a pricing decline is remembered");
  return { dir, first, declined, report };
}

test("W1-T17059 the rung does not refire a pass its pricing declined until the selection changes", (t) => {
  const { dir, first, declined, report } = declinedPass(t);

  // Rotations the pass does not select arrive, as they do every few minutes: the selection and its decision hold.
  const later = NOW + 40 * MINUTE;
  recentRotation(dir, later);
  const waiting = decide(dir, later, declined);
  assert.equal(waiting.key, first.key, "the same sources, though the corpus gained a rotation");
  assert.equal(waiting.asOnMain.fire, true, `origin/main fires again: ${waiting.asOnMain.reason}`);
  assert.equal(waiting.withMemory.fire, false, waiting.withMemory.reason);
  assert.equal(waiting.withMemory.overBound, true);
  assert.ok(waiting.withMemory.reason.includes(report.reason!), waiting.withMemory.reason);
  recentRotation(dir, later + 20 * MINUTE);
  assert.equal(decide(dir, later + 20 * MINUTE, declined).withMemory.fire, false, "it keeps waiting while the selection holds");

  // A selected source removed, or rewritten at another size, changes the selection, and the rung fires as before.
  const selected = (JSON.parse(first.key!) as string[]).map((entry) => entry.slice(0, entry.lastIndexOf(":")));
  assert.ok(selected.length >= 2);
  const changes: Array<[string, () => void]> = [
    ["a selected source removed", () => nodeFs.unlinkSync(join(dir, selected[0]!))],
    ["a selected source rewritten at another size", () => nodeFs.writeFileSync(join(dir, selected[1]!), gzipSync(Buffer.from("{}\n".repeat(900))))],
  ];
  for (const [label, change] of changes) {
    change();
    const after = decide(dir, later, declined);
    assert.notEqual(after.key, first.key, `${label}: the selection changed`);
    assert.equal(after.withMemory.fire, true, `${label}: ${after.withMemory.reason}`);
    assert.deepEqual(after.withMemory, after.asOnMain, label);
  }
});

test("W1-T17059 a pass that was not declined by its pricing is not remembered, and no selection names no key", (t) => {
  const { first, report } = declinedPass(t);
  const good = JSON.stringify(report);
  const outcomes: Array<[string, number, string | undefined]> = [
    ["exited non-zero", 1, good],
    ["no report", 0, undefined],
    ["an unreadable report", 0, good.slice(0, -1)],
    ["a report that is not an object", 0, "null"],
    ["a pass that compacted", 0, JSON.stringify({ ...report, sourceCount: 2, reason: undefined })],
    ["a no-reduction decline", 0, JSON.stringify({ ...report, reason: "no-reduction — 2 source archive(s) would produce 2 archive(s)" })],
    ["a decline with no reason", 0, JSON.stringify({ ...report, reason: undefined })],
  ];
  assert.ok(ledgerCompactionDeclined(first.key, 0, good), "control: the pricing decline is remembered");
  for (const [label, code, text] of outcomes) assert.equal(ledgerCompactionDeclined(first.key, code, text), undefined, label);
  assert.equal(ledgerCompactionDeclined(undefined, 0, good), undefined, "a check with no selection key remembers nothing");

  // A decline remembered for a different selection never holds the rung.
  const { pressure, trigger } = judge(tempDir(t, "rmd-w1t17059-empty-"), NOW);
  const mismatch = decideLedgerCompaction(pressure, undefined, NOW, trigger,
    { corpusKey: "k", lastNothingEligible: undefined, selectionKey: undefined, lastDeclined: { selectionKey: first.key!, reason: "unprofitable — x" } });
  assert.deepEqual(mismatch, decideLedgerCompaction(pressure, undefined, NOW, trigger));

  const missing = tempDir(t, "rmd-w1t17059-none-");
  const stats = { archiveCount: 0, archiveBytes: 0 };
  assert.equal(ledgerCompactionSelectionKey(missing, stats, NOW, real), undefined, "an empty corpus selects nothing");
  assert.equal(ledgerCompactionSelectionKey(join(missing, "gone"), stats, NOW, real), undefined, "an unreadable directory names no key");
  // A gzip rotation with no trailer: the pass would inflate it, the key declines to guess.
  nodeFs.writeFileSync(join(missing, "ledger.2026-12-01T00-00-00-000Z.ndjson.gz"), "x");
  nodeFs.writeFileSync(join(missing, "ledger.2026-12-01T01-00-00-000Z.ndjson.gz"), "y");
  assert.equal(ledgerCompactionSelectionKey(missing, stats, NOW, real), undefined, "a trailerless archive names no key");
  assert.equal(ledgerCompactionSelectionKey(missing, stats, NOW, { ...real, gzipTrailerSizeOf: () => undefined }), undefined);
  assert.ok(ledgerCompactionSelectionKey(missing, stats, NOW, { ...real, gzipTrailerSizeOf: () => 10 }), "an injected trailer reader selects");
});

test("W1-T17059 the daemon's compaction hooks remember a pricing decline under its selection and wait for it to change", async (t) => {
  const home = tempDir(t, "rmd-w1t17059-home-");
  const root = join(home, "Remudero");
  const stateDir = join(root, "state");
  nodeFs.mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  nodeFs.mkdirSync(stateDir, { recursive: true });
  nodeFs.writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; });

  // 401 rotations four days old: one over the archive bound, all eligible, the pass selects among them.
  const row = `${JSON.stringify({ ts: "2026-12-09T00:00:00.000Z", step: "fixture" })}\n`;
  const rotationAt = (ms: number, extra = "") =>
    nodeFs.writeFileSync(join(stateDir, compactedArchiveName(new Date(ms).toISOString()).replace(/\.gz$/, "")), row + extra);
  for (let i = 0; i < 401; i += 1) rotationAt(NOW - 4 * 24 * 60 * MINUTE - i * 1_000);
  nodeFs.writeFileSync(join(stateDir, "ledger.ndjson"), "");

  const reports: string[] = [];
  const hooks = buildLedgerCompactionDaemonHooks({
    config: loadConfig(),
    clock: fixedClock(NOW),
    compact: (_rest, deps) => {
      deps.out?.(reports.at(-1)!);
      return 0;
    },
  });
  assert.equal(hooks.checkLedgerCompaction().fire, true, "over the archive bound, no memory");
  reports.push(JSON.stringify({
    mode: "apply", olderThanDays: 1, maxSources: null, eligibleCount: 401, unparseableAgeCount: 0, sourceCount: 0, rowsWritten: 0,
    duplicatesCollapsed: 0, archiveName: "", archiveNames: [], reason: "unprofitable — retiring 10 byte(s) would make 3 digest holder(s) re-read 90 byte(s)",
  }));
  assert.equal(await hooks.runLedgerCompaction(), undefined, "the declined pass compacted nothing");

  // A rotation the pass would not select arrives: the corpus differs, the selection does not.
  rotationAt(NOW - 5 * MINUTE);
  const waiting = hooks.checkLedgerCompaction();
  assert.equal(waiting.fire, false, waiting.reason);
  assert.match(waiting.reason, /402 archive\(s\) > 400/);
  assert.match(waiting.reason, /unchanged since its pricing declined them — unprofitable — retiring 10 byte\(s\)/);

  // A rotation old enough to be selected changes the selection, and the rung fires as before.
  rotationAt(NOW - 5 * 24 * 60 * MINUTE, "\n".repeat(3));
  const changed = hooks.checkLedgerCompaction();
  assert.equal(changed.fire, true, changed.reason);
});
