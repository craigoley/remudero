import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import { laneDispatchBudget, type QueueAdmissionReading } from "#src/lib/drain.js";
import { expiringBudgetAdmission, windowDurationMinutes } from "#src/lib/expiring-budget.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { loadPlan } from "#src/lib/plan.js";
import { resolveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import { readLedgerLines, type GitHub } from "#src/lib/status.js";
import { checkQueueGovernor, DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { selectWorkerProviderWithExclusions, workerLedgerFields, workerSelectionAssignment, workerHeadroomTiming } from "#src/lib/worker.js";
import { claudeCapacityFromUsage, codexCapacityFromRateLimits, providerWindowConsumption, selectWorkerProvider,
  ProviderCapacityBlockedError, type ProviderCapacity, type ProviderSelection } from "#src/lib/worker-provider.js";
import { drainCommand } from "#src/run-task.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const HOUR_MS = 3_600_000;
const now = Date.parse("2026-11-19T15:49:00Z");
const policy = { reservePercent: 5, preference: "automatic", provenance: "default" } as const;
const flatTiming = { nowMs: now, policy: [{ maxHoursToReset: Infinity, limitPct: 95 }] };
const admissionOptions = { laneCount: 3, baseWipLimit: 10, ownedOpen: 25, stuck: 3, windowMinutes: 60 };
const iso = (hourOffset: number) => new Date(now + hourOffset * HOUR_MS).toISOString();
const spendable = { hasCredits: true, unlimited: false, balance: "38997.84" };

function codex(usedPercent: number, hours: number, credits?: typeof spendable, windowDurationMins: number | null = 10_080): ProviderCapacity {
  return codexCapacityFromRateLimits({ rateLimits: { credits,
    primary: { usedPercent, resetsAt: (now + hours * HOUR_MS) / 1_000, ...(windowDurationMins === null ? {} : { windowDurationMins }) } } });
}

// A window's duration is read from the name its reader gives it, so every recorded window keeps origin/main's keys.
function assertRecordedShape(windows: ReadonlyArray<object>): void {
  for (const window of windows) assert.deepEqual(Object.keys(window).filter((key) => !["name", "usedPercent", "resetsAt"].includes(key)), []);
}

function claude(percentUsed: number, hours: number): ProviderCapacity {
  return claudeCapacityFromUsage({ billingMode: "subscription", weekly: [{ label: "all models", percentUsed, resetsAt: iso(hours) }] });
}

function assignment(readings: ProviderCapacity[], selection: ProviderSelection, at = 0, timing = flatTiming) {
  const value = workerSelectionAssignment({ cwd: ".", prompt: "build", settingsFile: "fixture.json", permissionMode: "default" }, {
    provider: selection.provider, capacity: selection.capacity, capacities: readings, mode: "multi-provider", selectionPath: "auction",
    model: undefined, effort: undefined, policy, selection, headroomTiming: timing,
  });
  return { step: "worker.assignment", ts: iso(at), worker_assignment: value };
}

function measuredBuilds(capacity: ProviderCapacity) {
  const after = { ...capacity, windows: capacity.windows.map((window) => ({ ...window, usedPercent: window.usedPercent + 1 })) };
  const windowConsumption = providerWindowConsumption(capacity, after);
  const fields = workerLedgerFields({
    windowConsumption, provider: capacity.provider, model: "fixture", effort: "default", sessionId: "fixture", costUsd: 0,
    numTurns: 1, text: "", blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
    permissionDenials: [], childEnvKeys: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  });
  return [1, 2].flatMap((i) => [
    { step: "dispatch.claim", outcome: "created", run_id: `build-${i}`, ts: iso(-i / 2 - 0.5) },
    { step: "implement.done", run_id: `build-${i}`, ts: iso(-i / 2), ...fields },
  ]);
}

function drainingReading(): QueueAdmissionReading {
  return checkQueueGovernor(25, { ...DEFAULT_SWEEP_POLICY, wipLimit: 10 }, {
    adaptiveBound: 15, stuckOwnedCount: 3, trailingMergedCount: 5,
  });
}

export function anExpiringBudgetWinsTheResetAwareDraw(t: TestContext): void {
  const root = makeTempDir("reset-auction");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const readings = [codex(70, 9), claude(65, 72)];
  const effective = resolveProviderRoutingPolicy(root, { workerProviders: { enabled: ["codex", "claude"] } });
  const timing = workerHeadroomTiming(now);
  const result = selectWorkerProviderWithExclusions(readings, effective, 0.5, [], timing).selection;
  assert.equal(result.provider, "codex");
  assert.equal(result.draw?.value, 0.5);
  const probability = (selection: ProviderSelection) => selection.draw?.probabilities.find((entry) => entry.provider === "codex")?.probability;
  assert.ok(Math.abs((probability(result) ?? 0) - 0.978) < 0.001, `Codex probability was ${probability(result)}`);
  assert.equal(probability(selectWorkerProvider(readings, 5, 0.5)), 625 / 1_525);
  const { routing, candidates } = assignment(readings, result, 0, timing).worker_assignment;
  assert.deepEqual(candidates.map(({ windows }) => windowDurationMinutes(windows[0].name)), [10_080, 10_080]);
  for (const reading of readings) assertRecordedShape(reading.windows);
  for (const candidate of candidates) assertRecordedShape(candidate.windows);
  assert.deepEqual(routing.reset_aware?.map(({ provider, usableBudget, hoursToReset, burn, budgetPerHour }) =>
    [provider, usableBudget, hoursToReset, burn, budgetPerHour]), [
    ["claude", 30, 72, 65 / 96, 30 / 72], ["codex", 25, 9, 70 / 159, 25 / 9],
  ]);
}

export function noExpiringBudgetKeepsTheOriginalRoutingBytes(): void {
  const withoutReset = codex(70, 9);
  delete withoutReset.windows[0].resetsAt;
  const withoutDuration = codex(70, 9, undefined, null);
  assert.equal(windowDurationMinutes(withoutDuration.windows[0].name), undefined);
  const session = claudeCapacityFromUsage({ billingMode: "subscription", session: { percentUsed: 20, resetsAt: iso(2) },
    weekly: [{ label: "all models", percentUsed: 25, resetsAt: iso(9) }] });
  assert.deepEqual(session.windows.map(({ name }) => windowDurationMinutes(name)), [300, 10_080]);
  assertRecordedShape(session.windows);
  const cases = [[codex(93, 9), claude(65, 72)], [withoutReset, claude(25, 9)], [withoutDuration, claude(25, 9)]];
  for (const readings of cases) {
    for (const draw of [0, 0.5, 0.999]) {
      const baseline = selectWorkerProvider(readings, 5, draw);
      const timed = selectWorkerProvider(readings, 5, draw, undefined, undefined, now);
      assert.equal(JSON.stringify(timed), JSON.stringify(baseline));
      assert.equal(JSON.stringify(assignment(readings, timed).worker_assignment.routing),
        JSON.stringify(assignment(readings, baseline).worker_assignment.routing));
    }
  }
  const unclocked = selectWorkerProvider([codex(70, 9), claude(65, 72)], 5, 0.5);
  assert.equal(unclocked.provider, "claude");
  assert.deepEqual(unclocked.draw?.probabilities, [
    { provider: "claude", probability: 900 / 1525 }, { provider: "codex", probability: 625 / 1525 },
  ]);
  assert.equal(unclocked.resetAware, undefined);
}

export function eligibilityAndCreditsLastSurviveResetAwareRouting(): void {
  const timing = workerHeadroomTiming(now);
  const claudeOverReserve = claude(96, 30);
  assert.throws(() => selectWorkerProvider([codex(97, 30), claudeOverReserve], 5, 0.5, undefined, timing), ProviderCapacityBlockedError);
  const credits = codex(97, 30, spendable);
  const winner = selectWorkerProvider([credits, claude(70, 9)], 5, 0.5, undefined, timing);
  assert.equal(winner.provider, "claude");
  assert.deepEqual(winner.resetAware?.map(({ provider }) => provider), ["claude"]);
  assert.deepEqual(winner.draw?.probabilities, [{ provider: "claude", probability: 1 }]);
  const last = selectWorkerProvider([credits, claudeOverReserve], 5, 0.5, undefined, timing);
  assert.equal(last.lane, "codex-credits");
  assert.deepEqual(last.draw?.probabilities, [{ provider: "codex", probability: 1 }]);
}

export function aDrainingPassSizesExtraLanesFromMeasuredSpend(): void {
  const reading = codex(70, 9);
  const rows = [...measuredBuilds(reading), assignment([reading], selectWorkerProvider([reading]))];
  const result = expiringBudgetAdmission(rows, now, admissionOptions);
  const expected = Math.ceil((25 - 70 / 159 * 9) / (1 * 9 / 0.5));
  assert.equal(expected, 2);
  assert.equal(result.extraLanes, expected);
  assert.equal(result.providers[0].per_build_cost, 1);
  assert.equal(result.providers[0].build_length_hours, 0.5);
  // A reading older than the flow window stands only until a newer one arrives, in whatever order the rows were read.
  const stale = (usedPercent: number, at: number) => {
    const old = codex(usedPercent, 9);
    return assignment([old], selectWorkerProvider([old]), at);
  };
  assert.equal(expiringBudgetAdmission([stale(60, -3), stale(65, -2)], now, admissionOptions).providers[0].used_percent, 65);
  const withHistory = expiringBudgetAdmission([stale(60, -3), stale(65, -2), ...rows, stale(62, -2.5)], now, admissionOptions);
  assert.deepEqual([withHistory.extraLanes, withHistory.providers[0].used_percent], [expected, 70]);
  const queueAdmission = drainingReading();
  assert.equal(queueAdmission.tier, "draining");
  assert.equal(laneDispatchBudget({ laneCount: 3, queueAdmission }), 1);
  assert.equal(laneDispatchBudget({ laneCount: 3, queueAdmission: { ...queueAdmission, expiringLanes: result.extraLanes } }), 3);
}

export function theNovemberSqueezeKeepsCreditsAndOneLane(): void {
  const reading = codex(97, 9.17, spendable);
  const readings = [reading, claude(95, 61)];
  const result = selectWorkerProvider(readings, 5, 0.5, undefined, flatTiming);
  assert.equal(result.lane, "codex-credits");
  assert.deepEqual(result.draw?.probabilities, [{ provider: "codex", probability: 1 }]);
  const earlier = codex(96.11, 9.17, spendable);
  const rows = [...measuredBuilds(reading), assignment([earlier], selectWorkerProvider([earlier]), -0.5), assignment(readings, result)];
  const admission = expiringBudgetAdmission(rows, now, admissionOptions);
  const evidence = admission.providers.find(({ provider }) => provider === "codex");
  assert.equal(evidence?.credits_balance, 38_997.84);
  assert.equal(evidence.credits_expiry_read, false);
  assert.ok(Math.abs((evidence.burn ?? 0) - 1.78) < 1e-10);
  assert.equal(evidence.burn_source, "trailing-assignments");
  assert.equal(evidence.usable_budget, 3);
  assert.equal(evidence.reason, "budget-spent-before-reset");
  assert.equal(laneDispatchBudget({ laneCount: 3, queueAdmission: { ...drainingReading(), expiringLanes: admission.extraLanes } }), 1);
}

export async function theGovernorRecordsItsExpiringBudgetEvidence(t: TestContext): Promise<void> {
  const root = makeTempDir("expiring-budget-governor");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root, claudeBin: "/bin/true" };
  const ledger = ledgerPathFor(config);
  mkdirSync(join(root, "state"), { recursive: true });
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const reading = codex(70, 9);
  const readings = [assignment([reading], selectWorkerProvider([reading])), ...measuredBuilds(reading)];
  const merged = { step: "verdict.merged", ts: iso(-0.1), pr_number: 1 };
  const opens = { step: "pr.opened", ts: iso(-0.1), pr_number: 2 };
  writeFileSync(ledger, [...readings, merged].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const board: GitHub = {
    prByRef: () => null, findMergedByTrailer: () => null, prBody: () => undefined, headRefName: () => undefined,
    listOpenHeadBranches: () => Array.from({ length: 25 }, (_, i) => ({ number: i + 10, state: "OPEN",
      url: `https://github.com/o/r/pull/${i + 10}`, headRefName: `run-W1-T${i + 10}-1795100000000` })),
  };
  let held = false;
  const code = await drainCommand([], { config, planPath, now: () => now, skipGitSync: true, githubFactory: () => board,
    notifyChannel: { send: () => true } as never,
    readQueuePressure: (floorMib) => ({ availableMib: held ? 0 : 16_384, floorMib }),
    runDrain: async (_plan, deps) => {
      deps.refreshMerged();
      assert.equal(deps.checkQueueGovernor?.(), undefined);
      const admission = deps.readQueueAdmission?.();
      assert.equal(admission?.tier, "draining");
      assert.equal(laneDispatchBudget({ laneCount: 3, queueAdmission: admission }), 3);
      const archive = join(root, "state", "ledger.2026-11-19T15-34-00-000Z.ndjson");
      writeFileSync(archive, JSON.stringify({ step: "worker.assignment", ts: iso(-0.25),
        worker_assignment: { selected: { provider: "cash" }, routing: { decision: { rule: "cash-fallback" } } } }) + "\n");
      assert.equal(deps.checkQueueGovernor?.(), undefined);
      assert.equal(laneDispatchBudget({ laneCount: 3, queueAdmission: deps.readQueueAdmission?.() }), 1);
      held = true;
      assert.equal(deps.checkQueueGovernor?.()?.pressureHeld, true);
      assert.equal(deps.readQueueAdmission?.(), undefined);
      held = false;
      const rows = readLedgerLines(ledger);
      // A large merge count puts 25 PRs below the adaptive bound even at the lowest memory scale.
      const merges = Array.from({ length: 120 }, (_, i) => ({ ...merged, pr_number: 100 + i }));
      writeFileSync(ledger, [...rows, ...merges].map((row) => JSON.stringify(row)).join("\n") + "\n");
      assert.equal(deps.checkQueueGovernor?.(), undefined);
      assert.equal(deps.readQueueAdmission?.()?.tier, "under_limit");
      const withoutMerges = readLedgerLines(ledger).filter((row) => row.step !== merged.step);
      writeFileSync(ledger, [...withoutMerges, opens].map((row) => JSON.stringify(row)).join("\n") + "\n");
      assert.equal(deps.checkQueueGovernor?.()?.tier, "growing");
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, resumeCommand: "rmd drain" };
    } });
  assert.equal(code, 0);
  const rows = readLedgerLines(ledger).filter((row) => row.step === "dispatch.expiring_budget");
  assert.deepEqual(rows.map((row) => [row.tier, row.extra_lanes, row.reason]), [
    ["draining", 2, "budget-left-at-reset"], ["draining", 0, "assignment-history-rotated"], ["draining", 0, "queue-pressure-held"],
    ["under_limit", 0, "queue-not-draining"], ["growing", 0, "queue-not-draining"],
  ]);
  assert.deepEqual(rows[0].providers, [{
    provider: "codex", used_percent: 70, reserve_percent: 5, usable_budget: 25, resets_at: reading.windows[0].resetsAt,
    hours_to_reset: 9, burn: 70 / 159, burn_source: "window-average", budget_per_hour: 25 / 9,
    budget_left_at_reset: 25 - 70 / 159 * 9, credits_balance: null, credits_expiry_read: false, per_build_cost: 1,
    per_build_cost_source: "implement.done", build_length_hours: 0.5, build_length_source: "dispatch.claim-to-implement.done",
    extra_lanes: 2, reason: "budget-left-at-reset",
  }]);
}

export function cashFallbackBackstopAndMissingMeasurementsHoldExtraLanes(): void {
  const reading = codex(70, 9);
  const samples = measuredBuilds(reading);
  const source = assignment([reading], selectWorkerProvider([reading]));
  const cash = (rule: string, at: number) => ({ step: "worker.assignment", ts: iso(at),
    worker_assignment: { selected: { provider: "cash" }, routing: { decision: { rule } }, cash_allowance_usd: 100_000 } });
  for (const rule of ["cash-fallback", "cash-opus-fallback", "cash-sonnet-fallback"]) {
    const held = expiringBudgetAdmission([source, ...samples, cash(rule, -1)], now, admissionOptions);
    assert.deepEqual([held.extraLanes, held.reason], [0, "recent-cash-fallback"]);
  }
  for (const row of [cash("cash-fallback", -1.01), cash("cash-fallback", 0.01), cash("mount-affinity", 0)]) {
    assert.equal(expiringBudgetAdmission([source, ...samples, row], now, admissionOptions).extraLanes, 2);
  }
  assert.equal(expiringBudgetAdmission([cash("mount-affinity", 0)], now, admissionOptions).extraLanes, 0);
  const backstop = expiringBudgetAdmission([source, ...samples], now, { ...admissionOptions, ownedOpen: 33 });
  assert.deepEqual([backstop.extraLanes, backstop.reason], [0, "wip-backstop"]);
  for (const omitted of ["implement.done", "dispatch.claim"]) {
    const held = expiringBudgetAdmission([source, ...samples.filter(({ step }) => step !== omitted)], now, admissionOptions);
    assert.deepEqual([held.extraLanes, held.reason], [0, omitted === "implement.done" ? "per-build-cost-unmeasured" : "build-length-unmeasured"]);
  }
}

export async function aDaemonLaneTargetOfOneBoundsTheExtraLanes(t: TestContext): Promise<void> {
  const root = makeTempDir("expiring-budget-lane-target");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, ["A", "B", "C"].map((id) =>
    `- id: ${id}\n  title: build ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const started: string[] = [];
  const reading = codex(70, 9);
  const expiring = expiringBudgetAdmission([assignment([reading], selectWorkerProvider([reading])), ...measuredBuilds(reading)], now, admissionOptions);
  const queueAdmission = { ...drainingReading(), expiringLanes: expiring.extraLanes };
  assert.equal(laneDispatchBudget({ laneCount: 3, queueAdmission }), 3);
  let firstPassSettled = false;
  let polls = 0;
  await runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkQueueGovernor: () => undefined,
    readQueueAdmission: () => queueAdmission,
    checkStop: () => firstPassSettled || polls >= 3 ? "finished observing first pass" : undefined,
    checkFreshness: () => ({ stale: false }),
    sleep: async () => { polls++; },
    log: (step) => { if (step === "dispatch.settled_set") firstPassSettled = true; },
    laneGovernor: {
      mode: () => "enforce", cpuCount: () => 3,
      read: () => ({ containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false, containerBasis: "unbounded",
        hostBaseAvailableMib: 4_000, hostReserveMib: 2_000, perLaneMib: 1_500, containerPressed: false }),
    },
    runOne: async (id) => {
      started.push(id);
      return { taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 };
    },
  }, { laneCount: 3, max: 3 });
  assert.equal(firstPassSettled, true);
  assert.equal(started.length, 1);
}
