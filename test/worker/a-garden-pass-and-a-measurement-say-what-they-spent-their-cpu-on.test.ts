/**
 * One garden pass and one measurement child in three write the CPU row that run children write.
 *
 * OBSERVED 2026-12-26 on core: garden passes and the measurement child used about 0.4 of the container's 5.8 cores, a
 * garden pass a median 45 s of its own CPU, and no row said on what.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { MEASUREMENT_CADENCE_CHILD_CONFIG_ENV } from "#src/lib/measurement-cadence.js";
import { parseLogRequest } from "#src/lib/log-request.js";
import { BACKGROUND_CHILD_CPU_ONE_IN, profilesBackgroundChild as picked, RUN_CHILD_CPU_STEP } from "#src/lib/run-child-cpu.js";
import { readLedgerLines } from "#src/lib/status.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { sampledMeasurement } from "#src/measurement-cadence-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { gardenCommand } from "#test/helpers/run-task-test.js";

const runIds = Array.from({ length: 3_000 }, (_, i) => `measurement-${i}`);

/** Keeps the thread busy under a name of its own. */
function burnCpu(ms: number): void {
  for (const end = performance.now() + ms; performance.now() < end;) Math.sqrt(end);
}

test("a measurement child that is picked names the functions that used its CPU", { timeout: 60_000 }, async (t) => {
  const root = ownedFixtureDir(t, "measurement-cpu").dir;
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "ledger.ndjson"), "");
  const env = { [MEASUREMENT_CADENCE_CHILD_CONFIG_ENV]: JSON.stringify({ claudeBin: "/bin/true", root }) };
  const measure = (runId: string) => withLiveWritesAllowed(() => sampledMeasurement(runId, async () => { burnCpu(400); return 7; }, env));
  const cpuRows = () => readLedgerLines(join(root, "state", "ledger.ndjson")).filter((row) => row.step === RUN_CHILD_CPU_STEP);
  assert.equal(await measure(runIds.find((id) => !picked(id))!), 7);
  assert.deepEqual(cpuRows(), []);
  const runId = runIds.find(picked)!;
  assert.equal(await measure(runId), 7, "the run's own answer is returned");
  const [row] = cpuRows();
  assert.deepEqual([row?.run_id, row?.task_id, row?.kind, row?.profile_failed], [runId, "DAEMON", "measurement", undefined]);
  assert.ok((row!.top_inclusive as Array<{ function: string }>).some((frame) => frame.function === "burnCpu"), JSON.stringify(row));
  const share = runIds.filter(picked).length / runIds.length;
  assert.ok(Math.abs(share - 1 / BACKGROUND_CHILD_CPU_ONE_IN) < 0.04, `picked ${share}`);
});

test("a garden pass that is picked writes its CPU row under its own garden's name", { timeout: 60_000 }, async (t) => {
  const root = ownedFixtureDir(t, "garden-cpu").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(root, ".config", "remudero"), { recursive: true });
  writeFileSync(join(root, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }), { mode: 0o600 });
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const cpuRows = () => readLedgerLines(join(root, "state", "ledger.ndjson")).filter((row) => row.step === RUN_CHILD_CPU_STEP);
  // The run id holds the time, so which passes are picked is not up to the test, and a pass with nothing due writes no
  // other row: it runs passes until one has reported and another has not.
  let passes = 0;
  while (passes < 100 && (passes === 0 || cpuRows().length === 0 || cpuRows().length === passes)) {
    assert.equal(await withLiveWritesAllowed(() => gardenCommand(["run", "evidence-coverage"])), 0);
    passes++;
  }
  const rows = cpuRows();
  assert.ok(rows.length > 0 && rows.length < passes, `${rows.length} of ${passes} passes reported`);
  for (const row of rows) {
    assert.deepEqual([row.kind, row.task_id], ["garden evidence-coverage", "DAEMON"]);
    assert.match(String(row.run_id), /^GARDEN-evidence-coverage-\d+$/);
    assert.ok(picked(String(row.run_id)));
  }
});

test("a log request can ask for one kind of child alone", async (t) => {
  const at = "2026-12-20T03:00:00.000Z";
  const row = (kind: string, name: string, ms: number) => ({ step: RUN_CHILD_CPU_STEP, ts: at, kind, wall_ms: ms, cpu_ms: ms, children_cpu_ms: 0, profiled_ms: ms, busy_ms: ms,
    gc_ms: 0, native_ms: 0, unread_ms: 0, top_callers: [{ function: name, module: "src/lib/plan.ts", self_ms: ms }], top_inclusive: [], gc_callers: [] });
  const { dir } = writeLedger([row("build", "loadPlan", 9_000), row("measurement", "replayLineage", 4_000)], { scope: t });
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "run_child_cpu", since: "2026-12-20T00:00:00.000Z", where: { kind: "measurement" } }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  const [answer] = await answerLogRequests(dir, [parsed.request]);
  assert.deepEqual(answer!.tables[0]!.rows, [["measurement", "1", "4.0", "4.0", "0.0"]]);
  assert.deepEqual(answer!.tables.find((table) => table.title.startsWith("Functions by CPU"))!.rows.map((cells) => cells[1]), ["replayLineage"]);
});
