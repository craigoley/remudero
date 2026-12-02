/**
 * W1-T15529 — the self-check bound is measured from completed checks, and the progress rule decides each extra turn.
 * These call the pure functions and the history reader on a private state dir. The fix round's own use of both is
 * driven end to end in test/a-fix-round-checks-every-criterion-with-the-reviewer-before-it-pushes.test.ts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  FIX_SELF_CHECK_TIMEOUT_MS, SELF_CHECK_MEASURED_STEPS, readSelfCheckBound, selfCheckBoundFields, selfCheckBoundMs,
  selfCheckStalled,
} from "#src/lib/fix-self-check.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MIN = 60_000;
const check = (step: string, state: string, duration_ms: unknown) => ({ ts: "2026-12-01T00:00:00.000Z", step, state, duration_ms });

test("W1-T15529 criterion 1: the bound is twice the p99 of completed self-check durations, never below 15 minutes", () => {
  assert.deepEqual([...SELF_CHECK_MEASURED_STEPS], ["fix.self_check", "implement.self_check"]);
  assert.equal(FIX_SELF_CHECK_TIMEOUT_MS, 15 * MIN, "the floor is origin/main's fixed bound");
  // No rows: 15 minutes, as on origin/main.
  assert.deepEqual(selfCheckBoundMs([]), { boundMs: 15 * MIN, basis: "floor", samples: 0 });
  // 200 checks of 1..200 minutes' tenths: the p99 is the 198th, so the bound is 2 x 19.8 minutes.
  const many = Array.from({ length: 200 }, (_, i) => check(i % 2 ? "fix.self_check" : "implement.self_check",
    i % 5 ? "clear" : "uncleared", (i + 1) * 6_000));
  assert.deepEqual(selfCheckBoundMs(many), { boundMs: 2 * 198 * 6_000, basis: "measured", samples: 200, p99Ms: 198 * 6_000 });
  // One sample is its own p99.
  assert.equal(selfCheckBoundMs([check("fix.self_check", "clear", 10 * MIN)]).boundMs, 20 * MIN);
  // Fast checks never lower the bound below the floor.
  assert.deepEqual(selfCheckBoundMs([check("fix.self_check", "clear", 2 * MIN)]),
    { boundMs: 15 * MIN, basis: "floor", samples: 1, p99Ms: 2 * MIN });
  // Only completed checks of the two steps, with a real duration, are measured.
  const noise = [check("fix.self_check", "unavailable", 99 * MIN), check("review.posted", "clear", 99 * MIN),
    check("fix.self_check", "clear", "600000"), check("fix.self_check", "clear", 0), check("fix.self_check", "clear", Number.NaN),
    { step: "implement.self_check", state: "uncleared" }];
  assert.deepEqual(selfCheckBoundMs(noise), { boundMs: 15 * MIN, basis: "floor", samples: 0 });
  assert.deepEqual(selfCheckBoundFields(selfCheckBoundMs(many)),
    { bound_ms: 2 * 198 * 6_000, bound_basis: "measured", bound_samples: 200, bound_p99_ms: 198 * 6_000 });
  assert.deepEqual(selfCheckBoundFields(selfCheckBoundMs([])), { bound_ms: 15 * MIN, bound_basis: "floor", bound_samples: 0 });
});

test("W1-T15529 criterion 1: the bound reads the whole ledger history, and an unreadable history keeps the floor and says why", () => {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t15529-bound-`));
  writeFileSync(join(stateDir, "ledger.ndjson"), [check("fix.self_check", "clear", 20 * MIN), check("run.start", "x", 1),
    check("implement.self_check", "uncleared", 12 * MIN)].map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.deepEqual(readSelfCheckBound(stateDir), { boundMs: 40 * MIN, basis: "measured", samples: 2, p99Ms: 20 * MIN });
  const empty = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t15529-empty-`));
  assert.deepEqual(readSelfCheckBound(empty), { boundMs: 15 * MIN, basis: "floor", samples: 0 });
  // A partial corpus is never a measure.
  const partial = readSelfCheckBound(stateDir, () => ({ ok: false, unread: ["ledger.1.ndjson.gz"], rows: [] }));
  assert.deepEqual(partial, { boundMs: 15 * MIN, basis: "unreadable", samples: 0,
    reason: "self-check history unreadable: ledger.1.ndjson.gz" });
  const threw = readSelfCheckBound(stateDir, () => { throw new Error("EACCES: ledger.ndjson"); });
  assert.deepEqual(threw, { boundMs: 15 * MIN, basis: "unreadable", samples: 0, reason: "EACCES: ledger.ndjson" });
  assert.deepEqual(selfCheckBoundFields(threw),
    { bound_ms: 15 * MIN, bound_basis: "unreadable", bound_samples: 0, bound_reason: "EACCES: ledger.ndjson" });
});

test("W1-T15529 criterion 2: another turn while the uncleared count falls below the previous check's, none once it stops", () => {
  const uncleared = (n: number) => ({ state: "uncleared" as const, unclearedIndices: Array.from({ length: n }, (_, i) => i + 1) });
  assert.equal(selfCheckStalled(uncleared(4), Number.POSITIVE_INFINITY), false, "the first uncleared check always earns a turn");
  assert.equal(selfCheckStalled(uncleared(2), 3), false, "falling: another turn");
  assert.equal(selfCheckStalled(uncleared(3), 3), true, "flat: stop");
  assert.equal(selfCheckStalled(uncleared(4), 3), true, "rising: stop");
  assert.equal(selfCheckStalled({ state: "clear", unclearedIndices: [] }, 1), false, "a clear check is not a stall");
});
