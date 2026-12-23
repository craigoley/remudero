import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CENSUS_COUNTS_STEP_JOB, createPreflightStepLog } from "#src/lib/ci-parity.js";
import { fixedClock } from "#src/lib/clock.js";
import { typecheckStep, type PreflightSpawn } from "#src/lib/commit-message.js";
import { observeSynchronousPreflightPhase } from "#src/lib/preflight-phase-progress.js";
import { deriveLightGate, gateProgress, preopenGateLedgerFields, readPreflightStepLog, runPreopenGate, type GateRun, type PreflightStepRecord } from "#src/lib/preopen-gate.js";
import { acquireTestSlot } from "#src/lib/test-slot.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 ** 2;
const green: PreflightSpawn = () => ({ status: 0, stdout: "", stderr: "" });
function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w17901-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const read = (path: string): PreflightStepRecord[] => {
  const log = readPreflightStepLog(path);
  assert.ok(Array.isArray(log), JSON.stringify(log));
  return log;
};
const row = async (run: GateRun, endedAt = 0) => preopenGateLedgerFields(await runPreopenGate("/nowhere", {
  clock: fixedClock(endedAt), runGate: async () => run, runPushGate: async () => ({ kind: "skipped", reason: "fixture" }), scanProcfsWrites: () => [],
}));

test("W1-T17901 criterion 1: a gate cut off while its typecheck waits for memory says so, with how long and for how much", async (t) => {
  const dir = scratch(t), path = join(dir, "steps.ndjson"), log = createPreflightStepLog(path);
  const seen: PreflightStepRecord[][] = [];
  log.plan(["default", "fast"], ["claims"]);
  const tree = join(dir, "tree"), slots = join(dir, "slots");
  mkdirSync(join(tree, ".git"), { recursive: true });
  mkdirSync(slots);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"));
  writeFileSync(join(tree, "tsconfig.json"), "{}");
  const holder = acquireTestSlot("suite", { dir: slots, slots: 1, memoryBytes: 1024 * MIB, log: () => {} });
  t.after(() => holder.release());
  // The real typecheck step and the real admission, beside one running suite with 100 MiB free, until memory frees up.
  let headroom = 100 * MIB;
  const step = () => typecheckStep(tree, green, {
    dir: slots, log: log.slotLine, memoryHeadroom: () => headroom, sleep: () => { seen.push(read(path)); headroom = 1e12; },
  }, () => false);
  const onPhase = (event: { phase: string; event: string }) => { log.running(event.phase, event.event === "started"); };
  const result = observeSynchronousPreflightPhase("default", () => observeSynchronousPreflightPhase("typecheck", step, onPhase), onPhase);
  assert.equal(result.ok, true, result.detail);

  const waiting = seen[0]!, since = Number(waiting.at(-1)!.at);
  const cut = await row({ exitCode: null, error: "fast gate exceeded its backstop", deadlineEnforcedBy: "timeout", stepLog: waiting }, since + 5000);
  assert.deepEqual(cut.ended_in, ["default", "typecheck"]);
  assert.equal(cut.memory_waited_ms, 5000);
  const { need_mib: need, ...wait } = cut.ended_waiting_for_memory as Record<string, unknown>;
  assert.deepEqual(wait, { label: "typecheck:preflight", headroom_mib: 100, holders: 1, for_ms: 5000 });
  assert.ok(Number(need) > 1024, "the memory it waited for: its own peak and the suite's");

  const done = await row({ exitCode: 0, stepLog: read(path) });
  assert.equal(done.ended_in, undefined, "a gate that finished names no running unit");
  assert.equal(done.ended_waiting_for_memory, undefined);
  assert.equal(typeof done.memory_waited_ms, "number", "a finished gate still says how long it waited");
});

test("W1-T17901 criterion 1: a gate cut off with no wait open names its unit and no wait", () => {
  const log = [{ started: "default", at: 1 }, { memory_wait: { label: "x" }, at: 10 }, { memory_wait: null, at: 25 }, { ended: "default", at: 30 },
    { started: "fast", at: 31 }, { started: "claims", at: 32 }, { ended: "never-started", at: 33 }, { torn: "half a line" }];
  assert.deepEqual(gateProgress(log, 90), { memoryWaitedMs: 15, runningUnits: ["fast", "claims"] });
  assert.equal(gateProgress({ unreadable: "gone" }, 90), undefined, "an unreadable log is not a wait of zero");
});

test("W1-T17901 criterion 3: the new records and fields change no verdict", async () => {
  const units: PreflightStepRecord[] = [{ plan: { phases: ["default", "fast"], fast_jobs: ["claims"] } }, { phase: "default", ok: true, ms: 5 },
    { job: "claims", ok: true, ms: 5 }, { job: CENSUS_COUNTS_STEP_JOB, ok: true, ms: 5 }];
  const extra: PreflightStepRecord[] = [{ started: "default", at: 1 }, { memory_wait: { label: "x" }, at: 2 }];
  const pass = { kind: "pass" as const, durationMs: 20 };
  assert.deepEqual(deriveLightGate([...units, ...extra], pass), deriveLightGate(units, pass));
  for (const run of [{ exitCode: 0 }, { exitCode: 1, summary: { failedSteps: ["claims"] } }, { exitCode: null, error: "fast gate exceeded its backstop" }] as GateRun[]) {
    const { memory_waited_ms, ended_in, ended_waiting_for_memory, ...rest } = await row({ ...run, gateMode: "light", stepLog: [...units, ...extra] }, 9);
    assert.deepEqual([memory_waited_ms, ended_in, ended_waiting_for_memory], [7, ["default"], { label: "x", for_ms: 7 }]);
    const { memory_waited_ms: none, ...plain } = await row({ ...run, gateMode: "light", stepLog: units }, 9);
    assert.equal(none, 0);
    assert.deepEqual(rest, plain);
  }
});
