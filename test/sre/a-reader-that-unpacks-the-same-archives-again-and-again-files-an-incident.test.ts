/**
 * W1-T19706: on 2026-12-28 one reader without a kept copy unpacked every log archive for each review, 706 GiB in six hours, and
 * nobody saw it for half a day although each process writes down what it unpacks. This rule turns those rows into an incident.
 */
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  evaluateIncidentInvariants, invariantFindingLedgerLine, LEDGER_REREAD_BYTES_PER_HOUR, type IncidentInvariantRow,
} from "#src/lib/incident-invariants.js";
import { installLedgerRotationReadSink, LEDGER_ROTATION_READS_STEP, readLedgerUnionRecordsSync, type LedgerRotationReads } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const MINUTE = 60_000;
const RULE = "ledger-archives-reread";
const LINE = LEDGER_REREAD_BYTES_PER_HOUR;
const found = (rows: IncidentInvariantRow[], now = NOW) => evaluateIncidentInvariants(rows, now).filter((finding) => finding.ruleId === RULE);

/** One row every ten minutes from `fromMin` to `toMin` minutes ago; `perHour` is what each reader unpacks in an hour. */
const rows = (fromMin: number, toMin: number, perHour: Record<string, number>): IncidentInvariantRow[] => {
  const out: IncidentInvariantRow[] = [];
  for (let ago = fromMin; ago >= toMin; ago -= 10) {
    out.push({ ts: new Date(NOW - ago * MINUTE).toISOString(), step: LEDGER_ROTATION_READS_STEP,
      sites: Object.entries(perHour).map(([site, bytes]) => ({ site, inflates: 1, gzBytes: bytes / 6, bytes: bytes })) });
  }
  return out;
};

test("W1-T19706: a reader that keeps unpacking the archives for three hours files an incident that names it", () => {
  const findings = found(rows(174, 4, { "run-task.mjs#readGolden": 7 * LINE, "run-task.mjs#report": 1.2 * LINE, "digest:kept": 0.5 * LINE }));
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.message,
    "log archives are unpacked again and again; packed GiB an hour by reader: run-task.mjs#readGolden=21.0, run-task.mjs#report=3.6; line: 3");
  const row = invariantFindingLedgerLine(findings[0]!, NOW) as unknown as Record<string, unknown>;
  assert.equal(row.template_id, "invariant.ledger-archives-reread");
  assert.equal(typeof row.fingerprint, "string");
});

test("W1-T19706: the rows of several processes count as one reader", () => {
  const each = rows(174, 4, { "run-task.mjs#readGolden": 0.4 * LINE });
  assert.deepEqual(found([...each, ...each]), []);
  assert.equal(found([...each, ...each, ...each]).length, 1);
});

test("W1-T19706: a first read after a start and a reader that has stopped file nothing", () => {
  assert.deepEqual(found(rows(14, 4, { "daemon.ts#boot": 5 * LINE })), [], "a full read that is over in minutes");
  assert.deepEqual(found(rows(174, 24, { "run-task.mjs#readGolden": 7 * LINE })), [], "nothing in the last 15 minutes");
  assert.deepEqual(found(rows(174, 4, { "digest:kept": 0.9 * LINE, "digest:other": 0.9 * LINE })), [], "two readers are not added up");
  // The one that was busy has stopped and the one that is busy has just started: neither held the line for three hours.
  const stopped = rows(174, 24, { "run-task.mjs#readGolden": 7 * LINE });
  assert.deepEqual(found([...stopped, ...rows(14, 4, { "daemon.ts#boot": 2 * LINE })]), [], "a stopped reader beside a first read");
  const holding = found([...stopped, ...rows(174, 4, { "run-task.mjs#report": 1.2 * LINE })]);
  assert.match(holding[0]!.message, /by reader: run-task\.mjs#report=3\.6; line/, "only the reader that still reads is named");
  assert.deepEqual(found([{ ts: new Date(NOW - MINUTE).toISOString(), step: LEDGER_ROTATION_READS_STEP, sites: [null, { site: 1 }] }]), []);
});

test("W1-T19706: the row a real read writes is one the rule counts", (t: TestContext) => {
  const { dir } = writeLedger([], { scope: t, rotations: [{ at: "2026-12-28T10:00:00.000Z", gz: true,
    rows: [{ ts: "2026-12-28T09:00:00.000Z", run_id: "r", task_id: "T", step: "a.b" }] }] });
  const archive = readdirSync(dir).find((name) => name.endsWith(".gz"))!;
  let clock = NOW - 5 * MINUTE;
  let written: LedgerRotationReads | undefined;
  t.after(installLedgerRotationReadSink((reads) => { written = reads; }, () => clock));
  clock += 11 * MINUTE;
  assert.equal(readLedgerUnionRecordsSync(dir).rows.length, 1);
  const read = written!.sites[0]!;
  assert.equal(read.gzBytes, statSync(join(dir, archive)).size);
  const times = Math.ceil(3 * LINE / read.gzBytes) + 1;
  const row = { ts: new Date(NOW - MINUTE).toISOString(), step: LEDGER_ROTATION_READS_STEP, sites: [{ ...read, gzBytes: read.gzBytes * times }] };
  assert.match(found([row])[0]!.message, new RegExp(`by reader: ${read.site.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=3\\.0; line: 3$`));
});
