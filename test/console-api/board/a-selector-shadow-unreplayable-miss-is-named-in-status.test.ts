import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SELECTOR_SHADOW_EDGE_UNREPLAYABLE_STEP } from "#src/lib/selector-shadow-gardener.js";
import { readSelectorShadowUnreplayable, SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP } from "#src/lib/status.js";
import { buildStatusBoard, renderStatusBoardText, type StatusBoardDeps } from "#src/lib/status-board.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// W1-T15089: selector-shadow.edge_unreplayable was written and never read, so an unfiled miss named nothing to the operator.

const NOW_MS = Date.parse("2026-12-10T12:00:00.000Z");
const hoursAgo = (h: number): string => new Date(NOW_MS - h * 3_600_000).toISOString();
const unreplayable = (ts: string, reason: string): Record<string, unknown> => ({
  ts, run_id: "R1", task_id: "selector-shadow", step: SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP, reason, file: "test/a.test.ts",
});

function deps(overrides: Partial<StatusBoardDeps> = {}): StatusBoardDeps {
  return {
    queryService: () => ({ running: false, pid: null }),
    repoDir: "/nonexistent/repo/for/tests",
    now: () => NOW_MS,
    resolveOriginMainSha: () => undefined,
    isPidAlive: () => true,
    ...overrides,
  };
}

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selector-shadow-status-`));
  mkdirSync(join(dir, "state"), { recursive: true });
  return dir;
}

test("W1-T15089 criterion 0: the reader's step name is the gardener's step name", () => {
  assert.equal(SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP, SELECTOR_SHADOW_EDGE_UNREPLAYABLE_STEP);
});

test("W1-T15089 criterion 1: the status read model names an unreplayable selector-shadow miss with the reason it was not filed", () => {
  const ledger = writeLedger(
    [unreplayable(hoursAgo(1), "compare unavailable"), { ts: hoursAgo(2), step: "daemon.boot", run_id: "R" }],
    { rotations: [{ at: hoursAgo(3), gz: true, rows: [unreplayable(hoursAgo(5), "the per-pass changed-path read bound (8) was spent")] }] },
  );
  // Newest first: the live row's reason is the one named; the rotated row is counted.
  assert.deepEqual(readSelectorShadowUnreplayable(ledger.path, { nowMs: NOW_MS }), { count: 2, newestReason: "compare unavailable" });
  const model = buildStatusBoard(root(), ledger.path, deps());
  assert.deepEqual(model.selectorShadowUnreplayable, { count: 2, newestReason: "compare unavailable" });
  const text = renderStatusBoardText(model, { colourEnabled: false });
  assert.match(text, /selector shadow: 2 misses not filed in the last 7d — newest: compare unavailable/);
  // A row older than the window is never shown.
  const old = writeLedger([unreplayable(new Date(NOW_MS - 8 * 86_400_000).toISOString(), "stale")]);
  assert.equal(readSelectorShadowUnreplayable(old.path, { nowMs: NOW_MS }), undefined);
});

test("W1-T15089 criterion 2: the status read model omits the unreplayable line when no selector-shadow miss went unreplayable", () => {
  const ledger = writeLedger([{ ts: hoursAgo(1), step: "daemon.boot", run_id: "R" }]);
  assert.equal(readSelectorShadowUnreplayable(ledger.path, { nowMs: NOW_MS }), undefined);
  const model = buildStatusBoard(root(), ledger.path, deps());
  assert.equal("selectorShadowUnreplayable" in model, false);
  assert.doesNotMatch(renderStatusBoardText(model, { colourEnabled: false }), /selector shadow/);
});

test("W1-T15089 criterion 3: the selector-shadow reader files nothing and escalates nothing", () => {
  const ledger = writeLedger([unreplayable(hoursAgo(1), "compare unavailable")]);
  const before = readFileSync(ledger.path, "utf8");
  const entries = readdirSync(ledger.dir);
  readSelectorShadowUnreplayable(ledger.path, { nowMs: NOW_MS });
  buildStatusBoard(root(), ledger.path, deps());
  assert.equal(readFileSync(ledger.path, "utf8"), before, "no ledger row written");
  assert.deepEqual(readdirSync(ledger.dir), entries, "no file created beside the ledger");
});

test("W1-T15089 criterion 3b: a row with no usable reason still counts, naming that none was recorded", () => {
  const ledger = writeLedger([{ ts: hoursAgo(1), step: SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP }]);
  assert.deepEqual(readSelectorShadowUnreplayable(ledger.path, { nowMs: NOW_MS }), { count: 1, newestReason: "no reason recorded" });
  const model = buildStatusBoard(root(), ledger.path, deps({ readLedger: () => Object.assign([unreplayable(hoursAgo(1), "x")], {}) }));
  assert.match(renderStatusBoardText(model, { colourEnabled: false }), /selector shadow: 1 miss not filed in the last 7d — newest: x/);
});
