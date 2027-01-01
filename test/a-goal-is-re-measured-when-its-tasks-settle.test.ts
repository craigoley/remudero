import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { GOAL_REMEASUREMENT_CADENCE_MS, loadGoals, measureGoal, remeasureSettledGoals, withGoalRemeasurement, type GoalRecord } from "../src/lib/goals.js";
import { fixedClock, systemClock } from "../src/lib/clock.js";
import { buildGather, renderGather } from "../src/lib/retro.js";
import { parseTasksFromYaml, type Task } from "../src/lib/plan.js";
import { writeLedger } from "./helpers/ledger-fixture.js";
import { deriveAnalyticsSnapshot, deriveAnalyticsSnapshotFromCheckpointedLedger, buildAnalyticsRoute } from "../src/lib/analytics-route.js";
import { daemonCommand } from "../src/run-task.js";
import { buildBatchedGithub } from "../src/lib/status.js";

test("the daemon measures settled goals after its existing sweep and retains one durable observation", async () => {
  const home = mkdtempSync(join(tmpdir(), "rmd-goal-daemon-wiring-"));
  const root = join(home, "Remudero");
  const previousHome = process.env.HOME;
  const nowMs = systemClock.now();
  const at = fixedClock(nowMs).iso();
  const openedAt = fixedClock(nowMs - 300000).iso();
  const order: string[] = [];
  try {
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
    mkdirSync(join(root, "plan", "goals.d"), { recursive: true });
    writeFileSync(join(root, "plan", "goals.d", "G-flow.yaml"), stringify({ ...goal, tasks: ["W1-T1"] }));
    const planPath = join(home, "tasks.yaml");
    writeFileSync(planPath, stringify([{ id: "W1-T1", title: "goal fixture", repo: "remudero", depends_on: [], type: "implement",
      verify: "auto", risk: "low", status: "queued", attempts: 0, files: ["src/a.ts"], acceptance: [{ claim: "fixture", proof: "unit test: fixture" }] }]));
    writeLedger([{ step: "pr.opened", pr_url: "https://example.invalid/pull/1", ts: openedAt },
      { step: "verdict.merged", pr_url: "https://example.invalid/pull/1", ts: at }], { dir: join(root, "state") });
    process.env.HOME = home;
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      repoRoot: root,
      githubFactory: (owner, repo) => buildBatchedGithub(owner, repo, { exec: args => args[1]?.includes("state=closed") && args[1]?.includes("page=1")
        ? JSON.stringify([{ number: 1, state: "closed", merged: true, updated_at: at, head: { ref: "run-W1-T1-1", sha: "head" },
          body: "Remudero-Task: W1-T1", title: "fixture", html_url: "https://github.com/craigoley/remudero/pull/1" }]) : "[]" }),
      buildSweepHook: () => async () => { order.push("sweep"); },
      buildSweepLightHook: () => async () => {},
      wireSweepWake: () => ({ sleep: async () => "timeout" as const, acknowledge: () => {}, close: () => {} }),
      runDaemon: async (_plan, wired) => {
        await wired.refreshMerged?.();
        await wired.sweep?.();
        const first = JSON.parse(readFileSync(join(root, "state", "goal-remeasurements.json"), "utf8"));
        assert.deepEqual(order, ["sweep"]);
        assert.equal(first["G-flow"].step, "goal.moved");
        assert.equal(first["G-flow"].value, 5);
        await wired.sweep?.();
        assert.deepEqual(JSON.parse(readFileSync(join(root, "state", "goal-remeasurements.json"), "utf8")), first);
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

const clock = fixedClock(Date.parse("2026-10-02T12:00:00Z"));
const goal: GoalRecord = { id: "G-flow", symptom: "PRs wait", measurement: "pr-flow-minutes", direction: "decrease",
  baseline: { value: 10, observedAt: "2026-10-01T12:00:00Z", source: "positive-control" }, tasks: ["W1-T1", "W1-T2"] };
const tasks = goal.tasks.map((id) => ({ id } as Task));
const rows = [
  { step: "pr.opened", pr_url: "https://example.invalid/pull/1", ts: "2026-10-02T10:00:00Z" },
  { step: "verdict.merged", pr_url: "https://example.invalid/pull/1", ts: "2026-10-02T10:05:00Z" },
  { step: "implement.done", task_id: "W1-T1", ts: "2026-10-02T10:01:00Z", total_cost_usd: 1 },
  { step: "implement.done", task_id: "W1-T2", ts: "2026-10-02T10:02:00Z" },
];

test("W1-T4684: a goal is re-measured when its last task settles", async () => {
  const fixture = writeLedger(rows);
  const emitted: unknown[] = [];
  const input = { repoRoot: fixture.dir, stateDir: fixture.dir, tasks, goals: [goal], clock, log: (step: string, fields: unknown) => emitted.push({ step, fields }) };
  try {
    assert.deepEqual(await remeasureSettledGoals({ ...input, settled: (id) => id === "W1-T1" }), []);
    assert.deepEqual(await remeasureSettledGoals({ ...input, settled: () => undefined }), []);
    const settled = await remeasureSettledGoals({ ...input, settled: () => true });
    assert.equal(settled[0]!.step, "goal.moved");
    assert.equal(settled[0]!.value, 5);
    assert.equal(settled[0]!.baseline, 10);
    assert.equal(settled[0]!.pricedUsd, 1);
    assert.equal(settled[0]!.unpricedRows, 1);
    assert.equal(settled[0]!.costComplete, false);
    assert.deepEqual(await remeasureSettledGoals({ ...input, settled: () => true }), [], "same task set is measured once");
    assert.equal(emitted.length, 1);
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});

test("W1-T4684: an unmoved goal is handed to the retro", async () => {
  const fixture = writeLedger(rows);
  const ledger: Record<string, unknown>[] = [];
  try {
    await remeasureSettledGoals({ repoRoot: fixture.dir, stateDir: fixture.dir, tasks, goals: [{ ...goal, direction: "increase" }], rows,
      clock, settled: () => true, log: (step, fields) => ledger.push({ ...fields, step }) });
    const gather = buildGather({ ledgerNdjson: ledger.map((row) => JSON.stringify(row)).join("\n"), learningsMd: "" });
    assert.equal(gather.unmovedGoals!.length, 1);
    assert.match(renderGather(gather), /G-flow: 10 -> 5/);
    assert.match(renderGather(gather), /governed plan/);
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});

test("W1-T20522 criterion 1: unmeasured and unmoved goal rows render distinct explanations", async () => {
  const fixture = writeLedger(rows);
  const ledger: Record<string, unknown>[] = [];
  const input = { repoRoot: fixture.dir, stateDir: fixture.dir, tasks, clock, settled: () => true,
    log: (step: string, fields: Record<string, unknown>) => ledger.push({ ...fields, step }) };
  try {
    await remeasureSettledGoals({ ...input, goals: [{ ...goal, id: "G-unmoved", direction: "increase" }], rows });
    await remeasureSettledGoals({ ...input, goals: [{ ...goal, id: "G-empty" }], rows: [] });
    await remeasureSettledGoals({ ...input, goals: [{ ...goal, id: "G-bounded" }], maxRows: 1 });
    const gather = buildGather({ ledgerNdjson: ledger.map((row) => JSON.stringify(row)).join("\n"), learningsMd: "" });
    assert.equal(gather.unmovedGoals!.length, 3);
    const rendered = renderGather(gather);
    const unmoved = rendered.split("\n").find((line) => line.startsWith("- G-unmoved:"))!;
    assert.match(unmoved, /10 -> 5/);
    assert.match(unmoved, /Propose a lower priority or another remedy through plan review/);
    for (const [id, reason] of [["G-empty", "no-valid-measurement-sample"], ["G-bounded", "retention-budget"]] as const) {
      const line = rendered.split("\n").find((line) => line.startsWith(`- ${id}:`))!;
      assert.match(line, /Unmeasured:/);
      assert.ok(line.includes(reason));
      assert.doesNotMatch(line, /lower priority|another remedy/);
      assert.match(line, /this observation is not causal attribution/);
    }
    assert.doesNotMatch(rendered, /No pending goal observations/);
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});

test("W1-T20522 criterion 2: an empty goals section says there are no pending observations", () => {
  const gather = buildGather({ ledgerNdjson: "", learningsMd: "" });
  for (const unmovedGoals of [gather.unmovedGoals, undefined]) {
    const section = renderGather({ ...gather, unmovedGoals }).split("## Goals ")[1]!.split("\n## ")[0]!;
    assert.match(section, /\nNo pending goal observations \(goal\.unmoved or goal\.unmeasured\) in this gather\.\n/);
    assert.doesNotMatch(section, /Propose a lower priority/);
  }
});

test("settled goals are revisited daily so a measured improvement cannot hide a later regression", async () => {
  const fixture = writeLedger([]);
  const events: string[] = [];
  const input = { repoRoot: fixture.dir, stateDir: fixture.dir, tasks, goals: [goal], rows,
    settled: () => true, log: (step: string) => events.push(step) };
  try {
    assert.equal((await remeasureSettledGoals({ ...input, clock }))[0]!.step, "goal.moved");
    assert.deepEqual(await remeasureSettledGoals({ ...input, clock: fixedClock(clock.now() + GOAL_REMEASUREMENT_CADENCE_MS - 1) }), []);
    const regressionRows = rows.map((row) => row.step === "verdict.merged" ? { ...row, ts: "2026-10-02T10:30:00Z" } : row);
    const later = fixedClock(clock.now() + GOAL_REMEASUREMENT_CADENCE_MS);
    assert.equal((await remeasureSettledGoals({ ...input, rows: regressionRows, clock: later }))[0]!.step, "goal.unmoved");
    assert.deepEqual(await remeasureSettledGoals({ ...input, rows: regressionRows, clock: later }), []);
    assert.equal((await remeasureSettledGoals({ ...input, rows: [], clock: fixedClock(later.now() + GOAL_REMEASUREMENT_CADENCE_MS) }))[0]!.step, "goal.unmeasured");
    assert.deepEqual(events, ["goal.moved", "goal.unmoved", "goal.unmeasured"]);
    assert.equal(JSON.parse(readFileSync(join(fixture.dir, "goal-remeasurements.json"), "utf8"))[goal.id].step, "goal.unmeasured");
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});

test("goal measurement commands are typed ledger queries with positive controls", () => {
  assert.equal(measureGoal("pr-flow-minutes", []), null);
  assert.equal(measureGoal("pr-flow-minutes", [...rows, { step: "pr.opened", pr_url: "x", ts: "2026-10-02T10:00:00Z" }, { step: "verdict.merged", pr_url: "x", ts: "2026-10-02T10:15:00Z" }]), 10);
  assert.equal(measureGoal("ci-friction-minutes", []), null);
  assert.equal(measureGoal("ci-friction-minutes", [{ step: "ci-friction.scorecard", priced: [{ minutes: "unknown" }] }]), null);
  assert.equal(measureGoal("ci-friction-minutes", [{ step: "ci-friction.scorecard", priced: [{ minutes: 20 }, { minutes: 5 }] }]), 25);
  assert.equal(measureGoal("terminal-missing-percent", []), null);
  assert.equal(measureGoal("terminal-missing-percent", [{ step: "worker.assignment", worker_assignment: { id: "a" } }, { step: "worker.assignment", worker_assignment: { id: "b" } }, { step: "implement.done", selection_assignment_id: "a" }]), 50);
});

test("a malformed or future goal checkpoint cannot indefinitely defer a settled goal measurement", async () => {
  const fixture = writeLedger([]);
  const input = { repoRoot: fixture.dir, stateDir: fixture.dir, tasks, goals: [goal], rows, clock,
    settled: () => true, log: () => {} };
  const path = join(fixture.dir, "goal-remeasurements.json");
  try {
    assert.equal((await remeasureSettledGoals(input))[0]!.step, "goal.moved");
    for (const ts of ["malformed", fixedClock(clock.now() + GOAL_REMEASUREMENT_CADENCE_MS).iso()]) {
      const checkpoint = JSON.parse(readFileSync(path, "utf8"));
      checkpoint[goal.id].ts = ts;
      writeFileSync(path, JSON.stringify(checkpoint));
      assert.deepEqual(await remeasureSettledGoals({ ...input, settled: () => false }), [],
        "bad metadata never makes unsettled work eligible");
      const observations = await remeasureSettledGoals({ ...input, rows: [] });
      assert.equal(observations[0]!.step, "goal.unmeasured", "missing evidence replaces the stale success claim");
      assert.equal(JSON.parse(readFileSync(path, "utf8"))[goal.id].ts, clock.iso());
    }
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});

test("goals load from their own records and the task parser retains goal membership", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-goal-records-"));
  try {
    assert.deepEqual(loadGoals(root), []);
    mkdirSync(join(root, "plan", "goals.d"), { recursive: true });
    const path = join(root, "plan", "goals.d", "G-flow.yaml");
    writeFileSync(path, stringify(goal));
    assert.deepEqual(loadGoals(root), [goal]);
    writeFileSync(path, stringify({ ...goal, measurement: "rm -rf" }));
    assert.throws(() => loadGoals(root), /invalid goal record/);
    const task = parseTasksFromYaml(stringify([{ id: "W1-T1", repo: "remudero", title: "control", type: "implement", goal: "G-flow" }]), "fixture")[0]!;
    assert.equal(task.goal, "G-flow");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a missing measurement stays unmeasured and a wrapper failure never turns a successful sweep red", async () => {
  const fixture = writeLedger([]);
  const logs: string[] = [];
  try {
    const observation = await remeasureSettledGoals({ repoRoot: fixture.dir, stateDir: fixture.dir, tasks, goals: [goal], rows: [], clock,
      settled: () => true, log: (step) => logs.push(step) });
    assert.equal(observation[0]!.step, "goal.unmeasured");
    assert.equal(observation[0]!.value, null);
    const sweep = withGoalRemeasurement(async () => "successful", async () => { throw new Error("measurement failed"); }, (step) => logs.push(step));
    assert.equal(await sweep(), "successful");
    assert.ok(logs.includes("goal.remeasurement_failed"));
    assert.equal(await withGoalRemeasurement(async () => 1, async () => 2, () => {} )(), 1);
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});

test("measurement order and duplicate merge receipts cannot change the PR sample", () => {
  assert.equal(measureGoal("pr-flow-minutes", [rows[1]!, rows[1]!, rows[0]!]), 5);
  const assignment = { step: "worker.assignment", worker_assignment: { id: "a" } };
  assert.equal(measureGoal("terminal-missing-percent", [assignment, { step: "routing.decision", selection_assignment_id: "a" }]), 100);
});

test("incomplete and bounded sources stay unmeasured, and a later measurement can retry", async () => {
  const fixture = writeLedger(rows);
  const input = { repoRoot: fixture.dir, stateDir: fixture.dir, tasks, goals: [goal], clock, settled: () => true, log: () => {} };
  try {
    const bounded = await remeasureSettledGoals({ ...input, maxRows: 1 });
    assert.equal(bounded[0]!.step, "goal.unmeasured");
    assert.equal(bounded[0]!.reason, "retention-budget");
    assert.equal(bounded[0]!.costComplete, false);
    assert.deepEqual(await remeasureSettledGoals(input), [], "unmeasured retries are paced");
    const retry = await remeasureSettledGoals({ ...input, clock: fixedClock(clock.now() + 86_400_001) });
    assert.equal(retry[0]!.step, "goal.moved");
    appendFileSync(join(fixture.dir, "ledger.ndjson"), '{bad}\n');
    const malformed = await remeasureSettledGoals({ ...input, goals: [{ ...goal, baseline: { ...goal.baseline, value: 20 } }] });
    assert.equal(malformed[0]!.step, "goal.unmeasured");
    assert.match(malformed[0]!.reason!, /malformed-row/);
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});

test("goal projection and checkpoint resume retain only validated latest receipts", async () => {
  const fixture = writeLedger(rows);
  const emitted: Record<string, unknown>[] = [];
  try {
    await remeasureSettledGoals({ repoRoot: fixture.dir, stateDir: fixture.dir, tasks, goals: [goal], rows, clock, settled: () => true,
      log: (step, fields) => emitted.push({ ...fields, step }) });
    fixture.append(emitted);
    const first = await deriveAnalyticsSnapshotFromCheckpointedLedger(fixture.dir, clock);
    assert.equal(first.snapshot.goalObservations![0]!.value, 5);
    const legacy = structuredClone(first.checkpoint);
    delete legacy.state.goalAccountingVersion;
    delete legacy.state.goalObservations;
    const rescanned = await deriveAnalyticsSnapshotFromCheckpointedLedger(fixture.dir, clock, undefined, legacy);
    assert.equal(rescanned.snapshot.goalObservations!.length, 1);
    const resumed = await deriveAnalyticsSnapshotFromCheckpointedLedger(fixture.dir, clock, undefined, rescanned.checkpoint);
    assert.equal(resumed.snapshot.goalObservations!.length, 1);
    const invalid = { ...emitted[0], goal_id: "G-forged", value: "free text", secret: "no" };
    assert.equal(deriveAnalyticsSnapshot([invalid], clock.iso()).goalObservations!.length, 0);
    let body = "";
    const route = buildAnalyticsRoute({ currentSnapshot: () => resumed.snapshot });
    await route.handler({ url: "/v1/analytics?projectionVersion=goals-v1" } as never, { writeHead: () => {}, end: (s: string) => { body = s; } } as never, { params: {} });
    assert.equal(JSON.parse(body).goals[0].costBasis, "produced-ledger-receipts");
    assert.equal(JSON.parse(body).version, "goals-v1");
    const gather = buildGather({ ledgerNdjson: [{ ...emitted[0], step: "goal.unmoved" }, emitted[0]].map(r => JSON.stringify(r)).join("\n"), learningsMd: "" });
    assert.equal(gather.unmovedGoals!.length, 0, "a later moved receipt clears the retro candidate");
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});


test("future goal receipts cannot establish movement or complete cost", async () => {
  const fixture = writeLedger([...rows, { ...rows[1], ts: "2026-10-03T12:00:00Z" }]);
  try {
    const output = await remeasureSettledGoals({ repoRoot: fixture.dir, stateDir: fixture.dir, tasks, goals: [goal],
      clock, settled: () => true, log: () => {} });
    assert.equal(output[0]!.step, "goal.unmeasured");
    assert.equal(output[0]!.value, null);
    assert.match(output[0]!.reason!, /future-timestamp/);
    assert.equal(output[0]!.costComplete, false);
  } finally { rmSync(fixture.dir, { recursive: true, force: true }); }
});
