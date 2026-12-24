// W1-T17058: the daemon's `ledger_compaction.nothing_eligible` row used to carry only the firing reason, so the
// report's own reason ("unprofitable — retiring N byte(s) would make ...") and counts were lost between the
// `rmd ledger-compact` report and the ledger. The report below is what `reportFor` prints for a declined rewrite; it goes through
// the same conversion the production hook uses, and the daemon loop is the real `runDaemon`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { ledgerCompactionNothingCompacted, runDaemon } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const UNPROFITABLE =
  "unprofitable — retiring 100 byte(s) would make 3 digest holder(s) re-read 900 byte(s)";

/** The hook's own conversion (`buildLedgerCompactionDaemonHooks` calls this for a zero-source report), then the real loop. */
async function nothingEligibleRow(report: Record<string, unknown>): Promise<Record<string, unknown>> {
  let stop = false;
  let row: Record<string, unknown> | undefined;
  const watchdog = setTimeout(() => { stop = true; }, 2_000);
  try {
    await runDaemon(loadPlanFromYaml("[]", "nothing eligible fixture"), {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => false,
      runOne: async () => assert.fail("the plan is empty"),
      sleep: (ms: number) => sleep(ms),
      checkStop: () => stop ? "fixture finished" : undefined,
      checkLedgerCompaction: () => ({ fire: true, overBound: true, reason: "fixture pressure" }),
      runLedgerCompaction: async () => ledgerCompactionNothingCompacted(JSON.parse(JSON.stringify(report))),
      log: (step, fields = {}) => {
        if (step === "ledger_compaction.nothing_eligible") {
          row = fields;
          stop = true;
        }
      },
    }, { pollIntervalMs: 10, sweepWallClockBoundMs: 500 });
  } finally {
    clearTimeout(watchdog);
  }
  assert.ok(row, "the daemon logged ledger_compaction.nothing_eligible");
  return row;
}

test("W1-T17058 a pass that compacts nothing records its report's reason and counts", async () => {
  const row = await nothingEligibleRow({
    mode: "apply", olderThanDays: 1, maxSources: null, eligibleCount: 7, unparseableAgeCount: 0,
    sourceCount: 0, rowsWritten: 0, duplicatesCollapsed: 0, archiveName: "", archiveNames: [],
    retiredBytes: 100, rereadBytes: 900, digestHolders: 3, sizeSkippedCount: 2, reason: UNPROFITABLE,
  });
  assert.equal(row.reason, "fixture pressure", "the firing reason stays under reason");
  assert.equal(row.reportReason, UNPROFITABLE);
  assert.equal(row.eligibleCount, 7);
  assert.equal(row.sizeSkippedCount, 2);
  assert.equal(row.retiredBytes, 100);
  assert.equal(row.rereadBytes, 900);
  assert.equal(row.digestHolders, 3);
});

test("W1-T17058 a report that omits its optional fields adds none to the row", async () => {
  const row = await nothingEligibleRow({
    mode: "apply", olderThanDays: 1, maxSources: null, eligibleCount: 0, unparseableAgeCount: 0,
    sourceCount: 0, rowsWritten: 0, duplicatesCollapsed: 0, archiveName: "", archiveNames: [],
  });
  assert.deepEqual(row, { reason: "fixture pressure", eligibleCount: 0, sizeSkippedCount: 0 });
});
