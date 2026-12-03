// The cold shadow file names the call site whose union read reaches the hypothetical cutoff. In a bundled child
// (scripts/build-child-entries.mjs, keepNames) every module shares one file, so a frame filter by file name alone
// recorded the cold module's own function: on the host on 2026-12-03, 96 of 627 lines named
// "noteLedgerColdReach run-child.mjs:6170". The site is the first frame whose FUNCTION is not the union reader's.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ledgerColdCallSite } from "#src/lib/ledger-cold-index.js";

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
  )), "async drainMemo run-child.mjs:8800");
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
