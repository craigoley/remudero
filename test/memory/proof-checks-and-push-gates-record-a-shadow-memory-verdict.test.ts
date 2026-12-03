// W1-T15396: a proof check or a push gate records the shadow memory verdict a build start records, and nothing waits.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withSyncChildReservation, type LearnedReservation } from "#src/lib/host-memory-learning.js";
import { takeCapacityDecisions } from "#src/lib/host-memory-priority.js";
import { loadHostMemoryBudgetPolicy, resetShadowMemoryStateForTests, shadowDeferralReport } from "#src/lib/host-memory-shadow.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { recordValidationShadow } from "#src/lib/validation-memory-shadow.js";

const RESERVATION = { id: "res-1", estimateMib: 640, estimateSource: { kind: "measured", samples: 12 } } as const;

test("W1-T15396 criterion 1: a proof check or push gate start writes a memory_budget.shadow row for its class", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}validation-shadow-`));
  try {
    for (const workerClass of ["check-proof", "push-gate"] as const) {
      // The REAL recorder, policy, host reads and ledger sink: a check-proof child has no installed sink to fall back on.
      recordValidationShadow(workerClass, RESERVATION, {}, () => root);
    }
    const ledger = join(root, "state", "ledger.ndjson");
    const allRows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as LedgerLine);
    const shadow = allRows.filter(row => row.step === "memory_budget.shadow");
    assert.deepEqual(allRows.map(row => row.step), ["memory_budget.shadow", "memory_budget.shadow"],
      "validation verdicts do not append shadow summaries, errors, deferrals, or capacity rows");
    assert.deepEqual(shadow.map(row => row.worker_class), ["check-proof", "push-gate"], "one verdict row per start, in the start's own root's ledger");
    for (const row of shadow) {
      // The row names the class's shipped mode: check-proof enforces (operator 2026-11-30), push-gate stays shadow.
      assert.equal(row.mode, row.worker_class === "check-proof" ? "enforce" : "shadow", "the row records its class's mode");
      assert.equal(row.reservation_id, "res-1");
      assert.equal(typeof row.would_admit, "boolean", "the row says whether enforcing would have made it wait");
    }
    assert.equal(existsSync(join(root, "state", "container-pressure.json")), false,
      "validation verdicts do not persist container pressure state");
    assert.equal(existsSync(join(root, "state", "memory-calibration")), false,
      "validation verdicts do not publish calibration state");

    const seen: unknown[] = [];
    const ran = withSyncChildReservation("check-proof", () => "proved", {
      enabled: () => true, store: { list: () => [] },
      ledger: { root, location: () => ({ dir: join(root, "host-memory"), scope: "host" }) },
      onOpened: reservation => void seen.push(reservation.workerClass),
    });
    assert.equal(ran, "proved");
    assert.deepEqual(seen, ["check-proof"], "the reservation's observer is told once it opens");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15396 criterion 2: a failed shadow verdict never stops or changes the proof check or push", () => {
  const rows: unknown[] = [];
  recordValidationShadow("push-gate", undefined, { write: (_path, row) => void rows.push(row) }, () => "/nowhere");
  assert.deepEqual(rows, [], "outside the daemon there is no reservation and no row");
  assert.doesNotThrow(() => recordValidationShadow("check-proof", RESERVATION, { write: () => { throw new Error("ledger full"); } }, () => "/nowhere"));
  assert.doesNotThrow(() => recordValidationShadow("check-proof", RESERVATION, {}, () => { throw new Error("no config"); }));
  // The defaults (config root, ledger sink) are reached too, and still never throw; the policy read is pointed at "off".
  assert.doesNotThrow(() => recordValidationShadow("check-proof", RESERVATION, { policy: () => ({ ...loadHostMemoryBudgetPolicy(), mode: "off", classModes: {} }) }));
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}validation-shadow-`));
  try {
    for (const workerClass of ["check-proof", "push-gate"] as const) {
      const ran = withSyncChildReservation(workerClass, () => "work completed", {
        enabled: () => true, store: { list: () => [] },
        ledger: { root, location: () => ({ dir: join(root, "host-memory"), scope: "host" }) },
        onOpened: reservation => recordValidationShadow(workerClass, reservation, {}, () => root),
      });
      assert.equal(ran, "work completed", `${workerClass} work completes after its shadow observer`);
    }
    const ledger = join(root, "state", "ledger.ndjson");
    const allRows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as LedgerLine);
    assert.deepEqual(allRows.map(row => row.step), ["memory_budget.shadow", "memory_budget.shadow"],
      "the real recorder reached through each reservation observer writes only verdict rows");
    assert.deepEqual(allRows.map(row => row.worker_class), ["check-proof", "push-gate"]);
    assert.equal(existsSync(join(root, "state", "container-pressure.json")), false,
      "the observer does not update container-pressure state");
    assert.equal(existsSync(join(root, "state", "memory-calibration")), false,
      "the observer does not publish calibration state");

    for (const workerClass of ["check-proof", "push-gate"] as const) {
      for (const failShadow of [
        (reservation: LearnedReservation) => recordValidationShadow(workerClass, reservation,
          { write: () => { throw new Error("ledger full"); } }, () => root),
        (reservation: LearnedReservation) => recordValidationShadow(workerClass, reservation, {},
          () => { throw new Error("no config"); }),
      ]) {
        const ran = withSyncChildReservation(workerClass, () => 7, {
          enabled: () => true, store: { list: () => [] },
          ledger: { root, location: () => ({ dir: join(root, "host-memory"), scope: "host" }) },
          onOpened: reservation => {
            failShadow(reservation);
            throw new Error("observer died");
          },
        });
        assert.equal(ran, 7, `${workerClass} result is unchanged when its observer and shadow write fail`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(withSyncChildReservation("push-gate", () => 8, { enabled: () => false, onOpened: () => { throw new Error("never"); } }), 8,
    "no reservation, no observer call");
});

test("W1-T15396 criterion 2: a deferring validation verdict queues no capacity decision and counts no deferral", () => {
  resetShadowMemoryStateForTests();
  takeCapacityDecisions();
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}validation-shadow-`));
  try {
    // A reserve no host can hold: every verdict is would_admit false, the case the sweep would escalate for a build.
    const policy = () => ({ ...loadHostMemoryBudgetPolicy(), mode: "shadow" as const, classModes: {}, hostReserveMib: 1e12 });
    for (const workerClass of ["check-proof", "push-gate"] as const) {
      for (let i = 0; i < 3; i += 1) recordValidationShadow(workerClass, RESERVATION, { policy }, () => root);
    }
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line) as LedgerLine);
    assert.equal(rows.length, 6);
    assert.ok(rows.every(row => row.step === "memory_budget.shadow" && row.would_admit === false), JSON.stringify(rows.map(row => row.reasons)));
    assert.deepEqual(shadowDeferralReport(), [], "no would-be wait of a validation start reaches the deferral diagnostics");
    assert.deepEqual(takeCapacityDecisions(), [], "no capacity decision is queued for the sweep's escalation path");
  } finally {
    rmSync(root, { recursive: true, force: true });
    resetShadowMemoryStateForTests();
  }
});
