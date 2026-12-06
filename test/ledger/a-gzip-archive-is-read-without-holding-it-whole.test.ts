// On 2026-12-05 a heap snapshot of the core daemon held 187 MB of one archive's decompressed chunks under a single
// one-shot gunzip: the async union reader decompressed each archive whole before scanning it, then concatenated it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const row = (i: number, pad = 0) => JSON.stringify({ ts: `2026-12-05T00:00:${String(i % 60).padStart(2, "0")}.000Z`, step: `s${i}`, pad: "p".repeat(pad) });

test("gzip archive read criterion 1: an archive's lines are read whole across chunk boundaries, as before", async () => {
  // Rows of 300 KB straddle every 1 MB chunk, and the last row has no newline.
  const rows = Array.from({ length: 12 }, (_, i) => row(i, 300_000));
  const fx = writeLedger([], { rotations: [{ at: "2026-12-05T01:00:00.000Z", gz: true, rows: [] }] });
  try {
    const [archive] = (await import("node:fs")).readdirSync(fx.dir).filter((n) => n.endsWith(".gz"));
    writeFileSync(join(fx.dir, archive!), gzipSync(rows.join("\n")));
    const read = await readLedgerUnionRawLinesAsync(fx.dir);
    assert.equal(read.ok, true);
    assert.deepEqual(read.rawLines.map((line) => (JSON.parse(line) as { step: string }).step), rows.map((_, i) => `s${i}`));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("gzip archive read criterion 2: an archive's buffers stay bounded by the read chunk, not by its decompressed size", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}gzip-stream-`));
  try {
    // 128 MB of rows decompressed (a few hundred KB on disk), none kept: a whole-archive read holds all of it at once.
    const line = `${row(1, 1000)}\n`;
    const lines = Math.ceil(128 * 2 ** 20 / line.length);
    writeFileSync(join(dir, "ledger.ndjson"), "");
    writeFileSync(join(dir, "ledger.2026-12-05T01-00-00-000Z.ndjson.gz"), gzipSync(line.repeat(lines)));
    const script = join(dir, "measure.mts");
    writeFileSync(script, `
      import { readLedgerUnionRawLinesAsync } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/ledger-union.ts")).href)};
      let peak = 0;
      let seen = 0;
      const sample = () => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); };
      const timer = setInterval(sample, 1);
      const before = process.memoryUsage().arrayBuffers;
      const read = await readLedgerUnionRawLinesAsync(${JSON.stringify(dir)}, { keep: () => { seen += 1; return false; } });
      clearInterval(timer);
      sample();
      console.log(JSON.stringify({ ok: read.ok, seen, peak: peak - before }));
    `);
    const out = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", script], { cwd: REPO_ROOT, encoding: "utf8" }));
    assert.equal(out.ok, true);
    assert.equal(out.seen, lines, "positive control: every archived row reached the scanner");
    assert.ok(out.peak < 32 * 2 ** 20, `reading the archive held ${(out.peak / 2 ** 20).toFixed(1)} MB of buffers at once`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
