// The daily Field Trials pass runs in a container of its own, where no CPU row of the daemon sees it. Its own outcome row says
// what it cost.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordFieldTrialsRefresh, type RefreshStep } from "#src/lib/field-trials-refresh.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOW = "2026-10-28T04:20:00.000Z";

test("W1-T19204: a refresh that took a snapshot records its CPU and time, and one that only records a failure does not", (t) => {
  const dir = makeTempDir("field-trials-cpu");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outDir = join(dir, "field-trials"), ledgerPath = join(dir, "ledger.ndjson");
  mkdirSync(outDir);
  writeFileSync(ledgerPath, "");
  const pass = (ok: boolean): Record<string, unknown> => {
    const steps: RefreshStep[] = [{ name: "routing-review", state: "ok", exitCode: 0 }, { name: "case-files", state: "ok", exitCode: 0 },
      { name: "snapshot", state: ok ? "ok" : "failed", exitCode: ok ? 0 : 9 }];
    recordFieldTrialsRefresh({ outDir, ledgerPath, asOf: NOW, scriptBlob: "a".repeat(40), steps, snapshotAsOf: ok ? NOW : null,
      issues: { create: () => "", listOpen: () => [], closeWithComment: () => {} } });
    return JSON.parse(readFileSync(ledgerPath, "utf8").trim().split("\n").at(-1)!) as Record<string, unknown>;
  };
  const before = process.cpuUsage();
  const row = pass(true);
  const after = process.cpuUsage(), cost = Number(row.cpuMs);
  assert.ok(cost >= (before.user + before.system) / 1_000 && cost <= (after.user + after.system) / 1_000, `${cost} ms is this process's own CPU`);
  assert.ok(row.descendantCpuMs === null || Number(row.descendantCpuMs) >= 0);
  assert.ok(Number(row.elapsedMs) > 0);
  // The next pass reads this file, and what a pass cost is no part of it.
  assert.ok(!("cpuMs" in (JSON.parse(readFileSync(join(outDir, "field-trials-refresh-v1.json"), "utf8")) as object)));
  assert.ok(!("cpuMs" in pass(false)));
});
