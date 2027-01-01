import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { createLedgerProjector, openProjectorReadModel, readModelDigest } from "#src/lib/ledger-projector.js";
import { runConsistencyCheck } from "#src/lib/read-model-consistency.js";
import { acquireLease, flushReadModelTransactions } from "#src/lib/read-model-db.js";
import { makeTempDir } from "#src/lib/tmp.js";

const T0 = Date.parse("2026-09-30T12:00:00.000Z");
const LIVE = "ledger.ndjson";
const CHECK_AT = T0 + 3_600_000;
const DAY = 86_400_000;

const rows = Array.from({ length: 12 }, (_, i) =>
  JSON.stringify({ ts: fixedClock(T0 + i * 1_000).iso(), host: "h1", step: "run.start", task_id: `W1-T${i}`, run_id: `r${i}` }));
const text = (lines: string[]): string => `${lines.join("\n")}\n`;
const archive = (ms: number): string => `ledger.${fixedClock(ms).iso().replace(/[:.]/g, "-")}.ndjson.gz`;

/** A gzip rotation (rows 0-5) and a live file (rows 6-11), projected once into a fresh read model. */
function projected(t: TestContext) {
  const dir = makeTempDir("coverage-rows");
  const stateDir = makeTempDir("coverage-state");
  const metricDir = makeTempDir("coverage-metric");
  const clock = fixedClock(T0 + 60_000);
  const old = join(dir, archive(T0 + 5_500));
  writeFileSync(old, gzipSync(text(rows.slice(0, 6))));
  writeFileSync(join(dir, LIVE), text(rows.slice(6)));
  const db = openProjectorReadModel(stateDir, "core", clock);
  t.after(async () => {
    db.close();
    await flushReadModelTransactions();
    for (const path of [dir, stateDir, metricDir]) rmSync(path, { recursive: true, force: true });
  });
  const got = acquireLease(db, { clock });
  if (!got.ok) throw new Error("lease");
  createLedgerProjector({ ledgerDir: dir, db, lease: got.lease, clock }).tick();
  const titles: string[] = [];
  const issues: IssueGateway = { create: (title) => `https://github.com/craigoley/remudero/issues/${titles.push(title)}` };
  const metricLedgerPath = join(metricDir, LIVE);
  const check = (at = CHECK_AT) => runConsistencyCheck({
    db, ledgerDir: dir, instance: "core", metricLedgerPath, lease: got.lease, clock: fixedClock(at),
    escalation: { issues, ledgerPath: metricLedgerPath, runId: "oracle" },
  });
  const metric = () => readFileSync(metricLedgerPath, "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "read_model.consistency").at(-1)!;
  return { dir, old, db, check, metric, titles };
}

test("W1-T14010 criterion 1: a stored row older than the ledger's coverage is not ledger-lost, escalated or healed away", (t) => {
  const f = projected(t);
  rmSync(f.old);
  const before = readModelDigest(f.db);
  const run = f.check();
  assert.equal(run.outcome, "agree");
  assert.equal(run.mismatches.ledgerLost, 0);
  assert.equal(run.mismatches.factCorrupt, 0);
  assert.equal(run.mismatches.projectionExtra, 0);
  assert.equal(f.titles.length, 0);
  assert.equal(readModelDigest(f.db), before, "nothing older than the coverage is deleted");
});

test("W1-T14010 criterion 2: the run row records the rows outside the coverage and where it starts", (t) => {
  const f = projected(t);
  rmSync(f.old);
  const run = f.check();
  assert.equal(f.metric().out_of_coverage_rows, 6);
  assert.equal(f.metric().coverage_start, fixedClock(T0 + 6_000).iso());
  assert.deepEqual(run.escalationReasons, []);
  assert.equal(f.titles.length, 0, "no MANUAL escalation for them");
});

test("W1-T14010 criterion 3: a lost row inside the coverage still counts and escalates investigate the ledger", (t) => {
  const f = projected(t);
  writeFileSync(join(f.dir, LIVE), text(rows.slice(6, 11)));
  const run = f.check();
  assert.equal(run.outcome, "escalated");
  assert.equal(run.mismatches.ledgerLost, 1);
  assert.equal(run.mismatches.missing + run.mismatches.factMissing + run.mismatches.factCorrupt, 0);
  assert.equal(f.titles.length, 1);
  assert.equal(f.metric().out_of_coverage_rows, 0, "every stored row was inside the coverage");
});

test("an archive left unread because it predates the window keeps the window's start compared", (t) => {
  const f = projected(t);
  // Rotated before the window opens, so the ledger reaches back past it: a lost first row is a real loss.
  writeFileSync(join(f.dir, archive(T0 - 30 * DAY)), gzipSync(text([])));
  rmSync(f.old);
  const run = f.check();
  assert.equal(run.mismatches.ledgerLost, 6);
  assert.equal(f.metric().out_of_coverage_rows, 0);
  assert.equal("coverage_start" in f.metric(), false);
});

test("an archive skipped by a recorded span that ends before the window keeps the window's start compared", (t) => {
  const f = projected(t);
  // Stamped inside the window but holding only rows older than it: the first check records its span.
  writeFileSync(join(f.dir, archive(T0)), gzipSync(text([JSON.stringify({ ts: fixedClock(T0 - 30 * DAY).iso(), step: "run.start" })])));
  assert.equal(f.check().outcome, "agree");
  rmSync(f.old);
  const run = f.check(CHECK_AT + 60_000);
  assert.equal(run.files.skipped, 1);
  assert.equal(run.mismatches.ledgerLost, 6);
});
