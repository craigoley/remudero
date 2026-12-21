import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { buildSync } from "esbuild";

import { LEDGER_ROTATION_READS_WINDOW_MS, type LedgerRotationReads } from "#src/lib/ledger-union.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T17617: OBSERVED 2026-12-21 (RECON DE), 29.1 GB of the core daemon's rotation inflates in 33 minutes were booked to
// run-task.mjs#stackFrames, ledger-union's own helper. In the built run-task.mjs ledger-union sits in an esbuild __esm
// init: its functions are hoisted above the init, so a span drawn from its top-level statements left them all outside.

const ARCHIVE = "ledger.2026-12-19T00-00-00-000Z.ndjson.gz";

function fixture(): { dir: string; gzBytes: number; bytes: number; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}lazy-rotation-reads-`));
  const raw = Buffer.from(Array.from({ length: 50 }, (_, index) =>
    JSON.stringify({ ts: "2026-12-19T00:00:00.000Z", run_id: `run-${index}`, task_id: "W1-T17617", step: "a.step" })).join("\n") + "\n");
  writeFileSync(join(dir, ARCHIVE), gzipSync(raw));
  writeFileSync(join(dir, "ledger.ndjson"), "");
  return { dir, gzBytes: statSync(join(dir, ARCHIVE)).size, bytes: raw.length, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Bundles a caller of ledger-union as the child build does and returns the rows its sink wrote. */
function bundledRows(dir: string, outName: string, importLine: string): { rows: LedgerRotationReads[]; bundle: string } {
  const outfile = join(dir, outName);
  buildSync({
    stdin: { contents: `
${importLine}
const rows = [];
let now = 0;
installLedgerRotationReadSink((reads) => rows.push(reads), () => now);
function bundledCaller() { readLedgerUnionRawLinesSync(process.argv[2], {}); }
bundledCaller();
now = ${LEDGER_ROTATION_READS_WINDOW_MS};
bundledCaller();
console.log(JSON.stringify(rows));
`, resolveDir: REPO_ROOT, sourcefile: "rotation-reads-bundle-fixture.ts" },
    outfile, bundle: true, platform: "node", format: "esm", keepNames: true, packages: "external", logLevel: "silent",
  });
  const rows = JSON.parse(execFileSync(process.execPath, [outfile, dir], { cwd: REPO_ROOT, env: { ...process.env, NODE_V8_COVERAGE: undefined }, encoding: "utf8" })) as LedgerRotationReads[];
  return { rows, bundle: readFileSync(outfile, "utf8") };
}

test("W1-T17617 criterion 1: in a bundle that initialises ledger-union lazily, as run-task.mjs does, the inflate is booked to its caller, not to ledger-union's own helper", () => {
  const { dir, gzBytes, bytes, cleanup } = fixture();
  try {
    const { rows, bundle } = bundledRows(dir, "run-task.mjs",
      `const { installLedgerRotationReadSink, readLedgerUnionRawLinesSync } = await import("#src/lib/ledger-union.js");`);
    assert.match(bundle, /var init_ledger_union = __esm\(/, "positive control: ledger-union is lazily initialised, its functions hoisted out of its init");
    assert.deepEqual(rows.map((row) => row.sites), [[{ site: "run-task.mjs#bundledCaller", inflates: 2, gzBytes: gzBytes * 2, bytes: bytes * 2 }]]);
  } finally {
    cleanup();
  }
});

test("W1-T17617 criterion 2: invariant:plain-bundles-still-name-their-caller — a bundle with ledger-union initialised in place books to its caller", () => {
  const { dir, gzBytes, bytes, cleanup } = fixture();
  try {
    const { rows, bundle } = bundledRows(dir, "read-model-child.mjs",
      `import { installLedgerRotationReadSink, readLedgerUnionRawLinesSync } from "#src/lib/ledger-union.js";`);
    assert.doesNotMatch(bundle, /init_ledger_union = __esm\(/, "positive control: ledger-union is initialised in place");
    assert.deepEqual(rows.map((row) => row.sites), [[{ site: "read-model-child.mjs#bundledCaller", inflates: 2, gzBytes: gzBytes * 2, bytes: bytes * 2 }]]);
  } finally {
    cleanup();
  }
});
