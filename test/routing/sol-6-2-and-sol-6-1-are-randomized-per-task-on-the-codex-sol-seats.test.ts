import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { fixedClock, systemClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { buildControlledFieldTrialsRelease, deriveRegisteredEpoch } from "#src/lib/field-trials-controlled-release.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { recordRoutingExperimentResults, requiredRoutingTasksPerArm } from "#src/lib/routing-experiment-result.js";
import { evaluateSolModelExperiment, experimentArmForTask, experimentDrawSeed, hashCodexBalancedTrial, routingAbCommand,
  ROUTING_EXPERIMENTS, SOL_MODEL_TRIAL_ID, solModelExperiment, type SolModelArm } from "#src/lib/routing-experiments.js";
import { selectCodexModel, spawnCodexWorker } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ID = "sol62-vs-sol61";
const SOL62 = "gpt-6.2-sol";
const SOL61 = "gpt-6.1-sol";
const THREAD = "sol-trial-fixture";
const PR = "https://github.com/craigoley/remudero/pull/999999";

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "sol-model-epoch");
  const stateDir = join(root, "state");
  const codexHome = join(root, "codex-home");
  const now = systemClock.iso();
  const day = now.slice(0, 10);
  const sessions = join(codexHome, "sessions", ...day.split("-"));
  mkdirSync(sessions, { recursive: true });
  mkdirSync(join(root, ".remudero"));
  copyFileSync(mountsPath(REPO_ROOT), mountsPath(root));
  const capabilities = loadMounts(mountsPath(root)).capabilities;
  const config = { root, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexHome } } as Config;
  const ledger = ledgerPathFor(config);
  const merge = [
    { step: "pr.opened", run_id: "start", task_id: "W1-T13447", pr_url: PR },
    { step: "pr.terminal", run_id: "sweep", task_id: "SWEEP", pr_url: PR, state: "merged", merged_at: now },
  ];
  return { config, stateDir, day, merge, ledger,
    rows: () => readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line)),
    register: async () => {
      for (const row of merge) appendLedger(ledger, row);
      return await recordRoutingExperimentResults({ stateDir, today: day });
    },
    spawn: async (taskId: string, model: string | null, visible = [SOL62, SOL61], effort = "high",
      capability: "balanced" | "frontier" | "economy" = "balanced", spawnError?: Error, defaultEffort = false,
      preferredModel?: string) => {
      const session = join(sessions, `rollout-fixture-${THREAD}.jsonl`);
      if (model) writeFileSync(session, JSON.stringify({ type: "turn_context", payload: { model } }) + "\n");
      else rmSync(session, { force: true });
      const selection = selectCodexModel(visible.map(id => ({ id,
        supportedReasoningEfforts: [{ reasoningEffort: defaultEffort && id === SOL61 ? "low" : effort }] })),
        { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } }, config,
        capability === "frontier" ? "claude-opus-5-5" : undefined, defaultEffort ? undefined : effort, capabilities,
        { ...(capability === "economy" ? { codexCapability: capability } : {}),
          ...(preferredModel ? { preferredModel: { capability, effort, model: preferredModel } } : {}) });
      if (preferredModel) assert.equal(selection.modelDecision?.preferredModel, preferredModel);
      let requested: string | undefined;
      await spawnCodexWorker({ cwd: root, workerHome: root, prompt: "fixture", taskId, runId: `run-${taskId}`,
        settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Read"],
        containment: { spawn: opts => {
          if (spawnError) throw spawnError;
          requested = opts.args[opts.args.indexOf("--model") + 1];
          const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
          setImmediate(() => {
            for (const event of [{ type: "thread.started", thread_id: THREAD }, { type: "turn.started" },
              { type: "item.completed", item: { type: "agent_message", text: "done" } },
              { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 10 } }]) {
              child.stdout.write(JSON.stringify(event) + "\n");
            }
            child.stdout.end();
            child.emit("exit", 0);
          });
          return { process: child as never, pid: 31351 };
        }, teardown: () => {} },
      }, config, selection);
      return requested;
    } };
}

function drawTasks(day: string, arm: SolModelArm, count: number): string[] {
  const experiment = solModelExperiment(day);
  return Array.from({ length: Math.max(80, count * 4) }, (_, i) => `W1-T${i + 1000}`)
    .filter(task => experimentArmForTask(experiment, task).arm === arm).slice(0, count);
}

function cohort(day: string, rows: Array<{ arm: SolModelArm; tasks: number; merged?: number; repaired?: number }>) {
  const experiment = solModelExperiment(day);
  return rows.flatMap(({ arm, tasks, merged = 0, repaired = 0 }) => drawTasks(day, arm, tasks).flatMap((task_id, index) => {
    const model = experiment.arms[arm].modelId;
    const assignment = { task_id, run_id: `run-${task_id}`, assignment_id: task_id, requested_model: model,
      experiment: { id: ID, unit: "task", assignedArm: arm, assignedProbability: 0.5, assignedModel: model } };
    const round = { task_id, run_id: `fix-${task_id}`, round_id: `round-${task_id}`, ts: `${day}T10:00:00.000Z` };
    return [{ ...assignment, step: "codex_experiment.assignment", ts: `${day}T09:00:00.000Z`, effort: "high" },
      { ...assignment, step: "codex_experiment.receipt", ts: `${day}T09:01:00.000Z`, served_model: model },
      ...(index < repaired ? [{ ...round, step: "fix.dispatch" }, { ...round, step: "fix.retrigger" }] : []),
      ...(index < merged ? [{ task_id, run_id: `sweep-${task_id}`, step: "verdict.merged", ts: `${day}T12:00:00.000Z` }] : [])];
  }));
}

function terraRegistration(stateDir: string) {
  const trialId = "fixture-low";
  const aaId = `${trialId}-aa`;
  const registeredAt = systemClock.iso();
  const reportBody = { version: "benchmark-aa-v1", trialId: aaId };
  const receipt = { version: "benchmark-aa-receipt-v1", trialId: aaId, asOf: registeredAt, state: "observed",
    verdict: "no-integrity-concern-detected", winnerDeclared: false, reportHash: hashCodexBalancedTrial(reportBody),
    stackHash: "stack-pin", allocationReceiptHash: "allocation-pin" };
  const body = { version: "codex-balanced-trial-v1", trialId, lead: SOL62, registeredAt,
    cash: { windowMs: 86_400_000, subscriptionUsd: 0 },
    assignment: { unit: "task", method: "sha256(benchmark-aa-allocation-v1, seed, taskId) parity", allocation: { control: 0.5, paid: 0.5 } },
    aa: { receipt }, pilotRequest: { pilotId: trialId, approval: { reference: "#7418" }, design: "unpaired", paired: null,
      assignmentSeed: "fixture-seed", arms: { control: { provider: "codex", model: SOL62, effort: "low" },
        paid: { provider: "codex", model: "gpt-6.1-terra", effort: "low" } }, population: [{ taskId: "W1-T13447" }] } };
  const dir = join(stateDir, "benchmark-aa-prospective", aaId);
  mkdirSync(dir, { recursive: true });
  const receiptPath = join(dir, `calibration-receipt.${aaId}.json`);
  writeFileSync(receiptPath, JSON.stringify({ ...reportBody, receipt }));
  writeFileSync(join(stateDir, `codex-balanced-trial-v1.${trialId}.json`), JSON.stringify({ ...body, digest: hashCodexBalancedTrial(body) }));
  return receiptPath;
}

test("W1-T13447 criterion 1: two Codex models get stable task assignments and transport receipts", async t => {
  const f = fixture(t);
  await f.register();
  const sol61 = drawTasks(f.day, "sol61", 1)[0]!;
  const sol62 = drawTasks(f.day, "sol62", 1)[0]!;
  assert.equal(await f.spawn(sol61, null), SOL61);
  assert.equal(await f.spawn(sol61, SOL61, undefined, "medium", "frontier"), SOL61);
  assert.equal(await f.spawn(sol61, SOL62, [SOL62]), SOL62);
  assert.equal(await f.spawn(sol61, SOL62, undefined, "high", "balanced", undefined, true), SOL62);
  assert.equal(await f.spawn(sol62, SOL62), SOL62);
  await assert.rejects(f.spawn(sol62, null, undefined, "high", "balanced", new Error("transport refused")), /transport refused/);
  const assignments = f.rows().filter(row => row.step === "codex_experiment.assignment" && row.experiment.id === ID);
  assert.deepEqual(assignments.map(row => row.experiment.assignedArm), ["sol61", "sol61", "sol61", "sol61", "sol62", "sol62"]);
  assert.ok(assignments.every(row => row.experiment.assignedProbability === 0.5));
  assert.deepEqual(assignments[0]!.considered_models.slice(0, 2), [SOL61, SOL62]);
  assert.equal(assignments[2]!.requested_crossover, true);
  assert.equal(assignments[3]!.requested_crossover, true);
  const receipts = f.rows().filter(row => row.step === "codex_experiment.receipt" && row.experiment.id === ID);
  assert.deepEqual(receipts.map(row => row.assignment_id), assignments.map(row => row.assignment_id));
  assert.deepEqual(receipts.map(row => row.requested_model), [SOL61, SOL61, SOL62, SOL62, SOL62, SOL62]);
  assert.deepEqual(receipts.map(row => row.served_model), [null, SOL61, SOL62, SOL62, SOL62, null]);
  assert.ok(receipts[0]!.served_model_reason);
  assert.match(receipts[5]!.served_model_reason, /before reporting/);
  const incomplete = f.rows().filter(row => row.step !== "codex_experiment.receipt" || row.assignment_id !== assignments[1]!.assignment_id);
  const result = evaluateSolModelExperiment(incomplete, solModelExperiment(f.day), f.day);
  assert.equal(result.assignmentsWithoutReceipt, 1);
  assert.equal(result.missingServedModel, 2);
});

test("W1-T13447 criterion 2: daily results and routing-ab report an adaptive task target", async t => {
  const f = fixture(t);
  const result = (await f.register()).find(row => row.id === SOL_MODEL_TRIAL_ID && "pooledFirstPass" in row);
  assert.ok(result, "the daily recorder must evaluate the Codex-vs-Codex registration");
  assert.equal(result.status, "running");
  const experiment = solModelExperiment(f.day);
  const low = requiredRoutingTasksPerArm(experiment, { successes: 0, tasks: 200 });
  assert.ok(low < requiredRoutingTasksPerArm(experiment, { successes: 100, tasks: 200 }));
  assert.ok(low < ROUTING_EXPERIMENTS[0]!.minTasksPerArm * 4);
  assert.equal(requiredRoutingTasksPerArm(ROUTING_EXPERIMENTS[0]!, { successes: 0, tasks: 200 }),
    requiredRoutingTasksPerArm(ROUTING_EXPERIMENTS[0]!, { successes: 100, tasks: 200 }));
  const rows = cohort(f.day, [{ arm: "sol62", tasks: 5, merged: 2, repaired: 1 }, { arm: "sol61", tasks: 4, merged: 1 }]);
  const measured = evaluateSolModelExperiment(rows, experiment, f.day);
  assert.deepEqual(measured.arms.map(arm => [arm.tasks, arm.first_pass_success, arm.repair_rounds_mean, arm.merged]),
    [[5, 0.2, 0.2, 2], [4, 0.25, 0, 1]]);
  assert.equal(measured.differences.first_pass_success?.method, "task-bootstrap");
  assert.equal(measured.differences.repair_rounds_mean?.difference, -0.2);
  assert.equal(measured.differences.merged?.difference, 0.25 - 0.4);
  const expired = evaluateSolModelExperiment(rows, experiment, experiment.decision.stopOn);
  assert.equal(expired.status, "underpowered");
  assert.equal(expired.winner, null);
  const nextDay = fixedClock(Date.parse(f.day) + 86_400_000).iso().slice(0, 10);
  for (const row of rows) appendLedger(f.ledger, row, { clock: fixedClock(Date.parse(row.ts)) });
  const recorded = (await recordRoutingExperimentResults({ stateDir: f.stateDir, today: nextDay })).find(row => row.id === ID);
  assert.deepEqual(recorded, { ...measured, day: nextDay });
  const output: string[] = [];
  await routingAbCommand([], { stateDir: f.stateDir, today: nextDay,
    classifyAttempt: () => ({ outcome: "model", signal: "fixture" }), print: line => output.push(line) });
  assert.ok(output.some(line => line.includes(`${SOL61}): 4 tasks, 1 merged, 25.0% first-pass success`)));
  assert.ok(output.some(line => line.includes("merge_rate difference") && line.includes("95% task bootstrap")));
});

test("W1-T13447 criterion 3: Terra ownership and other exclusions leave the provider draw independent", async t => {
  const f = fixture(t);
  await f.register();
  const experiment = solModelExperiment(f.day);
  const taskId = drawTasks(f.day, "sol61", 1)[0]!;
  assert.equal(await f.spawn("HARNESS", null), SOL62);
  assert.equal(await f.spawn(taskId, "gpt-6-luna", ["gpt-6-luna"], "low", "economy"), "gpt-6-luna");
  const receiptPath = terraRegistration(f.stateDir);
  assert.equal(await f.spawn(taskId, SOL62, undefined, "low"), SOL62);
  rmSync(receiptPath);
  mkdirSync(receiptPath);
  assert.equal(await f.spawn(taskId, SOL62, undefined, "low"), SOL62);
  rmSync(receiptPath, { recursive: true });
  assert.equal(await f.spawn(taskId, SOL61, undefined, "low"), SOL61);
  assert.equal(await f.spawn(taskId, SOL62, undefined, "high", "balanced", undefined, false, SOL62), SOL62);
  const providerExperiment = ROUTING_EXPERIMENTS.find(row => row.id === "sol62-vs-sonnet55")!;
  assert.notEqual(experimentDrawSeed(experiment, taskId).point, experimentDrawSeed(providerExperiment, taskId).point);
  const providerArm = experimentArmForTask(providerExperiment, taskId).arm;
  appendLedger(f.ledger, { run_id: "provider", task_id: taskId, step: "worker.assignment", worker_assignment: {
    selected: { provider: "codex", model: SOL62, effort: "high" }, routing: { experiment: { id: providerExperiment.id, assignedArm: providerArm } },
  } });
  for (const provider of ["cash", "claude"]) appendLedger(f.ledger, { run_id: provider, task_id: "W1-T100", step: "worker.assignment",
    worker_assignment: { selected: { provider } } });
  const output: string[] = [];
  await routingAbCommand(["--json"], { stateDir: f.stateDir, today: f.day,
    classifyAttempt: () => ({ outcome: "model", signal: "fixture" }), print: line => output.push(line) });
  const report = JSON.parse(output[0]!).codexReports?.find((row: { id: string }) => row.id === ID);
  assert.equal(report?.assignments, 1);
  assert.deepEqual(report.excludedAssignments, { genericUnit: 1, terraProtocol: 1, terraProtocolUnreadable: 1,
    economy: 1, cash: 1, claude: 1, outsideSolSeat: 0, operatorPreference: 1, switchback: 0 });
  assert.deepEqual(report.providerCrossTab, [{ epoch: providerExperiment.id, providerArm, modelArm: "sol61", tasks: 1 }]);
  assert.deepEqual(report.effortCrossTab, [{ effort: "low", modelArm: "sol61", tasks: 1 }]);
});

test("W1-T13447 criterion 4: a registered Sol epoch is refused until it concludes", async t => {
  const f = fixture(t);
  const sol61 = drawTasks(f.day, "sol61", 1)[0]!;
  assert.equal(await f.spawn(sol61, SOL62), SOL62);
  const unreadable = join(f.stateDir, `${ID}.registration.json`);
  mkdirSync(unreadable, { recursive: true });
  assert.equal(await f.spawn(sol61, SOL62), SOL62);
  rmSync(unreadable, { recursive: true });
  await f.register();
  const derived = deriveRegisteredEpoch(ID, { rows: f.rows(), merged: [], mergesObservedThrough: null, sourceRepos: [] });
  assert.ok(derived);
  const candidate = buildControlledFieldTrialsRelease({ ...derived, consent: null, asOf: systemClock.iso() });
  assert.deepEqual(candidate, { state: "refused", reason: "horizon-not-reached", detail: `${ID}: trial has not concluded` });
  const experiment = solModelExperiment(f.day);
  const unfinished = evaluateSolModelExperiment(cohort(f.day, [{ arm: "sol62", tasks: 110 }, { arm: "sol61", tasks: 1 }]), experiment, f.day);
  assert.equal(unfinished.status, "running");
  const population = [{ arm: "sol62", tasks: 110 }, { arm: "sol61", tasks: 115, merged: 8 }] as const;
  const rows = cohort(f.day, [...population]);
  for (const row of rows) appendLedger(f.ledger, row, { clock: fixedClock(Date.parse(row.ts)) });
  const nextDay = fixedClock(Date.parse(f.day) + 86_400_000).iso().slice(0, 10);
  const later = fixedClock(Date.parse(f.day) + 2 * 86_400_000).iso().slice(0, 10);
  const before = readdirSync(f.stateDir).sort();
  const results = await recordRoutingExperimentResults({ stateDir: f.stateDir, today: nextDay });
  const result = results.find(row => row.id === ID);
  assert.equal(result?.status, "concluded");
  assert.equal(result?.winner, "sol61");
  const frozen = (await recordRoutingExperimentResults({ stateDir: f.stateDir, today: later })).find(row => row.id === ID);
  assert.deepEqual(frozen, { ...result, day: later });
  assert.deepEqual(readdirSync(f.stateDir).sort(), before);
  const revision = { state: "observed", value: "a".repeat(40) };
  const observed = fixedClock(Date.parse(nextDay) + 5 * 86_400_000).iso();
  const concluded = deriveRegisteredEpoch(ID, { rows: f.rows(), sourceRepos: ["craigoley/remudero"],
    mergesObservedThrough: observed, merged: drawTasks(f.day, "sol61", 115).slice(0, 8).map(task => ({
      trailerTaskIds: [task], mergedOnMain: true, mergedAt: `${f.day}T12:00:00.000Z`,
    })), protocol: { epochId: ID, stack: { harnessRevision: revision, scorerRevision: revision } } });
  assert.ok(concluded);
  assert.deepEqual(concluded.epoch.window, { start: `${f.day}T00:00:00.000Z`, end: `${nextDay}T23:59:59.999Z` });
  const release = buildControlledFieldTrialsRelease({ ...concluded, asOf: observed, siteAcceptsSecondary: true,
    consent: { consentRegistryRevision: "owner-2026-09-25-v1",
      repos: [{ repo: "craigoley/remudero", sourceId: "remudero", rights: "aggregate-opt-in", receipt: "fixture-consent" }] } });
  assert.equal(release.state, "candidate", JSON.stringify(release));
  assert.deepEqual(release.release.arms.map(arm => [arm.modelId, arm.assigned, arm.observed]), [[SOL62, 110, 110], [SOL61, 115, 115]]);
  assert.equal(Object.hasOwn(release.release, "publishedAt"), false);
  assert.equal(selectCodexModel([SOL62, SOL61].map(id => ({ id, supportedReasoningEfforts: [{ reasoningEffort: "high" }] })),
    { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } }, f.config, undefined, "high").model, SOL62);
});
