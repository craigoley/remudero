import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";
import {
  LEDGER_CORE_TARGET_SHARE, ledgerCarriedPrefixPath, rotateLedger,
} from "#src/lib/ledger.js";
import { draftAccountRow } from "#src/lib/draft-account.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T19986: ledger.rotation_core_over_target no longer recurs", async (t) => {
  for (const rateMultiple of [0, 2, 10]) await t.test(`safe history, write rate ${rateMultiple}`, (t) => {
    const now = new Date();
    // inbox.ts's draft rung produces these receipts; they measure spend, never admit a draft.
    const accounts = Array.from({ length: 40 }, (_, i) => ({
      ts: new Date(now.getTime() - 60_000 + i).toISOString(), run_id: `draft-${i}`, task_id: `proposal-${i}`,
      step: "inbox.draft_account",
      ...draftAccountRow({ attempts: 1, relints: 0, autofixed: 0, escalated: false, costUsd: 0.2,
        relintChecks: {}, models: { model: { attempts: 1, costUsd: 0.2, tokens: 1000 } }, contractMisses: {} },
      `proposal-${i}`, `input-${i}`, { ok: true }),
    }));
    const decision = { ts: now.toISOString(), run_id: "run", task_id: "W1-T1", step: "verdict", verdict: "handed_off" };
    const rows = [...accounts, decision];
    const initialBytes = Buffer.byteLength(rows.map(row => JSON.stringify(row) + "\n").join(""));
    const ceilingBytes = Math.ceil(initialBytes / 0.95);
    assert.ok(initialBytes > ceilingBytes * LEDGER_CORE_TARGET_SHARE && initialBytes < ceilingBytes);
    const refusal = { ts: now.toISOString(), step: "parked_pr.remedy", run_id: "refusal", task_id: "W1-T1",
      pr_number: 1, head_sha: "a".repeat(40), cause: "stall:ci", remedy: "close-and-rebuild", outcome: "refused",
      refusal_checks: ["lint-plan"], text: "diagnosis ".repeat(200) };
    const fx = writeLedger([...rows, refusal], { scope: t });
    // A real rate survives a rotation that has no new sample (W1-T17992).
    if (rateMultiple > 0) {
      writeFileSync(ledgerCarriedPrefixPath(fx.path), JSON.stringify({ rateBytesPerHour: rateMultiple * ceilingBytes }));
    }
    for (let cycle = 0; cycle < 2; cycle++) {
      fx.append([{ ts: now.toISOString(), run_id: `noise-${cycle}`, task_id: "_cli", step: "cli.invoked",
        args: "x".repeat(ceilingBytes * 12) }]);
      const result = rotateLedger(fx.path, { ceilingBytes, smoothingWindowMs: 0, now: () => now });
      assert.equal(result.rotated, true);
      const live = readFileSync(fx.path, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const sidecar = JSON.parse(readFileSync(ledgerCarriedPrefixPath(fx.path), "utf8"));
      assert.ok(sidecar.bytes < ceilingBytes * LEDGER_CORE_TARGET_SHARE);
      assert.equal(live.some(row => row.step === "ledger.rotation_core_over_target"), false);
      assert.deepEqual(live.find(row => row.step === "verdict"), decision);
      assert.equal(live.some(row => row.run_id === "refusal"), false, "a receipt too large for the spare budget cannot refill the core");
      if (cycle === 0) {
        const pointer = live.find(row => row.step === "ledger.rotation_shed");
        assert.ok(pointer.shed_count > 0);
        assert.equal(pointer.archive_path, result.archivePath);
        const archived = new Set(gunzipSync(readFileSync(result.archivePath!)).toString("utf8").trim().split("\n"));
        for (const row of [...rows, refusal]) assert.ok(archived.has(JSON.stringify(row)), "history remains byte-for-byte available to union readers");
        assert.ok(live.some(row => row.proposal_id === "proposal-39"), "newest account survives oldest-first shedding");
      }
    }
  });
});

test("W1-T19986: the symptom is still recorded when its failure occurs", (t) => {
  const now = new Date();
  const rows = Array.from({ length: 100 }, (_, i) => ({
    ts: now.toISOString(), run_id: `run-${i}`, task_id: `W1-T${i}`, step: "run.start",
  }));
  const rowBytes = Buffer.byteLength(rows.map(row => JSON.stringify(row) + "\n").join(""));
  for (const ceilingBytes of [4096, Math.ceil(rowBytes / 0.95)]) {
    const fx = writeLedger(rows, { scope: t });
    assert.equal(rotateLedger(fx.path, { ceilingBytes, now: () => now }).rotated, ceilingBytes < rowBytes);
    // Trigger rotation with an archive-only row when the protected core is between target and ceiling.
    if (ceilingBytes >= rowBytes) {
      fx.append([{ step: "cli.invoked", args: "x".repeat(ceilingBytes) }]);
      assert.equal(rotateLedger(fx.path, { ceilingBytes, now: () => now }).rotated, true);
    }
    const live = readFileSync(fx.path, "utf8").trim().split("\n").map(line => JSON.parse(line));
    for (const row of rows) assert.ok(live.some(found => found.run_id === row.run_id));
    const alarm = live.find(row => row.step === "ledger.rotation_core_over_target");
    const sidecar = JSON.parse(readFileSync(ledgerCarriedPrefixPath(fx.path), "utf8"));
    const { core } = sidecar;
    assert.ok(core.core_bytes > ceilingBytes * LEDGER_CORE_TARGET_SHARE);
    assert.equal(alarm.core_bytes, core.core_bytes);
    assert.equal(alarm.ceiling_bytes, ceilingBytes);
    assert.equal(alarm.target_share, LEDGER_CORE_TARGET_SHARE);
    assert.deepEqual(alarm.bytes_by_end, core.bytes_by_end);
    if (rowBytes < ceilingBytes) assert.equal(sidecar.protectedOverLimit, undefined, "the alarm alone must not raise the live limit");
  }
});
