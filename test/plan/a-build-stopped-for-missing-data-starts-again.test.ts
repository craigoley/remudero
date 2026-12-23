/**
 * A build stopped for missing data starts again on new evidence, and a report that needs no data is no such stop.
 * The rows are shaped as `endIfDataUnreachable` and the daemon write them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseExternalDataUnreachable } from "#src/lib/block-reason.js";
import { INDEPENDENT_BLOCK_BASE_BACKOFF_MS, buildLedgerIndex, independentFailureLatch } from "#src/lib/status.js";

const TASK = "W1-T990714";
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const HOUR = INDEPENDENT_BLOCK_BASE_BACKOFF_MS;
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();

/** One run that stopped for missing data, and the block the daemon writes for it. */
function stoppedRun(run: string, offsetMs = 0, verdict = "blocked_external_data"): Record<string, unknown>[] {
  return [
    { ts: at(offsetMs - 2000), task_id: TASK, run_id: run, step: "run.start" },
    { ts: at(offsetMs - 1000), task_id: TASK, run_id: run, step: "verdict", verdict, reason: "external-data-unreachable",
      pre_dispatch_contract_revision: "revision-1" },
    { ts: at(offsetMs), task_id: TASK, task: TASK, run_id: run, step: "dispatch.blocked_independent", verdict },
  ];
}
const mergeAt = (offsetMs: number) =>
  ({ ts: at(offsetMs), task_id: "W1-T990001", step: "verdict.merged", pr_url: "https://github.com/o/r/pull/1" });

function latch(rows: Record<string, unknown>[], indexed: boolean, nowOffsetMs: number, revision = "revision-1") {
  return independentFailureLatch(rows, TASK, indexed ? buildLedgerIndex(rows) : undefined, T0 + nowOffsetMs, undefined, revision);
}

test("a build stopped for missing data starts again after its wait once main moved or its record changed", () => {
  for (const indexed of [false, true]) {
    const merged = latch([...stoppedRun("r1"), mergeAt(HOUR / 2)], indexed, HOUR);
    assert.equal(merged.blocked, false);
    assert.equal(merged.release?.evidence, "main_moved");
    assert.equal(merged.release?.blockingRunId, "r1");
    const revised = latch(stoppedRun("r1"), indexed, HOUR, "revision-2");
    assert.equal(revised.blocked, false);
    assert.equal(revised.release?.evidence, "contract_revised");
  }
});

test("a build stopped for missing data stays stopped without new evidence, and waits longer after each stop", () => {
  for (const indexed of [false, true]) {
    assert.equal(latch(stoppedRun("r1"), indexed, 100 * HOUR).blocked, true, "no merge and the same record");
    assert.equal(latch([mergeAt(-HOUR), ...stoppedRun("r1")], indexed, 100 * HOUR).blocked, true, "a merge before the stop is no news");
    const early = latch([...stoppedRun("r1"), mergeAt(1000)], indexed, HOUR - 1);
    assert.equal(early.blocked, true);
    assert.equal(early.retryAtMs, T0 + HOUR, "the daemon can wake for it");
    const twice = [...stoppedRun("r1"), mergeAt(1000), ...stoppedRun("r2", 2 * HOUR), mergeAt(2 * HOUR + 1000)];
    assert.equal(latch(twice, indexed, 4 * HOUR - 1).blocked, true, "the second stop waits twice as long");
    assert.equal(latch(twice, indexed, 4 * HOUR).blocked, false);
  }
});

test("every other verdict keeps its own rule", () => {
  for (const verdict of ["blocked_budget", "blocked_something_new"]) {
    assert.equal(latch([...stoppedRun("r1", 0, verdict), mergeAt(1000)], false, 100 * HOUR, "revision-2").blocked, true, verdict);
  }
});

test("a report that says no data is needed names no fetch command", () => {
  const parse = (value: string) => parseExternalDataUnreachable(`REPORT\nEXTERNAL_DATA_UNREACHABLE: ${value}\n`);
  for (const value of [
    "not applicable (no external data needed)", "Not applicable", "`not applicable`", "N/A", "n/a - docs only", "none", "None.",
    "nothing", "not needed", "no external data needed", "",
  ]) assert.equal(parse(value), undefined, value);
  for (const command of [
    "curl -fsSL https://agency.example/readings.csv -o data/stations.csv", "git fetch origin", "nonesuch-fetch --all",
    "none-such/fetch.sh", "for id in 1 2; do curl \"https://api.example/$id\" || break; done",
  ]) assert.deepEqual(parse(command), { fetchCommand: command });
});
