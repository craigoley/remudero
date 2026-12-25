// W1-T18726: every recent `ledger_compaction.run_failed` row said the same thing: "a ledger rotation or a complete-ledger
// read holds the rotation lock". The pass tried the lock once and gave up. The first test holds the real lock while the
// real daemon loop drives the real production hook and its worker thread.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import type { Config } from "#src/lib/config.js";
import { LEDGER_COMPACTION_LOCK_ATTEMPTS, LEDGER_COMPACTION_LOCK_RETRY_MS, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { ledgerRotationLockPath, tryAcquireRotationLock } from "#src/lib/ledger.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { buildLedgerCompactionDaemonHooks } from "#src/run-task.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Row = { step: string; fields: Record<string, unknown> };
const OUTCOMES = ["ledger_compaction.ran", "ledger_compaction.nothing_eligible", "ledger_compaction.run_failed"];
const LOCK_REFUSAL = "rmd ledger-compact: a ledger rotation or a complete-ledger read holds the rotation lock; nothing was compacted";

/** One firing through the real loop; the daemon stops at the pass's outcome row, and that row is returned. */
async function outcomeRow(
  runLedgerCompaction: NonNullable<DaemonDeps["runLedgerCompaction"]>,
  stopRequested: () => boolean = () => false,
): Promise<Row> {
  let row: Row | undefined;
  let fired = false;
  await runDaemon(loadPlanFromYaml("[]", "compaction lock fixture"), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async () => assert.fail("the plan is empty"),
    sleep: async () => void (await nextTurn()),
    checkStop: () => row || stopRequested() ? "fixture finished" : undefined,
    // One firing: a second pass could start before the loop sees the stop, and would inflate the attempt count.
    checkLedgerCompaction: () => {
      const fire = !fired;
      fired = true;
      return { fire, overBound: true, reason: "fixture pressure" };
    },
    runLedgerCompaction,
    log: (step, fields = {}) => {
      if (OUTCOMES.includes(step)) row ??= { step, fields };
    },
  }, { pollIntervalMs: 10 });
  assert.ok(row, "the pass recorded its outcome");
  return row;
}

test("W1-T18726: ledger_compaction.run_failed no longer recurs while another holder has the rotation lock for a while", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-compaction-lock-"));
  const config = { root, claudeBin: "/bin/true" } as Config;
  const ledgerPath = ledgerPathFor(config);
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const release = tryAcquireRotationLock(ledgerRotationLockPath(ledgerPath));
  assert.ok(release, "the fixture holds the lock before the pass starts");
  let attempts = 0;
  try {
    const hooks = buildLedgerCompactionDaemonHooks({ config });
    const row = await outcomeRow(async () => {
      attempts += 1;
      try {
        return await hooks.runLedgerCompaction();
      } finally {
        if (attempts === 1) release();
      }
    });
    assert.equal(row.step, "ledger_compaction.nothing_eligible", JSON.stringify(row.fields));
    assert.equal(attempts, 2, "the refused pass ran again once the holder let go");
  } finally {
    release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T18726: the symptom is still recorded when its failure occurs", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const pump = setInterval(() => mock.timers.tick(LEDGER_COMPACTION_LOCK_RETRY_MS), 1);
  try {
    let attempts = 0;
    const held = await outcomeRow(async () => {
      attempts += 1;
      throw new Error(LOCK_REFUSAL);
    });
    assert.equal(held.step, "ledger_compaction.run_failed");
    assert.equal(held.fields.error, LOCK_REFUSAL);
    assert.equal(attempts, LEDGER_COMPACTION_LOCK_ATTEMPTS, "a lock that never frees is recorded at the bound");

    attempts = 0;
    const other = await outcomeRow(async () => {
      attempts += 1;
      throw new Error("rmd ledger-compact: apply failed — disk full");
    });
    assert.equal(other.step, "ledger_compaction.run_failed");
    assert.equal(attempts, 1, "any other failure is recorded at once");
  } finally {
    clearInterval(pump);
    mock.timers.reset();
  }
});

test("W1-T18726: a stopping daemon records the refusal instead of waiting out the bound", async () => {
  let attempts = 0;
  const row = await outcomeRow(async () => {
    attempts += 1;
    throw new Error(LOCK_REFUSAL);
  }, () => attempts > 0);
  assert.equal(row.step, "ledger_compaction.run_failed");
  assert.equal(attempts, 1);
});
