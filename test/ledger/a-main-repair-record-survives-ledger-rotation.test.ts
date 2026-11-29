import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { rotateLedger } from "#src/lib/ledger.js";
import { mainRepairRecordsFromLedger } from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";

test("W1-T15081 criterion 1: the repair fold still sees the open revert PR after ledger rotation", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-main-repair-rotation-"));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const sha = "a".repeat(40);
    const revertPrUrl = "https://github.com/example/repo/pull/42";
    const repairRows = [
      { step: "main.repair.located", offending_sha: sha, offending_pr: 41, failing_checks: ["ci-gate"] },
      { step: "main.repair.revert_opened", offending_sha: sha, pr_url: revertPrUrl },
    ];
    const noise = Array.from({ length: 30 }, (_, i) => ({ step: "ci.polling", run_id: `noise-${i}`, detail: "x".repeat(64) }));
    writeFileSync(ledgerPath, [...repairRows, ...noise].map((row) => JSON.stringify(row)).join("\n") + "\n");

    // ledger-read-intent: live — the repair lane reads only the live tail.
    const readRecord = () => mainRepairRecordsFromLedger(readLedgerLines(ledgerPath)).get(sha);
    assert.equal(readRecord()?.revertPrUrl, revertPrUrl, "the unrotated ledger records the revert PR");

    const rotation = rotateLedger(ledgerPath, { ceilingBytes: 1_000 });
    assert.equal(rotation.rotated, true);
    assert.ok(rotation.archivePath);
    const record = readRecord();
    assert.ok(record, "the live tail still locates the offending merge");
    assert.equal(record.revertPrUrl, revertPrUrl, "the live tail still records the revert PR");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
