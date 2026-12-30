import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { doctorCommand, type DoctorDeps } from "#src/lib/report-commands.js";
import { exitCodeFor, judgeDispatchStall } from "#src/lib/doctor.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const queued = `- id: W1-T1
  title: queued work
  repo: remudero
  type: implement
  verify: auto
  status: queued
  depends_on: []
  attempts: 0
`;

async function inspect(repoRoot: string, extra: Partial<DoctorDeps> = {}) {
  const printed: string[] = [];
  const rc = await doctorCommand(["--json"], {
    repoRoot,
    nowMs: Date.parse("2026-01-02T00:00:00Z"),
    loadConfig: () => ({ root: join(repoRoot, "instance"), claudeBin: "/bin/true" }),
    readLedgerLines: () => [
      { step: "run.start", type: "implement", task_id: "W1-T2", run_id: "old-1", ts: "2026-01-01T00:00:00Z" },
      { step: "run.start", type: "implement", task_id: "W1-T3", run_id: "old-2", ts: "2026-01-01T00:01:00Z" },
    ],
    readMemInfo: () => ({}),
    readWorkerProcesses: () => ({ count: 0, processes: [] }),
    readDiskFreeBytes: () => undefined,
    readDiskTotalBytes: () => undefined,
    out: (line) => printed.push(line),
    ...extra,
  });
  const report = JSON.parse(printed.join("\n"));
  assert.equal(rc, exitCodeFor(report.worst));
  assert.ok(report.checks.length > 10, "the full report survives plan read failures");
  return report.checks.find((check: { name: string }) => check.name === "dispatch-stall");
}

test("doctorCommand counts eligible queued work from the local plan through real CLI wiring", async (t) => {
  const { dir } = ownedFixtureDir(t, "doctor-local-plan");
  mkdirSync(join(dir, "plan"));
  writeFileSync(join(dir, "plan/tasks.yaml"), queued);
  const check = await inspect(dir);
  assert.match(check.measured, /^1 eligible,/);
  assert.equal(check.verdict, "FAIL");
  assert.match(check.measured, /nothing dispatched in/);
});

test("doctorCommand reports unreadable plan UNKNOWN and readable empty plan zero", async (t) => {
  const { dir } = ownedFixtureDir(t, "doctor-unknown-plan");
  mkdirSync(join(dir, "plan"));
  const absent = await inspect(dir);
  assert.equal(absent.verdict, "WARN");
  assert.match(absent.measured, /eligible pool UNKNOWN.*ENOENT/);
  assert.doesNotMatch(absent.measured, /0 eligible/);
  assert.match(absent.detail, /empty queue/);
  for (const [malformed, reason] of [["[unclosed", /flow sequence/i], [queued + queued, /duplicate task id 'W1-T1'/]] as const) {
    writeFileSync(join(dir, "plan/tasks.yaml"), malformed);
    const check = await inspect(dir);
    assert.equal(check.verdict, "WARN");
    assert.match(check.measured, /eligible pool UNKNOWN — plan\/tasks.yaml:/);
    assert.match(check.measured, reason);
    assert.doesNotMatch(check.measured, /0 eligible/);
  }
  writeFileSync(join(dir, "plan/tasks.yaml"), "[]\n");
  const empty = await inspect(dir);
  assert.equal(empty.verdict, "OK");
  assert.equal(empty.measured, "0 eligible candidate(s)");
  const injected = await inspect(dir, { loadPlan: () => undefined });
  assert.equal(injected.verdict, "WARN");
  assert.match(injected.measured, /eligible pool UNKNOWN.*unreadable/);
  const thrown = await inspect(dir, { loadPlan: () => { throw new Error("reader failed"); } });
  assert.equal(thrown.verdict, "WARN");
  assert.match(thrown.measured, /eligible pool UNKNOWN.*reader failed/);
});

test("judgeDispatchStall preserves unknown pools deterministically whatever the count", () => {
  for (const count of [0, 1, 5]) {
    const check = judgeDispatchStall(count, 100, 1, "observed", "plan unavailable");
    assert.equal(check.verdict, "WARN");
    assert.equal(check.measured, "eligible pool UNKNOWN — plan unavailable");
    assert.equal(JSON.stringify(check), JSON.stringify(judgeDispatchStall(count, 100, 1, "observed", "plan unavailable")));
  }
});
