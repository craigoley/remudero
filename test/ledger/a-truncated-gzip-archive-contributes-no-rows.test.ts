// On 2026-12-06 the streaming archive read (#21806) kept the rows a truncated archive decoded before its error while
// also listing the archive unread; the whole-archive read it replaced contributed none of them.
import assert from "node:assert/strict";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const row = (i: number) => JSON.stringify({ ts: `2026-12-05T00:00:${String(i % 60).padStart(2, "0")}.000Z`, step: `s${i}` });

test("truncated archive criterion 1: a truncated archive contributes no rows and its rows stay readable elsewhere", async () => {
  const rows = Array.from({ length: 4096 }, (_, i) => row(i));
  // The live file repeats one archived row: it must survive the dedupe once the archive's rows are dropped.
  const fx = writeLedger([JSON.parse(row(7)) as Record<string, unknown>], { rotations: [{ at: "2026-12-05T01:00:00.000Z", gz: true, rows: [] }] });
  try {
    const [archive] = readdirSync(fx.dir).filter((n) => n.endsWith(".gz"));
    const whole = gzipSync(`${rows.join("\n")}\n`);
    writeFileSync(join(fx.dir, archive!), whole.subarray(0, whole.length - 8));
    const read = await readLedgerUnionRawLinesAsync(fx.dir);
    assert.deepEqual(read.unread, [join(fx.dir, archive!)]);
    assert.deepEqual(read.rawLines.map((line) => (JSON.parse(line) as { step: string }).step), ["s7"]);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
