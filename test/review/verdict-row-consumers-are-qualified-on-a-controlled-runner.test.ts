import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { buildAnalyticsBreakdowns } from "#src/lib/analytics-breakdowns.js";
import { deriveAnalyticsSnapshot } from "#src/lib/analytics-route.js";
import { buildAnalyticsTimeSeries } from "#src/lib/analytics-timeseries.js";
import { benchmarkRunTerminalReceipt } from "#src/lib/benchmark-run.js";
import { cohortOutcome } from "#src/lib/config-gardener.js";
import { readBreakerStrikes } from "#src/lib/breaker-release.js";
import { dispatchRunHistory } from "#src/lib/daemon.js";
import { summarize } from "#src/lib/digest.js";
import { indexStarvationLedger } from "#src/lib/dispatch-starvation.js";
import { benchmarkEvidenceByLane } from "#src/lib/evidence-coverage-gardener.js";
import { computeGlanceSpend } from "#src/lib/glance.js";
import { measureGoal } from "#src/lib/goals.js";
import { queueDispatchRunStarts, type LedgerLine } from "#src/lib/ledger.js";
import { isMergedLedgerRow } from "#src/lib/ledger-carry.js";
import { readLedgerDayRows } from "#src/lib/ledger-day-rows.js";
import { mergedTodayCount } from "#src/lib/now-view.js";
import { inFlightTasks } from "#src/lib/queue-judge-gardener.js";
import { recentEntryFromLine } from "#src/lib/recent-projection.js";
import { noPrVerdictRowsFromLedger } from "#src/lib/refusal-amendment.js";
import { createRepoLedgerIndex } from "#src/lib/repo-ledger-index.js";
import { projectRepoTelemetry } from "#src/lib/repo-dashboard-route.js";
import { ledgerMergeTimes } from "#src/lib/remedy-effect.js";
import { gatherRuns } from "#src/lib/retro.js";
import { dispatchBreakAttempts } from "#src/lib/stall-verifier.js";
import { dispatchesWithoutNewOwnedPr } from "#src/lib/status.js";
import { liveRunSpendByTask } from "#src/lib/status-stream-publisher.js";
import { buildTaskCaseFile } from "#src/lib/task-case-file.js";
import { taskCardRuns } from "#src/lib/task-card.js";
import { runsForTask } from "#src/lib/trace.js";
import { auditMachineReleases } from "#src/lib/verify-human-release.js";
import { deriveWorkIntegrity } from "#src/lib/work-integrity.js";
import { CASH_TRIAL_ID, summarizeCashTrial, summarizeCashTrialModels } from "#src/lib/cash-trial.js";
import { settledSpansByClass } from "#src/lib/cost-anomaly.js";
import { estimateClassValues } from "#src/lib/dispatch-value.js";
import { laneCosts } from "#src/lib/fix-round-economics.js";
import { foldKnowledgeGaps } from "#src/lib/knowledge-gaps.js";
import { foldLearningOutcomes } from "#src/lib/knowledge-outcome.js";
import { ledgerLivePath, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { unionTaskActivity } from "#src/lib/machine-filing-judge.js";
import { runMeasurementCadenceReport } from "#src/lib/measurement-cadence.js";
import { taskActivity } from "#src/lib/mechanical-rulings.js";
import { endedBeforeWorkerAssignment, harnessRunErrorBeforeWorker, runErrorRunRows, workerAssignmentTracker } from "#src/lib/non-worker-verdict.js";
import type { Task } from "#src/lib/plan.js";
import { buildSkillEffectivenessReport } from "#src/lib/skill-workshop.js";
import { SKILL_ARM_EPOCH, TASK_ARM_UNIT } from "#src/lib/task-arm.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
type RuntimeClass = "needs-change" | "unaffected" | "needs-operator" | "unqualified";

const NOW = "2026-01-02T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const TASK_CLASS = "small";
const SKILL = "fixture-skill";
const REFUSED = "W1-T2";
const WORKED = "W1-T1";
const refusedTask: Task = {
  id: REFUSED, title: "fixture task", repo: "fixture", depends_on: [],
  type: "implement", verify: "auto", risk: "low", status: "queued", attempts: 0,
};
const workedTask = { ...refusedTask, id: WORKED };
const tasks = [workedTask, refusedTask];
const plan = { tasks, byId: new Map(tasks.map((task) => [task.id, task])) };
const TASK_IDS = new Set([REFUSED, WORKED]);
const TASK_FILES = new Map([...TASK_IDS].map((id) => [id, ["src/lib/example.ts"]]));

function runRows(taskId: string, at: number, worked: boolean): Row[] {
  const runId = `${taskId}-${at}`;
  const rows: Row[] = [];
  const tracker = workerAssignmentTracker();
  const add = (step: string, fields: Row = {}) => {
    rows.push({ ts: new Date(at + 1000 * rows.length).toISOString(), run_id: runId, task_id: taskId, step, ...fields });
    tracker.written(step, fields);
  };
  add("run.start", { lane: "run-task", type: "implement", repo: "example/fixture", task_class: TASK_CLASS });
  // The implement lane writes both prompt-selection rows before starting the implement worker.
  add("learnings.injected", {
    matched_ids: ["fixture-learning"], dropped: [], propensity: { "fixture-learning": 0.5 },
    content_ids: { "fixture-learning": "a".repeat(64) },
  });
  add("skills.selection", {
    task_type: "implement", approved_eligible_names: [SKILL], selected_names: [SKILL],
    withheld_names: [], arm_unit: TASK_ARM_UNIT, arm_epoch: SKILL_ARM_EPOCH,
  });
  const prUrl = "https://github.com/example/fixture/pull/1";
  if (worked) {
    add("worker.assignment", {
      worker_assignment: { id: "fixture-assignment", selected: { provider: "claude", model: "fixture-model" }, routing: { decision: { trial: CASH_TRIAL_ID, trialArm: "control" } } },
    });
    add("implement.done", { selection_assignment_id: "fixture-assignment", cost_usd: 2 });
    add("pr.opened", { pr_url: prUrl });
  } else {
    add("run.error", { error: "fixture pre-spawn error" });
  }
  const verdict = worked
    ? { verdict: "merged", pr_url: prUrl, worker_duration_ms: 3000, cost_usd: 2, selection_assignment_id: "fixture-assignment" }
    : { verdict: "failed", stage: "run.error", reason: "fixture pre-spawn error", cost_usd: 0 };
  add("verdict", { ...verdict, ...tracker.verdictFields(verdict) });
  return rows;
}

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "verdict-consumers");
  const root = fs.realpathSync(dir);
  const worked = runRows(WORKED, NOW_MS - 120_000, true);
  const refused = runRows(REFUSED, NOW_MS - 60_000, false);
  function writeView(name: string, rows: Row[]): string {
    const stateDir = join(root, name);
    fs.mkdirSync(stateDir);
    // Cadence's complete-union reader requires a rotation. Keep the worked run there.
    fs.writeFileSync(join(stateDir, "ledger.2026-01-02T11-58-30-000Z.ndjson"), rawRows(worked).join("\n") + "\n");
    fs.writeFileSync(ledgerLivePath(stateDir), rawRows(rows).join("\n") + "\n");
    return stateDir;
  }
  return {
    root,
    baseline: writeView("worked", []),
    full: writeView("both-runs", refused),
    pending: writeView("before-refusal-verdict", refused.slice(0, -1)),
  };
}

const rawRows = (rows: readonly Row[]) => rows.map((row) => JSON.stringify(row));

type Fixture = ReturnType<typeof fixture>;

function readRows(stateDir: string): Row[] {
  const read = readLedgerUnionRecordsSync(stateDir, { refuseIncomplete: true });
  if (!read.ok) throw new Error(`fixture ledger unreadable: ${read.unread.join(", ")}`);
  return read.rows;
}

type Probe = (stateDir: string, rows: Row[]) => unknown;

function compare(input: Fixture, observe: Probe) {
  const baseline = observe(input.baseline, readRows(input.baseline));
  const full = observe(input.full, readRows(input.full));
  return { baseline, full };
}

function activity(input: Fixture, busy: (stateDir: string) => boolean) {
  const busyBeforeVerdict = busy(input.pending);
  const busyAfterVerdict = busy(input.full);
  return { busyBeforeVerdict, busyAfterVerdict, closesActivity: busyBeforeVerdict === true && busyAfterVerdict === false };
}

const judgeActivity = (dir: string) =>
  unionTaskActivity(readLedgerUnionRecordsSync, dir, TASK_IDS)(refusedTask) !== undefined;

type Observation = ReturnType<typeof compare> | ReturnType<typeof activity>;
type Consumer = (input: Fixture) => Observation;

function qualify(consumer: Consumer, input: Fixture) {
  try {
    const evidence = consumer(input);
    const changed = "closesActivity" in evidence
      ? evidence.busyBeforeVerdict !== evidence.busyAfterVerdict
      : !isDeepStrictEqual(evidence.baseline, evidence.full);
    return { class: changed ? "needs-change" : "unaffected", evidence } as const;
  } catch (error) {
    return { class: "unqualified", reason: error instanceof Error ? error.message : String(error) } as const;
  }
}

function fold(probe: Probe): Consumer {
  return (input) => compare(input, probe);
}

const consumers = {
  "analytics-breakdowns": fold((_dir, rows) => buildAnalyticsBreakdowns(rows).dimensions.map((dimension) => dimension.denominator)),
  "analytics-route": fold((_dir, rows) => deriveAnalyticsSnapshot(rows, NOW).taskDurationsMs.length),
  "analytics-timeseries": fold((_dir, rows) => buildAnalyticsTimeSeries(rows, NOW)
    .find((series) => series.id === "runs.completed")?.points.at(-1)?.value),
  "benchmark-run": fold((_dir, rows) => {
    const assigned = new Set(rows.filter((row) => row.step === "worker.assignment").map((row) => row.run_id));
    return rows.filter((row) => benchmarkRunTerminalReceipt(row, assigned.has(row.run_id)) !== undefined).length;
  }),
  "breaker-release": fold((_dir, rows) => readBreakerStrikes(rows, REFUSED).counted),
  "cash-trial": fold((_dir, rows) => {
    const trial = summarizeCashTrial(rows, NOW.slice(0, 10));
    const model = summarizeCashTrialModels(rows, "fixture-model");
    return [trial.control.runs, trial.control.prs, model.control.runs];
  }),
  "config-gardener": fold((_dir, rows) => {
    const { tasks, merged, costUsd } = cohortOutcome(gatherRuns(rows));
    return { tasks, merged, costUsd };
  }),
  "cost-anomaly": fold((_dir, rows) => {
    const sample = settledSpansByClass(rows).get(TASK_CLASS);
    assert.ok(sample?.spansMs.length, "the worked run must supply a settled span");
    return sample.spansMs;
  }),
  "daemon": fold((_dir, rows) => dispatchRunHistory(rawRows(rows))),
  "digest": fold((_dir, rows) => {
    const { merged, blocked, costUsd } = summarize(rows as LedgerLine[], NOW.slice(0, 10));
    return { merged: merged.length, blocked: blocked.length, costUsd };
  }),
  "dispatch-starvation": fold((_dir, rows) => indexStarvationLedger(rawRows(rows)).mergedAtById.size),
  "dispatch-value": fold((_dir, rows) => {
    const { attempts, merges, mean } = estimateClassValues(rows, NOW_MS).fleet;
    return { attempts, merges, mean };
  }),
  "evidence-coverage-gardener": fold((_dir, rows) => benchmarkEvidenceByLane(rows, NOW)),
  "fix-round-economics": fold((_dir, rows) => laneCosts(rows).buildMergeRate),
  "glance": fold((_dir, rows) => computeGlanceSpend(rows, NOW_MS, rows)),
  "goals": fold((_dir, rows) => measureGoal("terminal-missing-percent", rows)),
  "knowledge-gaps": fold((_dir, rows) => foldKnowledgeGaps(rows, TASK_FILES).runs),
  "knowledge-outcome": fold((_dir, rows) => foldLearningOutcomes(rows).runs),
  "ledger": fold((_dir, rows) => queueDispatchRunStarts(rows).length),
  "ledger-carry": fold((_dir, rows) => rows.filter(isMergedLedgerRow).length),
  "ledger-day-rows": fold((dir) => readLedgerDayRows(dir, NOW_MS).rows.length),
  "machine-filing-judge": (input) => activity(input, judgeActivity),
  "measurement-cadence": fold((stateDir) => {
    const { totalVerdicts, blocked_ci_share } = runMeasurementCadenceReport({
      stateDir, cwd: stateDir, escalate: false, now: new Date(NOW),
      gitLog: () => ({ dump: "", ref: "fixture" }),
    }).verdictCalibration;
    return { totalVerdicts, blockedCiShare: blocked_ci_share };
  }),
  "mechanical-rulings": (input) => activity(input, (dir) => taskActivity(readRows(dir), REFUSED) !== undefined),
  "non-worker-verdict": fold((_dir, rows) => {
    const byRun = runErrorRunRows(rows);
    return rows.filter((row) =>
      row.step === "verdict" && row.verdict === "failed" &&
      !harnessRunErrorBeforeWorker(row, byRun.get(row.run_id as string))).length;
  }),
  "now-view": fold((_dir, rows) => mergedTodayCount(rows, plan, NOW_MS).count),
  "queue-judge-gardener": (input) => activity(input, (dir) => inFlightTasks(readRows(dir), tasks).has(REFUSED)),
  "recent-projection": fold((_dir, rows) => rows.map((row) =>
    recentEntryFromLine(row, String(row.task_id), "fixture task", String(row.ts), undefined))
    .filter((entry) => entry?.verb === "verdict" || entry?.verb === "merged").length),
  "refusal-amendment": fold((_dir, rows) => noPrVerdictRowsFromLedger(rows, NOW_MS).length),
  "remedy-effect": fold((_dir, rows) => ledgerMergeTimes(rows).size),
  "repo-ledger-index": fold((dir) =>
    createRepoLedgerIndex(86_400_000).refresh(ledgerLivePath(dir), NOW_MS).rows.filter((row) => row.step === "verdict").length),
  "repo-dashboard-route": fold((_dir, rows) =>
    projectRepoTelemetry({ owner: "example", repo: "fixture" }, { ledger: rows, nowMs: NOW_MS }).runs7d),
  "retro": fold((_dir, rows) => gatherRuns(rows).length),
  "skill-workshop": fold((_dir, rows) => buildSkillEffectivenessReport(rows, SKILL).selected.terminal_runs),
  "stall-verifier": fold((_dir, rows) => dispatchBreakAttempts(rows, REFUSED).length),
  "status": fold((_dir, rows) => dispatchesWithoutNewOwnedPr(rows, REFUSED)),
  "status-stream-publisher": (input) => activity(input, (dir) => liveRunSpendByTask(readRows(dir), TASK_IDS).has(REFUSED)),
  "task-case-file": fold((_dir, rows) => tasks.flatMap((task) => buildTaskCaseFile({
    task, asOf: NOW, prRead: { state: "unavailable", reason: "fixture has ledger evidence only" },
    ledger: {
      state: "observed", rows: rows.filter((row) => row.task_id === task.id), asOf: NOW,
      windowStart: NOW.slice(0, 10), forms: { plain: 1, gzip: 0, live: 1 }, unread: [], malformed: 0, truncated: false,
    },
  }).runs).filter((run) => run.verdict !== null).length),
  "task-card": fold((_dir, rows) => [...TASK_IDS].flatMap((id) => taskCardRuns(rows, id)).length),
  "trace": fold((_dir, rows) => [...TASK_IDS].flatMap((id) => runsForTask(rows, id, { prView: () => null })).length),
  "verify-human-release": fold((_dir, rows) => auditMachineReleases(rows).audit),
  "work-integrity": fold((_dir, rows) => deriveWorkIntegrity(rows, { asOf: NOW })),
} satisfies Record<string, Consumer>;

const golden = {
  "analytics-breakdowns": "needs-change",
  "analytics-route": "unaffected",
  "analytics-timeseries": "unaffected",
  "benchmark-run": "unaffected",
  "breaker-release": "unaffected",
  "cash-trial": "unaffected",
  "config-gardener": "unaffected",
  "cost-anomaly": "unaffected",
  "daemon": "needs-change",
  "digest": "unaffected",
  "dispatch-starvation": "unaffected",
  "dispatch-value": "needs-change",
  "evidence-coverage-gardener": "unaffected",
  "fix-round-economics": "needs-change",
  "glance": "unaffected",
  "goals": "unaffected",
  "knowledge-gaps": "needs-change",
  "knowledge-outcome": "needs-change",
  "ledger": "needs-change",
  "ledger-carry": "unaffected",
  "ledger-day-rows": "needs-change",
  "machine-filing-judge": "needs-change",
  "measurement-cadence": "needs-change",
  "mechanical-rulings": "needs-change",
  "non-worker-verdict": "unaffected",
  "now-view": "unaffected",
  "queue-judge-gardener": "needs-change",
  "recent-projection": "needs-change",
  "refusal-amendment": "unaffected",
  "remedy-effect": "unaffected",
  "repo-dashboard-route": "needs-change",
  "repo-ledger-index": "needs-change",
  "retro": "needs-change",
  "skill-workshop": "needs-change",
  "stall-verifier": "needs-change",
  "status": "unaffected",
  "status-stream-publisher": "needs-change",
  "task-card": "needs-change",
  "task-case-file": "needs-change",
  "trace": "needs-change",
  "verify-human-release": "unaffected",
  "work-integrity": "unaffected",
} satisfies Record<keyof typeof consumers, RuntimeClass>;

// W1-T17333's discovery run at 0345fd18d2 named these modules alongside the
// executable probes above. Each unavailable observation names the fixture input
// that would be needed to exercise that module's reader.
const unavailable = {
  "src/cli/commands/daemon.ts": "daemon CLI entry needs configured lanes and a plan checkout",
  "src/cli/commands/run-task-verb.ts": "run-task orchestration needs a worktree and provider lifecycle",
  "auto-triage": "backoff needs a triage fire and feedback identity",
  "benchmark-aa": "A/A report needs both registered stacks and trial assignment receipts",
  "benchmark-cohort": "cohort pass needs an evidence window and sample from benchmark eligible work",
  "board-projection": "projection needs a board read model and open/merged PR snapshot",
  "dispatch-claim": "claim terminal check needs the run's claim anchor and ownership evidence",
  "drain": "drain pass needs a runnable plan and current claim/PR inventory",
  "escalation-catalogue": "resolution needs an escalation issue and its governing reason",
  "escalation-debounce": "starvation recovery needs an opened starvation episode",
  "field-trials-controlled-release": "release needs a registered epoch and trial arm receipts",
  "field-trials-flow": "cohort outcome needs a field-trials frame and attributed assignments",
  "fix-lane-gardener": "hand-build matching needs a hand-authored PR inventory",
  "issue-revalidation-garden": "revalidation needs an open issue and evidence for its resolution rule",
  "judge-calibration": "calibration needs judge-decision rows and labels",
  "knowledge-gardener": "retirement needs the knowledge corpus and eligibility history",
  "lifetime-identity-index": "accounting needs a lifetime index and compaction history",
  "light-pass-open-pr-list": "fallback needs the saved PR list and age of its original read",
  "luna-build-canary": "canary denominator needs tagged Luna/control runs",
  "model-trial-reviews": "review outcome needs paired reviews of a head in the trial",
  "model-trial": "trial outcome needs arm assignment and a model trial protocol",
  "onboarding-golive": "go-live needs shadow evidence tied to an onboarding instance",
  "procedures-command": "command needs a transcript corpus and procedure threshold",
  "product-build": "execution lookup needs a native origin receipt binding a product kick to a run",
  "progress-watchdog-drain-memo": "watchdog memo needs a queue sample and preceding drain evidence",
  "read-only-inspection": "the matched run.start is CLI inspection output, with no verdict-backed metric",
  "reader-agreement": "reader comparison needs a board population and agreement snapshot",
  "refusal-clusters": "hold age needs refused plan shards and their GitHub closure state",
  "refused-build-head": "reopen decision needs a kept checkpoint and its contract digests",
  "report-commands": "local merged projection needs the legacy merged boolean on verdicts",
  "review": "follow-up recovery needs a promised follow-up and its pull-request receipt",
  "routing-experiment-result": "experiment outcome needs a predeclared trial and matched assignment",
  "routing-experiments": "experiment report needs arm-specific assignment receipts",
  "routing-policy-estimate": "policy estimator needs attributed candidate and observed assignment evidence",
  "shared-run-failure": "shared outage decision needs a second task failing with the same cause",
  "skill-eval-command": "candidate replay needs labelled review and merge evidence",
  "stranded-task-detector": "stranded detection needs task eligibility and an observation window",
  "sweep": "sweep execution needs admitted PR state and follow-on run correlation",
  "usage-telemetry": "verdict attribution needs provider usage metadata",
  "worker-home": "stale-home decision needs a worker HOME and liveness evidence",
  "workflow-mining": "mining needs tool-activity receipts for completed runs",
  "workstreams-projection-reuse": "reuse decision needs a prior projection checkpoint",
  "src/run-task.ts": "CLI startup needs configuration and command-specific inputs",
} as const;

function run(input: Fixture) {
  return {
    ...Object.fromEntries(Object.entries(consumers).map(([name, consumer]) => [name, qualify(consumer, input)])),
    ...Object.fromEntries(Object.entries(unavailable).map(([name, reason]) => [name, { class: "unqualified", reason } as const])),
  };
}

test("W1-T17334 criterion 1: every discovered verdict-row consumer carries exactly one runtime class", (t) => {
  const input = fixture(t);
  const verdicts = readRows(input.full).filter((row) => row.step === "verdict");
  assert.deepEqual(verdicts.map((row) => endedBeforeWorkerAssignment(row)), [false, true]);
  const results = run(input);
  assert.equal(Object.keys(results).length, 85, "one row for each module in the W1-T17333 discovery run");
  for (const [name, expected] of Object.entries(golden)) {
    assert.equal(results[name]?.class, expected, `${name}: ${JSON.stringify(results[name])}`);
  }
  for (const name of Object.keys(unavailable)) {
    assert.equal(results[name]?.class, "unqualified");
    const result = results[name];
    assert.ok(result && "reason" in result && result.reason, name);
  }
  assert.deepEqual(results["cash-trial"], {
    class: "unaffected", evidence: { baseline: [1, 1, 1], full: [1, 1, 1] },
  });
  assert.deepEqual(results["cost-anomaly"], {
    class: "unaffected", evidence: { baseline: [6000], full: [6000] },
  });
  assert.deepEqual(results["measurement-cadence"], {
    class: "needs-change",
    evidence: {
      baseline: { totalVerdicts: 1, blockedCiShare: 0 },
      full: { totalVerdicts: 2, blockedCiShare: 0 },
    },
  });
});

test("W1-T17334 criterion 2: a consumer that throws on the fixture is recorded unqualified, not unaffected", (t) => {
  const input = fixture(t);
  const broken = join(input.root, "broken-ledger");
  fs.mkdirSync(ledgerLivePath(broken), { recursive: true });
  assert.deepEqual(qualify(consumers["machine-filing-judge"], { ...input, full: broken }), {
    class: "unqualified", reason: `incomplete ledger union: ${ledgerLivePath(broken)}`,
  });
});

test("W1-T17334 criterion 3: the machine-filing-judge row records whether a no-worker verdict closes the task's activity", (t) => {
  assert.deepEqual(run(fixture(t))["machine-filing-judge"], {
    class: "needs-change",
    evidence: { busyBeforeVerdict: true, busyAfterVerdict: false, closesActivity: true },
  });
});

test("W1-T17334 criterion 4: two runs over the same fixture give identical runtime classes", (t) => {
  const input = fixture(t);
  assert.deepEqual(run(input), run(input));
});

function watchFixtureIO(t: TestContext, root: string) {
  const calls = { reads: new Set<string>(), outside: [] as string[], external: [] as string[] };
  const check = (path: fs.PathLike | number) => {
    // Descriptors come from a checked open. All fixture paths are created without symlinks.
    if (typeof path === "number") return;
    const name = path instanceof URL ? fileURLToPath(path) : path.toString();
    const fromFixture = relative(root, name);
    if (fromFixture === ".." || fromFixture.startsWith(`..${sep}`) || isAbsolute(fromFixture)) {
      calls.outside.push(name);
      throw new Error(`read outside fixture: ${name}`);
    }
    calls.reads.add(name);
  };
  const block = (name: string) => () => {
    calls.external.push(name);
    throw new Error(`external call: ${name}`);
  };
  for (const name of ["readFileSync", "openSync", "readdirSync", "existsSync", "statSync", "lstatSync", "realpathSync", "accessSync", "createReadStream"] as const) {
    const original = fs[name] as (path: fs.PathLike | number, ...args: unknown[]) => unknown;
    t.mock.method(fs, name, (path: fs.PathLike | number, ...args: unknown[]) => {
      check(path);
      return original(path, ...args);
    });
  }
  for (const name of ["readFile", "open", "readdir", "stat", "lstat", "realpath", "access"] as const) {
    for (const api of [fs, fsPromises]) {
      const original = api[name] as (path: fs.PathLike | number, ...args: unknown[]) => unknown;
      t.mock.method(api, name, (path: fs.PathLike | number, ...args: unknown[]) => {
        check(path);
        return original(path, ...args);
      });
    }
  }
  t.mock.method(globalThis, "fetch", block("fetch"));
  t.mock.method(net.Socket.prototype, "connect", block("socket connect"));
  for (const name of ["exec", "execFile", "execSync", "execFileSync", "spawn", "spawnSync", "fork"] as const) {
    t.mock.method(childProcess, name, block(name));
  }
  syncBuiltinESMExports();
  return calls;
}

test("W1-T17334 criterion 5: the runner reads only its fixture directory and makes no network call", (t) => {
  const input = fixture(t);
  const calls = watchFixtureIO(t, input.root);
  try {
    assert.throws(() => fs.readFileSync(join(input.root, "..", "outside-control")), /read outside fixture/);
    assert.throws(() => { void fetch("https://example.invalid"); }, /external call: fetch/);
    assert.equal(calls.outside.length, 1);
    assert.deepEqual(calls.external, ["fetch"]);
    calls.outside.length = 0;
    calls.external.length = 0;

    const results = run(input);
    for (const [name, expected] of Object.entries(golden)) assert.equal(results[name]?.class, expected, name);
    assert.deepEqual(calls.outside, []);
    assert.deepEqual(calls.external, []);
    for (const view of [input.baseline, input.full, input.pending]) {
      assert.ok(calls.reads.has(ledgerLivePath(view)), "the guard observed the fixture ledger read");
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
