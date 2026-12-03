// The cold shadow file names the call site whose union read reaches the hypothetical cutoff. In a bundled child
// (scripts/build-child-entries.mjs, keepNames) every module shares one file, so a frame filter by file name alone
// recorded the cold module's own function: on the host on 2026-12-03, 96 of 627 lines named
// "noteLedgerColdReach run-child.mjs:6170". The site is the first frame whose FUNCTION is not the union reader's.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { build } from "esbuild";

import { ledgerColdCallSite } from "#src/lib/ledger-cold-index.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const bundled = (...frames: string[]) => ["Error", ...frames.map((f) => `    at ${f}`)].join("\n");

test("W1-T15935 a bundled union read names its caller, not the union reader, in the shadow file", () => {
  assert.equal(ledgerColdCallSite(bundled(
    "noteLedgerColdReach (file:///app/dist/run-child.mjs:6170:16)",
    "readLedgerUnionRawLinesSync (file:///app/dist/run-child.mjs:5800:21)",
    "resolveLedgerUnion (file:///app/dist/run-child.mjs:7010:3)",
    "readCiFriction (file:///app/dist/run-child.mjs:9001:7)",
    "main (file:///app/dist/run-child.mjs:12000:1)",
  )), "readCiFriction run-child.mjs:9001");
  assert.equal(ledgerColdCallSite(bundled(
    "noteLedgerColdReach (file:///app/dist/run-child.mjs:6170:16)",
    "openLedgerUnion (file:///app/dist/run-child.mjs:640:3)",
    "openLedgerUnion.next (<anonymous>)",
    "async drainMemo (file:///app/dist/run-child.mjs:8800:20)",
  )), "drainMemo run-child.mjs:8800", "an async caller is one site whichever pass reached the cutoff");
  assert.equal(ledgerColdCallSite(bundled(
    "noteLedgerColdReach (file:///app/dist/run-child.mjs:6170:16)",
    "readLedgerUnionRecordsSync (file:///app/dist/run-child.mjs:1880:3)",
    "readOnce (file:///app/dist/run-child.mjs:2311:14)",
    "reader (file:///app/dist/run-child.mjs:2303:14)",
    "Object.gardenOnce (file:///app/dist/run-child.mjs:9500:9)",
  )), "Object.gardenOnce run-child.mjs:9500", "the incremental union's closures are the reader's too");
  assert.equal(ledgerColdCallSite(bundled(
    "noteLedgerColdReach (/repo/src/lib/ledger-cold-index.ts:195:16)",
    "openLedgerUnion (/repo/src/lib/ledger-union.ts:630:3)",
    "watchdogPass (/repo/src/lib/progress-watchdog-drain-memo.ts:94:5)",
  )), "watchdogPass progress-watchdog-drain-memo.ts:94", "an unbundled stack still answers by file");
});

// A REAL keepNames bundle (the options scripts/build-child-entries.mjs bundles child entries with), so every union
// entry point's own closures (the memoized reader's pass, the incremental reader's reader/readOnce) are on the stack.
const ENTRY = `
import { createIncrementalLedgerUnion, createLedgerRotationMemo, openLedgerUnion, readLedgerUnionRecordsMemoized,
  resolveLedgerUnion } from ${JSON.stringify(join(REPO_ROOT, "src/lib/ledger-union.ts"))};
const dir = process.argv[2];
async function memoCaller() { await readLedgerUnionRecordsMemoized(dir, createLedgerRotationMemo((rows) => rows)); }
function resolveCaller() { resolveLedgerUnion(dir, /"step"/); }
async function openCaller() { for await (const row of openLedgerUnion(dir)) void row; }
function incrementalCaller() { createIncrementalLedgerUnion({ holder: "w1-t15935", reducerVersion: "1" })(dir, { step: "a" }); }
await memoCaller();
resolveCaller();
await openCaller();
incrementalCaller();
`;

test("W1-T15935 a real keepNames bundle names each union read's caller in the shadow file", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "rmd-w1-t15935-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const state = join(work, "state");
  mkdirSync(join(state, "ledger-cold"), { recursive: true });
  writeFileSync(join(state, "ledger.2026-11-01T00-00-00-000Z.ndjson"), `${JSON.stringify({ ts: "2026-10-31T12:00:00.000Z", step: "a" })}\n`);
  writeFileSync(join(state, "ledger.ndjson"), `${JSON.stringify({ ts: "2026-11-25T12:00:00.000Z", step: "a" })}\n`);
  writeFileSync(join(state, "ledger-cold", "shadow-cutoff.json"), JSON.stringify({ cutoff_ts: "2026-11-01T00:00:00.000Z" }));
  writeFileSync(join(work, "entry.mts"), ENTRY);
  await build({ entryPoints: [join(work, "entry.mts")], outfile: join(work, "run-child.mjs"), bundle: true,
    platform: "node", format: "esm", keepNames: true, logLevel: "silent" });
  const run = spawnSync(process.execPath, [join(work, "run-child.mjs"), state], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const sites = readFileSync(join(state, "ledger-cold", "would-exclude.ndjson"), "utf8").trim().split("\n")
    .map((line) => String(JSON.parse(line).site).replace(/:\d+$/, ""));
  assert.deepEqual(sites.sort(), ["incrementalCaller run-child.mjs", "memoCaller run-child.mjs",
    "openCaller run-child.mjs", "resolveCaller run-child.mjs"].sort(),
    "each caller has its own line, and none names a union reader frame");
});
