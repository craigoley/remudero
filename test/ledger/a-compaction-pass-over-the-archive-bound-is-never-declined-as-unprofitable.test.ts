// W1-T17060: W1-T16873 declines a compaction rewrite whose retired bytes do not exceed what the digest holders must
// re-read. Ordinary rotations collapse under 1% of their rows, so from 2026-12-14 every pass was declined while the
// archive count grew ~100 a day past the rung's bound (W1-T3368: 959 archives OOM-looped the daemon). Over the bound,
// a pass retires archives the bound exists to remove: it is priced and reported, never declined.
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { LEDGER_COMPACTION_ARCHIVE_BOUND, ledgerCompactCommand } from "#src/lib/ledger-compact.js";
import { DEFAULT_LEDGER_COMPACTION_TRIGGER } from "#src/lib/ledger-compaction-rung.js";
import { ledgerRotationDigests, ledgerRotationEntries } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const HOLDERS = ["sweep-pr-terminal", "knowledge-garden", "ci-friction-gardener"];

type Row = Record<string, unknown>;
const rows = (startIso: string, count: number, first: number): Row[] =>
  Array.from({ length: count }, (_, k) => ({
    ts: new Date(Date.parse(startIso) + k * 20_000).toISOString(), run_id: `run-${first + k}`, task_id: "W1-T1",
    step: k % 2 === 0 ? "run.start" : "pr.terminal", detail: `row ${first + k} ${"observed ".repeat(10)}`,
  }));

function stateDir(t: TestContext): string {
  const dir = nodeFs.mkdtempSync(join(tmpdir(), "rmd-w1t17060-"));
  t.after(() => nodeFs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Three same-day rotations old enough to compact (2 carried duplicate rows each), plus `recent` rotations inside the
 *  age window that a pass never selects but that count toward the archive bound. Every reader digests every one. */
function corpus(dir: string, recent: number): string[] {
  const a = rows("2026-12-03T20:00:00.000Z", 150, 0);
  const b = [...a.slice(-2), ...rows("2026-12-03T21:00:00.000Z", 60, 150)];
  const c = [...b.slice(-2), ...rows("2026-12-03T22:00:00.000Z", 150, 300)];
  const fill = Array.from({ length: recent }, (_, i) => ({
    at: new Date(Date.parse("2026-12-13T00:00:00.000Z") + i * 60_000).toISOString(), rows: rows("2026-12-13T00:00:00.000Z", 1, 1_000 + i), gz: true,
  }));
  writeLedger(rows("2026-12-13T11:40:00.000Z", 3, 5_000), { dir, rotations: [
    { at: "2026-12-03T20:59:59.412Z", rows: a, gz: true },
    { at: "2026-12-03T21:59:58.901Z", rows: b, gz: false },
    { at: "2026-12-03T23:11:12.834Z", rows: c, gz: true },
    ...fill,
  ] });
  const entries = ledgerRotationEntries(nodeFs.readdirSync(dir), dir);
  for (const holder of HOLDERS) {
    const { rotationRecords } = ledgerRotationDigests(dir, (r) => r, { holder, reducerVersion: "1" });
    for (const entry of entries) rotationRecords(entry, () => undefined as never);
  }
  return entries.map((e) => e.path);
}

function pass(dir: string): Record<string, unknown> {
  const out: string[] = [], errors: string[] = [];
  const code = ledgerCompactCommand(["--older-than", "1"], { stateDir: dir, clock: fixedClock(NOW), out: (l) => out.push(l), error: (l) => errors.push(l) });
  assert.equal(code, 0, errors.join("\n"));
  return JSON.parse(out.at(-1)!) as Record<string, unknown>;
}

test("W1-T17060 a compaction pass over the archive bound is never declined as unprofitable", (t) => {
  assert.equal(DEFAULT_LEDGER_COMPACTION_TRIGGER.maxArchives, LEDGER_COMPACTION_ARCHIVE_BOUND, "the rung and the pass share one bound");

  // Control: under the bound, W1-T16873's decline still holds.
  const under = stateDir(t);
  const underBefore = corpus(under, 10).length;
  const declined = pass(under);
  assert.match(String(declined.reason), /^unprofitable/);
  assert.equal(declined.sourceCount, 0);
  assert.equal(ledgerRotationEntries(nodeFs.readdirSync(under), under).length, underBefore, "nothing was rewritten");

  // Over the bound, the same merge rewrites and still reports its price.
  const over = stateDir(t);
  const before = corpus(over, LEDGER_COMPACTION_ARCHIVE_BOUND).length;
  assert.ok(before > LEDGER_COMPACTION_ARCHIVE_BOUND);
  const ran = pass(over);
  assert.equal(ran.reason, undefined, `not declined: ${String(ran.reason)}`);
  // Beside 400 tiny rotations the three old ones read as earlier outputs, which merge two at a time (W1-T4262).
  assert.equal(ran.sourceCount, 2);
  assert.equal(ran.archiveCount, before, "the report names the count that lifted the decline");
  assert.ok(Number(ran.digestHolders) >= 1 && Number(ran.rereadBytes) > Number(ran.retiredBytes), "the price is still reported");
  assert.equal(ledgerRotationEntries(nodeFs.readdirSync(over), over).length, before - 1, "two sources became one archive");
});
