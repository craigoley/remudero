// scripts/pool-state-resets.mjs — a preload (`--import`) for a shared test process (`--experimental-test-isolation=none`).
//
// Files that share a process also share each module's own state, so what one file leaves there the next one reads.
// 2026-12-22: a queue reading left in review-precedence.ts failed five tests of three files in 13 to 21 of 21 main
// runs, and each failure re-ran about 430 files. The module already had a reset; those files did not call it.
//
// This puts every state listed below back before the first test of each file. A module joins the list with its path
// under the repository root and the name of its exported reset, which must take no argument.

import { beforeEach } from "node:test";
import { isMainThread } from "node:worker_threads";

export const SHARED_STATE_RESETS = [
  ["src/lib/review-precedence.ts", "resetPrecedenceReadings"],
  // 2026-12-27: a server that a test had closed still held "backstop-only", so the next file's ledger never rotated.
  ["src/lib/ledger.ts", "resetLedgerRotationRole"],
  // 2026-12-27: an action that one file finished gave the next file's daemon a measured length to hand over by.
  ["src/lib/sweep.ts", "resetLightPassActionLengths"],
];

// Main thread only: `--import` also loads in every worker thread a test starts, and a worker has its own state.
if (isMainThread) {
  const resets = [];
  for (const [path, name] of SHARED_STATE_RESETS) {
    const reset = (await import(new URL(`../${path}`, import.meta.url).href))[name];
    if (typeof reset !== "function") throw new Error(`pool-state-resets: ${path} exports no function ${name}`);
    resets.push(reset);
  }
  let current;
  beforeEach((t) => {
    if (t.filePath === current) return;
    current = t.filePath;
    for (const reset of resets) reset();
  });
}
