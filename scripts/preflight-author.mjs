#!/usr/bin/env node
// Author-time feedback, not a substitute for the required hosted full-suite/coverage verdict.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { affectedSelectionOrFull, buildAffectedSuitesGraph, changedSymbols, fullRunTrigger, isPlanOnlyDiff,
  planOnlySelectionOrFull, readAffectedSuitesInput, readMapCanNarrow, readMapPathProblem, readMapProblem, readMapReaders, readPlanOnlyListing,
  readReadMapInput, symbollessSourceFiles } from '../src/lib/affected-suites.ts';
import { authorCiSplit, callerReachableSuites, readAuthorCiContract } from '../src/lib/ci-parity.ts';
import { authorTestRunnerArgs } from '../src/lib/test-run-timeout.ts';
import { admitStaticWork, enqueueTestSlot, lowPriorityCommand, memoryTestConcurrency, readHostLoad, readLiveStaticWork, readMemoryHeadroom,
  readVmStat, TEST_FILE_PEAK_BYTES, testRunArgv, testRunConcurrency, testSlotExecutionAllowed } from '../src/lib/test-slot.ts';
import { TYPECHECK_COLD_PEAK_BYTES } from '../src/lib/typecheck-buildinfo.ts';
import { fixedClock, systemClock } from '../src/lib/clock.ts';
import { appendPreflightCheckHistory, preflightCheckHistoryPath } from '../src/lib/preflight-check-gardener.ts';
import { configPath } from '../src/lib/config.ts';
import { writeAtomic } from '../src/lib/fs-race-safe.ts';
import { appendLedger, deriveLedgerActor } from '../src/lib/ledger.ts';
import { ledgerPathFor } from '../src/lib/ledger-path.ts';
import { wilsonInterval } from '../src/lib/model-drift.ts';
import { runBranchTaskId } from '../src/lib/remedy-effect.ts';
import { impactMapCannotPlace, readImpactArmInput } from '../src/lib/test-impact-map.ts';
import { boundedNodeTestArgs, listTestFiles, manifestEntryFor, medianMeasuredDurationMs, mergeDurations, reportManifestFallbacks, weightedDurationMs } from './test-tier-manifest.mjs';
import { closeJudgedRun, judgedNodeTestArgs, prepareJudgedRun } from './pure-test-pool.mjs';
import { isMainModule, parseArgv } from './lib/argv.mjs';
import { REPO_ROOT } from './lib/repo-root.mjs';
import { captureStepSync, AUTHOR_OUTPUT_LIMIT_BYTES, AUTHOR_STEP_RUNTIME_MS } from './lib/author-step-capture.mjs';
import { AUTHOR_RUNTIME_SAFETY_FACTOR, AUTHOR_SHUTDOWN_RESERVE_MS, runtimeBindings, readRuntimeProfile, runtimeDeadlineFit, closedDurationEvidence } from './lib/native-author-runtime.mjs';
import { authorDependencyProvenance, reprimeOwnSeedMaterialization, sameAuthorDependencyProvenance } from './lib/author-dependency-provenance.mjs';
import { AUTHOR_CONTEXT_FORMAT, observeAuthorContext, requireAuthorContext } from './lib/author-context-compatibility.mjs';
import { homedir, loadavg, tmpdir } from 'node:os';
import { accountAuthorPhases } from './lib/author-phase-accounting.mjs';
import { authorFlightKey, defaultAuthorFlightRoot, finishAuthorFlight, joinAuthorFlight } from './lib/author-single-flight.mjs';
import { AUTHOR_WORKFLOW_CONTRACT_MAX_MS, AUTHOR_WORKFLOW_CONTRACT_SUITES, authorWorkflowContractInputs } from './lib/author-workflow-contract.mjs';
import { evaluateHeadIdentityGate } from './head-identity-gate.mjs';
import { changedPathsAtRange, commitTaskTrailersAtRange, evaluateCommitTrailerGate, planTaskFilesResolver } from './acceptance-author-gate.mjs';
import { guardedAuthorEntry, MacAuthorCapacityRefusal, macAuthorMemorySeams, macAuthorRefusalReport, macAuthorTestSizing,
  readMacAuthorAdmission } from './lib/mac-author-admission.mjs';
import { readBoundedJsonFile } from './lib/coverage-disk-profile.mjs';
import { scanRepo as scanCoverageBlanking } from './coverage-session-blanking-check.mjs';
import { authorPushEligibility, failingTestsFromTap, preexistingReds, PUSH_STAGES } from './lib/author-push-eligibility.mjs';
import { authorTaskHoldLine, readTaskHoldInChild } from './lib/author-task-hold.mjs';
import { CENSUS_PARTIAL_LABEL, readCensusDeferred } from './lib/census-parent-budget.mjs';
import { AUTHOR_RULES_ANSWERED_ENV, ruleTiersVerdict, STATIC_TIER_COUNT, STATIC_TIER_MAX_MS } from './lib/author-rule-owner.mjs';
export { authorPushEligibility, failingTestsFromTap, preexistingReds } from './lib/author-push-eligibility.mjs';

/** The exit status of a run whose selection the host cannot carry: distinct from pass (0) and fail (1). */
export const OVER_CAPACITY_EXIT = 3;
const AUTHOR_SUITE_LABEL = 'preflight-author:static-and-affected';
const AUTHOR_STATIC_LABEL = 'preflight-author:static';
/** BACKSTOP: a docs freshness failure must not wait through a heavy author phase. */
export const AUTHOR_DOCS_PRECHECK_MAX_MS = 30_000;
/** Only docs-index inputs and its executable contract; deletion/rename sides remain in the diff. */
export function authorDocsIndexInputs(changedFiles) {
  return changedFiles.filter(path => (path.startsWith('docs/') && (path.endsWith('.md') || path === 'docs/docs-index.json')) ||
    path.startsWith('scripts/generate-docs-index') || path === '.github/workflows/docs-index-check.yml' || path === 'package.json');
}
/** The share of the author step runtime one affected-test run may spend: the wall time an author waits.
 *  A run from the impact map does not use it: {@link impactRunPlan} derives that run's budget. */
export const AUTHOR_WALL_SHARE = 1 / 16;
/** A suite is never priced below this, so an unmeasured file in an empty manifest is not free. */
export const AUTHOR_MIN_SUITE_COST_MS = 1000;

/** The test-slot readers' view of this host right now. On darwin the memory reading is the same
 *  vm_stat report test-slot admission reads (W1-T11891), so pre-admission sizing is never blind there. */
export function readHostCapacityInputs({ platform = process.platform, vmStat = readVmStat, load = readHostLoad,
  readFile = undefined } = {}) {
  const { cores, load1 } = load();
  return { cores, load1, headroomBytes: readMemoryHeadroom(readFile, { platform, vmStat }) };
}

const positiveInteger = (n) => Number.isSafeInteger(n) && n >= 1;

/**
 * W1-T7809 — what this host can carry, derived from the measured cores and load (testRunConcurrency),
 * the memory headroom (memoryTestConcurrency) and the author step runtime. There is no fixed suite count
 * and no fixed worker ceiling (W1-T11891): a larger host grants more workers, a smaller or busier one fewer.
 * `slotConcurrency` caps them further. Unmeasured memory is ONE worker, unless `slotAcquired` says the
 * slot's grant was measured at admission: only that real grant may stand in for the memory bound.
 */
export function hostBudget({ cores, load1, headroomBytes }, { stepRuntimeMs = AUTHOR_STEP_RUNTIME_MS,
  perFileBytes = TEST_FILE_PEAK_BYTES, slotConcurrency, slotAcquired = false } = {}) {
  const cpuWorkers = testRunConcurrency({ cores, load1 }, 1);
  const memoryWorkers = memoryTestConcurrency(headroomBytes, perFileBytes) ?? null;
  const slot = positiveInteger(slotConcurrency) ? slotConcurrency : null;
  const acquired = slotAcquired === true && slot !== null;
  const memoryBound = memoryWorkers ?? (acquired ? slot : 1);
  const bounds = [['cpu', cpuWorkers], ['memory', memoryBound], ['slot', slot ?? Infinity]];
  const workers = Math.max(1, Math.min(...bounds.map(([, n]) => n)));
  const boundBy = bounds.find(([, n]) => n === workers)?.[0] ?? 'cpu';
  const wallMs = Math.floor(stepRuntimeMs * AUTHOR_WALL_SHARE);
  return { workers, wallMs, budgetMs: workers * wallMs, wallShare: AUTHOR_WALL_SHARE,
    inputs: { cores, load1, headroomBytes: headroomBytes ?? null, perFileBytes, stepRuntimeMs,
      cpuWorkers, memoryWorkers, slotConcurrency: slotConcurrency ?? null, slotAcquired: acquired, boundBy,
      memoryBound: memoryWorkers !== null ? 'measured' : acquired ? 'acquired-slot-grant' : 'unmeasured-one-worker' } };
}

/** Why `budget`'s workers are outside its own measured bounds, or undefined (W1-T11891). `grant` is the
 *  slot now held: a budget priced against another grant is stale. */
function outsideMeasuredBounds(budget, grant) {
  const { cpuWorkers, memoryWorkers, slotConcurrency, slotAcquired } = budget.inputs ?? {};
  const workers = budget.workers;
  if (!positiveInteger(workers) || !positiveInteger(cpuWorkers) || typeof slotAcquired !== 'boolean' ||
      (memoryWorkers !== null && !positiveInteger(memoryWorkers)) ||
      (slotConcurrency !== null && !positiveInteger(slotConcurrency)) ||
      (slotAcquired && slotConcurrency === null)) return 'missing or malformed measured bound';
  if (slotAcquired && grant !== slotConcurrency) return 'stale slot grant';
  if (workers > cpuWorkers) return 'workers exceed the measured CPU bound';
  if (memoryWorkers !== null && workers > memoryWorkers) return 'workers exceed the measured memory bound';
  if (slotConcurrency !== null && workers > slotConcurrency) return 'workers exceed the slot grant';
  if (memoryWorkers === null && !slotAcquired && workers !== 1) return 'unmeasured memory admits one worker before a slot';
  return undefined;
}

/** A validated native-profile run may spend its fixed remaining deadline, not a second
 *  unrelated wall-share budget. This changes time only: CPU/memory/lease workers stay intact.
 *  The caller uses this only AFTER readRuntimeProfile has validated closed current-tree evidence. */
export function deadlineHostBudget(budget, { deadline, now = Date.now(), grant } = {}) {
  const outside = outsideMeasuredBounds(budget, grant);
  if (!Number.isFinite(deadline) || !Number.isFinite(now) || outside !== undefined ||
      !Number.isSafeInteger(budget.inputs?.stepRuntimeMs) || budget.inputs.stepRuntimeMs <= 0) {
    throw new Error(`deadline host budget: invalid fixed deadline or admitted capacity${outside ? ` (${outside})` : ''}`);
  }
  const wallMs = Math.max(0, Math.floor(Math.min(budget.inputs.stepRuntimeMs,
    deadline - now - AUTHOR_SHUTDOWN_RESERVE_MS)));
  return { ...budget, wallMs, budgetMs: budget.workers * wallMs, wallShare: null,
    source: 'validated-native-fixed-deadline',
    inputs: { ...budget.inputs, deadline, pricedAtMs: now, shutdownReserveMs: AUTHOR_SHUTDOWN_RESERVE_MS } };
}

const manifestFiles = (manifest) => (manifest?.files && typeof manifest.files === 'object' ? manifest : { files: {} });

/** The raw price of one suite: its manifest duration, an unknown file at the manifest median, never below
 *  {@link AUTHOR_MIN_SUITE_COST_MS}. */
const rawSuiteCostMs = (suite, files, median) =>
  Math.max(AUTHOR_MIN_SUITE_COST_MS, weightedDurationMs(suite, files, median));

/** The priced cost of `suites` in suite-milliseconds: {@link rawSuiteCostMs} of each, times the author runtime
 *  safety factor. It sorts the whole manifest for its median, so a caller that prices suites one by one shares it. */
export function priceSelection(suites, manifest) {
  const files = manifestFiles(manifest);
  const median = medianMeasuredDurationMs(files);
  let unmeasured = 0, total = 0;
  for (const suite of suites) {
    if (!(manifestEntryFor(files, suite) > 0)) unmeasured += 1;
    total += rawSuiteCostMs(suite, files, median);
  }
  return { suites: suites.length, unmeasured, medianMs: median, rawMs: total,
    costMs: Math.ceil(total * AUTHOR_RUNTIME_SAFETY_FACTOR), safetyFactor: AUTHOR_RUNTIME_SAFETY_FACTOR };
}

export function runtimeSelectionFit(files, manifest, profile, options) {
  reportManifestFallbacks(files, manifest);
  const current = mergeDurations(manifest, Object.fromEntries(files.map(file =>
    [file, manifestEntryFor(manifest, file)])));
  return runtimeDeadlineFit(files, current, profile, options);
}

/** Whether the priced selection fits the host budget. */
export function capacityVerdict(suites, manifest, budget) {
  const price = priceSelection(suites, manifest);
  return { fits: price.costMs <= budget.budgetMs, ...price, budgetMs: budget.budgetMs, workers: budget.workers,
    wallMs: budget.wallMs, wallShare: budget.wallShare, inputs: budget.inputs,
    budgetSource: budget.source ?? 'legacy-wall-share' };
}

/** W1-T17921: the suites that failed in pull request CI in the last week, each with the number of branches it
 *  failed on. The test gardener (src/lib/test-gardener.ts) keeps it. */
export const RECENT_RED_SUITES_PATH = 'scripts/recent-red-suites.json';
/** The share of the budget the recently red suites may use before the rest runs. */
export const AUTHOR_RECENT_RED_SHARE = 1 / 4;

/** The list `root` holds. One that is missing or cannot be read lists nothing and says why. */
export function readRecentRedSuites(root, read = readFileSync) {
  try {
    const suites = JSON.parse(read(join(root, RECENT_RED_SUITES_PATH), 'utf8'))?.suites;
    if (!suites || typeof suites !== 'object' || Array.isArray(suites) ||
        Object.values(suites).some((count) => !positiveInteger(count))) throw new Error('it does not map suites to branch counts');
    return { suites };
  } catch (error) {
    return { suites: {}, reason: error.code === 'ENOENT' ? `${RECENT_RED_SUITES_PATH} is missing`
      : `${RECENT_RED_SUITES_PATH} is unreadable: ${error.message}` };
  }
}

/**
 * The narrow subset of an over-capacity selection that fits, ordered by reach: the changed tests, then the
 * recently red suites, then the narrow candidate, then (only for an import-graph floor, never a full fallback)
 * the rest cheapest first. W1-T17921: `recentRed` maps a suite to the branches it recently failed on; those
 * suites run most branches per second of cost first, inside {@link AUTHOR_RECENT_RED_SHARE} of the budget, and
 * one that does not fit there keeps its place in its own tier. They go before the narrow candidate because that
 * one alone is often over the budget: behind it, 3 of the 20 suites most often red had a turn, before it 15.
 * `joining` names suites outside the selection that may run in that share only, so a full fallback's partial set
 * never grows past it.
 */
export function fittingSubset(suites, manifest, budget, { changed = [], narrow = [], includeRest = true, recentRed = {}, joining = [] } = {}) {
  const changedSet = new Set(changed), narrowSet = new Set(narrow);
  const tier = (suite) => (changedSet.has(suite) ? 0 : narrowSet.has(suite) ? 1 : 2);
  // Each suite is priced once, against one median: priced in every comparison, 5,100 suites took 6 CPU minutes to order.
  const files = manifestFiles(manifest), median = medianMeasuredDurationMs(files);
  const costs = new Map([...suites, ...joining].map((suite) => [suite, Math.ceil(rawSuiteCostMs(suite, files, median) * AUTHOR_RUNTIME_SAFETY_FACTOR)]));
  const cost = (suite) => costs.get(suite);
  const ordered = [...suites].filter((suite) => includeRest || tier(suite) < 2)
    .sort((a, b) => tier(a) - tier(b) || cost(a) - cost(b) || a.localeCompare(b));
  const reds = [...costs.keys()].filter((suite) => tier(suite) > 0 && recentRed[suite] > 0)
    .sort((a, b) => recentRed[b] / cost(b) - recentRed[a] / cost(a) || a.localeCompare(b));
  const kept = new Set();
  let used = 0;
  const take = (candidates, limitMs) => {
    for (const suite of candidates) {
      if (!kept.has(suite) && used + cost(suite) <= limitMs) { kept.add(suite); used += cost(suite); }
    }
  };
  take(ordered.filter((suite) => tier(suite) === 0), budget.budgetMs);
  take(reds, Math.min(budget.budgetMs, used + budget.budgetMs * AUTHOR_RECENT_RED_SHARE));
  take(ordered, budget.budgetMs);
  const ran = [...kept];
  return { ran: ran.sort(), skipped: [...suites].filter((suite) => !kept.has(suite)).sort(), costMs: used };
}

/** Where the gardener keeps every pull request run of the last week with the suites that failed in it, and where the
 *  gate measurement keeps each check's red minutes. Both are in the instance's state/ directory. */
const RED_RUNS_FILE = 'recent-red-suites.runs.json', GATE_RATES_FILE = 'gate-fire-rates.json';
/** A run in which more suites failed says nothing about any one of them, as for the list of recently red suites. */
const RED_RUN_MOST_SUITES = 250;
const TEST_SHARD_CHECK = /^(?:ci-shard|coverage-shard|test-slow-shard) \(\d+\/\d+\)$/;
/** The 95% level, as the other Wilson intervals here use. */
const RED_RATE_Z = 1.96;

/**
 * W1-T12508 — what the budget of a run from the impact map is derived from, or `{ problem }`: the pull request minutes
 * one red test check costs when CI finds it, and how often each suite of `suites` was red over the recorded runs. A
 * suite with no red takes the upper Wilson bound of the fleet's mean suite over as many runs: never seen red is not zero.
 */
export function readImpactBudgetInputs(suites, { ledger = configuredAuthorLedger, read = (path) => readFileSync(path, 'utf8') } = {}) {
  const target = ledger();
  if (typeof target?.root !== 'string') return { problem: `the cost of a CI red is not measured here: ${target?.reason ?? 'no ledger root is configured'}` };
  const state = dirname(ledgerPathFor({ root: target.root }));
  const ratesPath = join(state, GATE_RATES_FILE), runsPath = join(state, RED_RUNS_FILE);
  try {
    const report = JSON.parse(read(ratesPath));
    const checks = (report.gates ?? []).filter((gate) => TEST_SHARD_CHECK.test(gate.gate) && gate.redMinutes > 0 && Array.isArray(gate.redPrNumbers));
    const redMinutes = checks.reduce((sum, gate) => sum + gate.redMinutes, 0);
    const redPrs = new Set(checks.flatMap((gate) => gate.redPrNumbers)).size;
    if (!(redMinutes > 0) || redPrs === 0) throw new Error(`${ratesPath} prices no red test check (${report.status ?? 'no status'})`);
    const runs = JSON.parse(read(runsPath)).runs.filter((run) => run.suites.length <= RED_RUN_MOST_SUITES);
    if (runs.length === 0 || suites.length === 0) throw new Error(`${runsPath} records no usable run`);
    const current = { files: Object.fromEntries(suites.map((suite) => [suite, suite])) };
    const reds = {};
    for (const run of runs) {
      for (const suite of new Set(run.suites.map((recorded) => manifestEntryFor(current, recorded)).filter(Boolean))) reds[suite] = (reds[suite] ?? 0) + 1;
    }
    const failures = Object.values(reds).reduce((sum, count) => sum + count, 0);
    return { redCostMs: Math.round(redMinutes * 60_000 / redPrs), runs: runs.length, reds,
      fleetRate: wilsonInterval(failures / suites.length, runs.length, RED_RATE_Z).upper,
      sources: { redCostMs: `${ratesPath} at ${report.measuredAt}: ${Math.round(redMinutes)} red test-check minutes over ${redPrs} red pull request(s)`,
        suiteRedRate: `${runsPath}: ${failures} red(s) of ${Object.keys(reds).length} suite(s) over ${runs.length} recorded run(s)`,
        fleetRate: `upper Wilson bound (z ${RED_RATE_Z}) of the mean red rate of ${suites.length} suite(s) over ${runs.length} recorded run(s)` } };
  } catch (error) {
    return { problem: `the cost of a CI red is not measured here: ${error.message}` };
  }
}

/** The tiers of the impact arm an author may run, in the order they run, and what each says of a suite left to CI. */
const IMPACT_RUN_TIERS = { changed: 'a changed test', executed: 'executed a changed function body', 'path-reader': 'path-reader only',
  loader: 'names the changed code and only loads its module' };

/**
 * W1-T12508 — which suites of the impact arm run here, in relevance order, and why each other one is CI's.
 * A suite is worth its turn while its expected catch value (its red rate times what one red costs when CI finds it) is
 * above its cost (its priced runtime plus its share of the wait for the test slot). A suite that was red is never valued
 * below one that never was. The whole run may cost no more than the one red it can save, and a tier opens only when
 * every worthwhile suite before it runs, so no path reader takes the place of a suite that executed the change. The
 * changed tests, and the first suite when there are none, need only fit the host.
 * INVARIANT every-executing-suite-runs-or-is-named: each suite of `tiers` is in `ran` or in `leftToCi`.
 */
export function impactRunPlan(tiers, manifest, inputs, { narrow, present = () => true, waitMs = 0, waitSource = 'before admission: not waited yet', capacityMs = Infinity } = {}) {
  const files = manifestFiles(manifest), median = medianMeasuredDurationMs(files), named = narrow && new Set(narrow);
  const leftToCi = [], queue = [];
  for (const [suite, tier] of Object.entries(tiers)) {
    const reason = !present(suite) ? 'not in this tree: it was moved or deleted' : tier === 'map-blind' ? 'map-blind: the map cannot say what it executed'
      : tier === 'loader' && named && !named.has(suite) ? 'only loads a changed module and names nothing that changed'
        : IMPACT_RUN_TIERS[tier] === undefined ? 'only failed recently' : undefined;
    if (reason) leftToCi.push({ suite, tier, reason });
    else queue.push({ suite, tier, runtimeMs: Math.ceil(rawSuiteCostMs(suite, files, median) * AUTHOR_RUNTIME_SAFETY_FACTOR) });
  }
  const totalMs = queue.reduce((sum, row) => sum + row.runtimeMs, 0), order = Object.keys(IMPACT_RUN_TIERS);
  for (const row of queue) {
    row.costMs = Math.ceil(row.runtimeMs * (1 + waitMs / totalMs));
    row.redRate = Math.max((inputs.reds[row.suite] ?? 0) / inputs.runs, inputs.fleetRate);
    row.valueMs = Math.round(row.redRate * inputs.redCostMs);
  }
  queue.sort((a, b) => order.indexOf(a.tier) - order.indexOf(b.tier) || b.valueMs / b.costMs - a.valueMs / a.costMs || a.suite.localeCompare(b.suite));
  const ran = [];
  let costMs = 0, runtimeMs = 0, short;
  for (const row of queue) {
    const exempt = row.tier === 'changed' || ran.length === 0;
    const over = runtimeMs + row.runtimeMs > capacityMs ? `its ${row.runtimeMs} ms do not fit what this host can still run`
      : exempt ? undefined
        : row.valueMs <= row.costMs ? `its expected catch value of ${row.valueMs} ms is not above its cost of ${row.costMs} ms`
          : short !== undefined && short !== row.tier ? `a worthwhile suite of the tier "${short}" did not fit`
            : costMs + row.costMs > inputs.redCostMs ? `its ${row.costMs} ms do not fit the ${inputs.redCostMs - costMs} ms left of what one red costs` : undefined;
    if (over === undefined) {
      ran.push(row);
      costMs += row.costMs;
      runtimeMs += row.runtimeMs;
    } else {
      leftToCi.push({ suite: row.suite, tier: row.tier, reason: `${IMPACT_RUN_TIERS[row.tier]}, over budget: ${over}` });
      if (exempt || row.valueMs > row.costMs) short ??= row.tier;
    }
  }
  return { ran, leftToCi, costMs, budget: { budgetMs: inputs.redCostMs, inputs: [
    { name: 'ci-red-cost-ms', value: inputs.redCostMs, source: inputs.sources.redCostMs },
    { name: 'suite-red-rate', value: Object.fromEntries(ran.map((row) => [row.suite, row.redRate])), source: inputs.sources.suiteRedRate },
    { name: 'no-history-red-rate', value: inputs.fleetRate, source: inputs.sources.fleetRate },
    { name: 'suite-runtime-ms', value: totalMs, source: `scripts/test-tier-manifest.json times the runtime safety factor ${AUTHOR_RUNTIME_SAFETY_FACTOR}` },
    { name: 'lock-queue-wait-ms', value: waitMs, source: waitSource },
    { name: 'host-capacity-ms', value: Number.isFinite(capacityMs) ? capacityMs : null, source: 'admitted workers times the time the test step has left' },
  ] } };
}

/** W1-T12507 — the reason the shared selector's `affectedSelectionOrFull` catch gives when it could not read its input. */
export const SELECTOR_INPUT_UNREADABLE = 'full run: the selector could not read its input — ';

/** The changed paths a full run sets aside: those the selector cannot model or that its reason names; when none is, or
 *  its input could not be read, every changed path that is not itself a suite, since the selector modelled none of them. */
function setAsidePaths(changed, known, reasons, unreadable) {
  const candidates = changed.filter((file) => !known.has(file));
  if (unreadable !== undefined) return candidates;
  const named = candidates.filter((file) => fullRunTrigger([file], false) !== undefined ||
    reasons.some((reason) => reason.startsWith(`full run: ${file} `) || reason.includes(` ${file} is absent `)));
  return named.length > 0 ? named : candidates;
}

/** W1-T12507 — the suites main's read map records reading or listing `path`, when that map can speak for it. */
function mapReadersOf(readMap, path) {
  if (readMap?.map === undefined || readMapProblem(readMap) !== undefined || readMapPathProblem(readMap.map, path) !== undefined) return [];
  const { readers, listers } = readMapReaders(readMap.map, path);
  return [...readers, ...listers.map(({ suite }) => suite)];
}

/**
 * W1-T9953 / W1-T12507 — a full fallback is never run whole, nor listed whole: CI runs the full suite on every PR anyway,
 * hours sooner. The changed files the selector could not model are SET ASIDE; the bounded set is the changed tests, the
 * suites that import a set-aside file, name it, or (with a usable read map) read it, the selection `select` gives for the
 * modelled rest, and main's recent failures. Every other suite is CI's full run. A part that cannot be read is named
 * in `unavailable`, never silently empty: `unreadable` is the selector's own input error, so the rest cannot be selected.
 */
export function fullFallbackPartialSet({ root, changed, suites, fullRun, range, select, reasons = [], unreadable, readMap,
  mainFailures = [], readInput = (files) => readAffectedSuitesInput(root, files) }) {
  const known = new Set(suites);
  const setAside = fullRun ? setAsidePaths(changed, known, reasons, unreadable) : [];
  const asideSet = new Set(setAside);
  const changedTests = changed.filter((file) => known.has(file));
  const unavailable = unreadable === undefined ? [] : [`selector input could not be read: ${unreadable}`];
  const setAsideReaders = setAside.flatMap((path) => mapReadersOf(readMap, path)).filter((suite) => known.has(suite));
  if (setAside.length > 0) {
    try {
      const { files } = readInput(setAside);
      const { importers } = buildAffectedSuitesGraph(files, setAside);
      // A test file whose text names a set-aside path reads it as surely as an importer does.
      const namers = [...files.keys()].filter((file) => file.startsWith('test/') && !asideSet.has(file) &&
        setAside.some((path) => files.get(file).includes(path)));
      const seen = new Set(), queue = [...setAside, ...namers];
      while (queue.length > 0) {
        const file = queue.shift();
        if (seen.has(file)) continue;
        seen.add(file);
        if (known.has(file) && !asideSet.has(file)) setAsideReaders.push(file);
        for (const next of importers.get(file) ?? []) queue.push(next);
      }
    } catch (error) {
      unavailable.push(`set-aside readers could not be read: ${error.message}`);
    }
  }
  const rest = changed.filter((file) => !asideSet.has(file));
  let modelled = [];
  // A rest of changed suites alone is the changed tier already: asking the selector again adds nothing.
  if (setAside.length > 0 && rest.some((file) => !known.has(file)) && unreadable === undefined) {
    try {
      const restSelection = select(rest, range);
      if (restSelection.fullRun) unavailable.push(`modelled rest fell back too: ${restSelection.reasons.join('; ')}`);
      else modelled = (restSelection.narrow?.length ? restSelection.narrow : restSelection.suites).filter((suite) => known.has(suite));
    } catch (error) {
      unavailable.push(`modelled rest could not be selected: ${error.message}`);
    }
  }
  const failing = [...new Set(mainFailures.filter((suite) => known.has(suite)))].sort();
  const tiers = { changed: [...new Set(changedTests)].sort(), setAsideReaders: [...new Set(setAsideReaders)].sort(),
    modelled: [...new Set(modelled)].sort(), ...(failing.length > 0 ? { mainRecentFailures: failing } : {}) };
  return { setAside, tiers, suites: [...new Set([...tiers.changed, ...tiers.setAsideReaders, ...tiers.modelled, ...failing])].sort(),
    ...(unavailable.length > 0 ? { unavailable } : {}) };
}

/** The workload a host admission prices: the Mac's measured full-fallback rows are the static stage and fitted subset a
 *  bounded fallback runs, so it is priced by them (W1-T12953), never by the 20 GiB reserve an unknown selection keeps. */
const admittedWorkload = (selection) => (selection === 'bounded-fallback' ? 'full-fallback' : selection);

/** W1-T12507 — the one console line naming what a bounded fallback left to CI, from the receipt's `ciOwns`. */
export function ciOwnsLine({ paths, suitesLeft }) {
  return `ci owns: ${paths.length > 0 ? paths.join(', ') : 'no set-aside path'} and the ${suitesLeft} suite(s) this run did not run`;
}

/** The part of a full fallback's partial set that fits: changed tests, recently red suites, set-aside readers, then
 *  the modelled rest. Recently red suites from outside the set join it (W1-T17921), unless a run that would meet its
 *  runtime deadline without them would be refused with them. */
export function partialFittingSubset(partial, manifest, budget, { recentRed, joining, meetsDeadline = () => true }) {
  const fitting = (joined) => fittingSubset(partial.suites, manifest, budget, { changed: partial.tiers.changed,
    narrow: partial.tiers.setAsideReaders, recentRed, joining: joined });
  const subset = fitting(joining);
  const joined = new Set(joining);
  if (!subset.ran.some((suite) => joined.has(suite)) || meetsDeadline(subset.ran)) return subset;
  return { ...fitting([]), joinRefused: 'the suites outside the partial set do not fit the runtime deadline' };
}

/** The W1-T9953 sentence a full-fallback run prints, ran or not: what ran locally and what is CI's. */
export function partialSentence(ran, total, setAside) {
  return `full-fallback: PARTIAL — ran ${ran} of ${total} suite(s) chosen by reach and measured cost; CI's full run is the check for ${setAside.length > 0 ? setAside.join(', ') : 'the cause of the fallback'} and the other ${total - ran}`;
}

/** W1-T9919 — the line census-precheck prints when its suite child's time bound is the ONLY unmeasured cause
 *  (CENSUS_TIME_BOUND_LABEL in scripts/census-precheck.mjs). That backstop fires on a loaded, healthy host. */
export const CENSUS_TIME_BOUND_LINE = 'census-precheck: census suites NOT MEASURED (time bound) - ';

/** W1-T11940 — the line census-precheck prints when --skip-when-unread skips its full pass
 *  (CENSUS_FULL_PASS_SKIPPED_LABEL in scripts/census-precheck.mjs). */
export const CENSUS_FULL_PASS_SKIPPED_LINE = 'census-precheck: full pass SKIPPED (no census-read file changed) - ';

/** W1-T12511 — the author's census step runs the census COUNTS only: the census suites and the instrument-surface
 *  child are left to the required ci.yml jobs authorCiSplit names. When a job it names cannot be confirmed in
 *  ci.yml (`countsOnly` false), the step keeps the W1-T11940 full pass, skipped only when no census read changed. */
export function authorCensusPrecheckArgs(root, baseSha, countsOnly = true, parentBudgetMs = undefined) {
  return [join(root, 'scripts/census-precheck.mjs'), '--base', baseSha, countsOnly ? '--counts-only' : '--skip-when-unread',
    // W1-T10948: the full pass is told when this step will be stopped, so it defers a suite rather than lose the run.
    ...(countsOnly || parentBudgetMs === undefined ? [] : ['--parent-budget-ms', String(parentBudgetMs)])];
}

function censusAdmissionShadow(testSlot) {
  const load = loadavg();
  let concurrentHeavySteps = null;
  let wouldWaitMs = 0;
  try {
    const live = readLiveStaticWork(testSlot);
    concurrentHeavySteps = live.records?.filter((row) => row.admitted).map((row) => row.label) ?? null;
    const admission = admitStaticWork('census-suites', {
      ...testSlot, memoryBytes: TEST_FILE_PEAK_BYTES, waitBoundMs: 0, queue: false, proofCpu: undefined,
      clock: fixedClock((testSlot.clock ?? systemClock).now()), ledger: () => {},
      sleep: (ms) => {
        wouldWaitMs = ms;
        throw new Error('census shadow stops before sleeping');
      },
      log: (line) => {
        const { step, holders } = JSON.parse(line);
        if (step === 'test_slot.static_wait_bound_exceeded' || step === 'test_slot.wait_bound_exceeded' ||
            step === 'test_slot.over_capacity') {
          concurrentHeavySteps = holders;
          // A single observation can price the next poll, not when the holders will finish.
          wouldWaitMs = testSlot.pollMs ?? 5_000;
        }
      },
    });
    admission.release();
    return { outcome: admission.outcome, wouldWaitMs, concurrentHeavySteps, loadavg: load, note: admission.note };
  } catch (error) {
    return { outcome: 'unavailable', wouldWaitMs: null, concurrentHeavySteps, loadavg: load, note: String(error) };
  }
}

/** The receipt line naming each check the author path left to CI, and the job and required check that run it. */
export function leftToCiLine(rows) {
  return `left to CI: ${rows.length === 0 ? 'nothing (no ci.yml job confirmed)' : rows.map((r) => `${r.job} (${r.ciJob} as ${r.ciCheck})`).join(', ')}`;
}

/** Whether the census step skipped its full pass, and the counts it relied on, read from its own stdout line. */
export function censusFullPassNote(result) {
  const line = String(result?.stdout ?? '').split('\n').find((l) => l.startsWith(CENSUS_FULL_PASS_SKIPPED_LINE));
  if (result?.status !== 0 || result.signal || result.error || line === undefined) return { skipped: false };
  return { skipped: true, reliedOn: line.slice(CENSUS_FULL_PASS_SKIPPED_LINE.length).trim() };
}

/** Whether a census-precheck result is the one unmeasured census an author run goes on past, as pre-push does:
 *  a complete exit 2 whose stderr has that line and no other NOT MEASURED or could-not-measure line. */
export function censusTimeBoundOnly(result) {
  if (result.status !== 2 || result.signal || result.error || result.outputComplete === false) return false;
  const lines = String(result.stderr ?? '').split('\n');
  return lines.some((line) => line.startsWith(CENSUS_TIME_BOUND_LINE)) &&
    !lines.some((line) => /^census-precheck: (?:.* NOT MEASURED - |could not measure)/.test(line));
}

/** W1-T10948: the suites a census run did not start, when that is the only thing it left unmeasured (a suite stopped
 *  at its own time bound may stand beside them, as {@link censusTimeBoundOnly} allows). Undefined for any other result. */
export function censusDeferredSuites(result) {
  if (result.status !== 2 || result.signal || result.error || result.outputComplete === false) return undefined;
  const lines = String(result.stderr ?? '').split('\n');
  if (!lines.some((line) => line.startsWith(`census-precheck: ${CENSUS_PARTIAL_LABEL} - `)) ||
      lines.some((line) => /^census-precheck: (?:.* NOT MEASURED - |could not measure)/.test(line))) return undefined;
  return readCensusDeferred(result.stdout)?.map((row) => row.file);
}

export function authorEnvironment(parent) {
  const env = { ...parent, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: '' };
  // Git's repository-local environment overrides cwd, including in test subprocesses.
  // Keep transport/auth settings, but never certify a foreign HEAD, index or object store.
  for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR',
    'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE', 'GIT_NO_REPLACE_OBJECTS',
    'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_INTERNAL_SUPER_PREFIX']) delete env[key];
  return env;
}

/** W1-T17547 — the static step's head ref, only when one was declared: worker-branch-shape reads $GITHUB_HEAD_REF before
 *  the current branch, which a detached checkout does not have. Undeclared adds nothing, so an inherited value stands. */
export function declaredHeadRefEnvironment(publicationIdentity, declaredHeadRef) {
  const branch = publicationIdentity?.headRef ?? declaredHeadRef?.replace(/^refs\/heads\//, '');
  return typeof branch === 'string' && branch !== '' ? { GITHUB_HEAD_REF: branch } : {};
}

export function verifiedSuites(root, suites) {
  return [...new Set(suites)].sort().map((suite) => {
    const path = resolve(root, suite);
    if (!/^test\/.*\.test\.ts$/.test(suite) || !path.startsWith(resolve(root) + sep) ||
        !lstatSync(path).isFile()) throw new Error(`unverified test target: ${suite}`);
    return suite;
  });
}

export function completeTestResult(result) {
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  return result.status === 0 && !result.signal && !result.error && result.outputComplete !== false &&
    /^# tests [1-9][0-9]*$/m.test(output) && /^# pass [1-9][0-9]*$/m.test(output) && /^# fail 0$/m.test(output);
}

/** W1-T12842 — the ledger step each author run appends, one row per run, so the scout can count refusals and failures. */
export const AUTHOR_VERDICT_STEPS = Object.freeze({ passed: 'author_preflight.passed', failed: 'author_preflight.failed',
  refused: 'author_preflight.refused' });
/** The closed list a refused or NOT_RUN row's `refusal_class` comes from, so equal causes cluster. */
export const AUTHOR_REFUSAL_CLASSES = Object.freeze(['node-version', 'dependency-precheck', 'static-wait-bound',
  'test-slot-wait-bound', 'census-time-bound', 'lint-plan', 'affected-tests', 'disk-reserve', 'memory-pressure',
  'census-precheck', 'static-preflight', 'other']);
/** BACKSTOP: how long the row's child may take before it is killed. The verdict is printed before it starts. */
export const AUTHOR_VERDICT_WRITE_BOUND_MS = 30_000;
const AUTHOR_VERDICT_ROW_FLAG = '--append-author-verdict-row';
/** A refusal that names its class where it is raised; the message is the one the run always printed. */
const refusal = (refusalClass, message) => Object.assign(new Error(message), { refusalClass });

function capacityRefusalClass(reasons) {
  // A disk shortfall prevents admission even when pressure is also high.
  if (reasons.some((reason) => /^(?:workspaceFreeBytes|scratchFreeBytes|allocation:[^:]+):below-[^:]+-reserve$/.test(reason))) {
    return 'disk-reserve';
  }
  if (reasons.some((reason) => /^(?:pressure:(?:warning|critical|critical-or-unknown)|memory:below-measured-peak(?:-and-reserve)?|swap:below-measured-growth)$/.test(reason))) {
    return 'memory-pressure';
  }
  return 'other';
}

function staticFailureMetadata(path) {
  try {
    const summary = JSON.parse(readFileSync(path, 'utf8'));
    const failedCheck = Array.isArray(summary?.steps)
      ? summary.steps.find((step) => step?.ok === false && typeof step.name === 'string' && step.name)?.name : undefined;
    return failedCheck ? { failedCheck } : {};
  } catch (error) {
    return { failureNameUnavailable: error.message };
  }
}

function staticCheckMeasurements(path, head, rulesAnswer) {
  const summary = JSON.parse(readFileSync(path, 'utf8'));
  if (summary.headSha !== head || !Array.isArray(summary.steps)) throw new Error('static check summary does not describe this head');
  return summary.steps.flatMap(step => {
    const outcomeLine = step.detail?.split('\n', 1)[0] ?? '';
    if (outcomeLine.startsWith(`${step.name}: SKIPPED`) || outcomeLine.startsWith(`${step.name}: NOT_RUN`) ||
        (step.name === 'census-precheck' && outcomeLine.endsWith('; not run again')) ||
        (rulesAnswer && step.name === 'rule-checks')) return [];
    return [{ check: step.name, at: summary.finishedAt,
      durationMs: step.checkDurationMs ?? step.staticTiming?.durationMs ?? null,
      result: outcomeLine.includes('UNMEASURED') ? 'not-measured' : step.ok ? 'passed' : 'failed' }];
  });
}

/** The branch a run's row names: the declared publication target, else the checked-out branch; null when unreadable. */
export function authorHeadRef(root, declared, spawn = spawnSync) {
  if (typeof declared === 'string' && declared) return declared.replace(/^refs\/heads\//, '');
  const result = spawn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000,
    env: authorEnvironment(process.env) });
  const branch = result?.status === 0 && !result.error ? String(result.stdout ?? '').trim() : '';
  return branch && branch !== 'HEAD' ? branch : null;
}

/**
 * W1-T12842 — the one ledger row an author run appends, built from the receipt the run already computed.
 * A run that may push is `passed`, one that reached its end with a failed step is `failed`, every other is `refused`.
 * `first_step` is the first failed step, else the stage the run stopped before. Every refused row and every failed
 * row whose tests never ran carries a `refusal_class` from the failed gate, capacity reasons, or the refusal site.
 * `failed_check` names the failed gate's suite or check when the child recorded it. A dry run has no row.
 */
export function authorVerdictRow(receipt, { exitCode = null, headRef, refusalClass, refusalStage, capacityReasons, entryCapacity } = {}) {
  if (receipt.dryRun) return undefined;
  const steps = receipt.steps ?? [];
  const outcome = receipt.verdict === 'passed' || (receipt.verdict === 'over-capacity' && receipt.pushEligible === true) ? 'passed'
    : receipt.verdict === 'failed' ? 'failed' : 'refused';
  const ran = (name) => steps.some((step) => step.name === name || (name === 'affected-tests' && step.name === 'affected-tests-subset'));
  const failed = steps.find((step) => step.ok !== true);
  const censusTimeBound = steps.some((step) => step.name === 'census-precheck' && step.notMeasured === 'time-bound');
  const deferredStep = steps.find((step) => step.notMeasured === 'over-capacity');
  const atSite = refusalClass !== undefined;
  const firstStep = outcome === 'passed' ? null : failed?.name ?? refusalStage ?? PUSH_STAGES.find((name) => !ran(name))
    ?? (atSite ? 'receipt' : deferredStep ? deferredStep.name : censusTimeBound ? 'census-precheck' : 'affected-tests');
  const gateClass = ['census-precheck', 'static-preflight'].includes(failed?.name) ? failed.name : undefined;
  const reasons = Array.isArray(capacityReasons) ? capacityReasons.map(String) : [];
  const derivedClass = gateClass ?? (outcome === 'failed' ? (failed?.name === 'lint-plan-fast' ? 'lint-plan' : 'other')
    : reasons.length > 0 ? capacityRefusalClass(reasons)
      : atSite ? (AUTHOR_REFUSAL_CLASSES.includes(refusalClass) ? refusalClass : 'other')
        : deferredStep ? (deferredStep.name === 'census-precheck' ? 'census-precheck' : 'static-preflight')
        : ran('affected-tests') && censusTimeBound ? 'census-time-bound' : receipt.verdict === 'over-capacity' ? 'affected-tests' : 'other');
  const classed = outcome === 'refused' || (outcome === 'failed' && !ran('affected-tests'));
  const branch = typeof headRef === 'function' ? headRef() : headRef;
  const head = typeof branch === 'string' && branch ? branch : null;
  const waits = [receipt.staticAdmission?.waitedMs, Math.max(receipt.suiteQueue?.waitedMs ?? 0, receipt.testSlot?.waitedMs ?? 0)];
  // W1-T10926: each stage that waited out memory pressure, so a later run can derive its wait limit from these.
  const pressureWaits = [['entry', entryCapacity], ...(receipt.hostCapacity ?? []).map((row) => [row?.stage, row])]
    .filter(([stage, row]) => typeof stage === 'string' && Number.isFinite(row?.pressureWait?.waitedMs))
    .map(([stage, { pressureWait }]) => ({ stage, waited_ms: pressureWait.waitedMs, outcome: pressureWait.outcome,
      limit_ms: pressureWait.limitMs, limit_basis: pressureWait.limitBasis }));
  return {
    run_id: `author-preflight-${Date.parse(receipt.startedAt) || 0}`,
    task_id: (head && runBranchTaskId(head)?.taskId) || 'CLI',
    step: AUTHOR_VERDICT_STEPS[outcome],
    verdict: receipt.verdict ?? null, exit_code: exitCode, push_eligible: receipt.pushEligible === true,
    head_ref: head, head_sha: receipt.headSha ?? null, first_step: firstStep,
    ...(classed ? { refusal_class: derivedClass } : {}),
    ...(classed && gateClass && failed.failedCheck ? { failed_check: failed.failedCheck } : {}),
    ...(reasons.length > 0 ? { capacity_reasons: reasons } : {}),
    ...(receipt.failureAttribution?.counts ? { failing_at_head: receipt.failureAttribution.counts.failingAtHead,
      failing_also_at_base: receipt.failureAttribution.counts.alsoFailingAtBase,
      failing_only_at_head: receipt.failureAttribution.counts.failingOnlyAtHead,
      failing_unattributed: receipt.failureAttribution.counts.unattributed,
      ...(Array.isArray(receipt.failureAttribution.tests) ? { preexisting_reds: preexistingReds(receipt) } : {}),
      ...(receipt.failureAttribution.unattributedByCause ? { failing_unattributed_by_cause: Object.fromEntries(
        UNATTRIBUTED_CAUSES.map((cause) => [cause.replaceAll('-', '_'), receipt.failureAttribution.unattributedByCause[cause] ?? 0])) } : {}) } : {}),
    wall_ms: receipt.durationMs ?? null,
    admission_wait_ms: waits.reduce((sum, ms) => sum + (Number.isFinite(ms) && ms > 0 ? ms : 0), 0),
    ...(pressureWaits.length > 0 ? { pressure_waits: pressureWaits } : {}),
    selection: receipt.selectedArm ?? receipt.selection ?? null,
  };
}

/** Where this session's ledger root is configured: the instance config's `root`, as `rmd` resolves it. A test-runner
 *  process and a session with no instance config have none; nothing is created to find out. */
export function configuredAuthorLedger({ testRunner = Boolean(process.env.NODE_TEST_CONTEXT), configFile = configPath() } = {}) {
  if (testRunner) return { reason: 'a test-runner process has no configured ledger' };
  let config;
  try { config = JSON.parse(readFileSync(configFile, 'utf8')); }
  catch (error) {
    return { reason: error.code === 'ENOENT' ? `no instance config at ${configFile}` : `instance config unreadable: ${error.code ?? error.message}` };
  }
  const root = typeof config?.root === 'string' && config.root ? config.root : join(homedir(), 'Remudero');
  return isAbsolute(root) ? { root } : { reason: `instance config root is not an absolute path: ${root}` };
}

/** One row through the repo's ledger writer, into a `state/` that already exists: a missing state mount is never
 *  created. `tty` is the author's own terminal reading, which a child with piped stdin cannot take. */
export function appendAuthorVerdictRow({ root, line, tty } = {}, { append = appendLedger, clock } = {}) {
  if (!Object.values(AUTHOR_VERDICT_STEPS).includes(line?.step)) return { written: false, reason: 'not an author verdict row' };
  const path = ledgerPathFor({ root });
  let state;
  try { state = statSync(dirname(path)); }
  catch (error) { return { written: false, reason: `no state directory at ${dirname(path)} (${error.code ?? error.message})` }; }
  if (!state.isDirectory()) return { written: false, reason: `no state directory at ${dirname(path)}` };
  // The ceiling keeps this writer from ever starting a rotation: its bounded child may be killed part-way.
  append(path, line, { ceilingBytes: Number.MAX_SAFE_INTEGER, actor: () => deriveLedgerActor(process.env, tty === true),
    ...(clock ? { clock } : {}) });
  return { written: true, path };
}

/** The bounded child's whole run: one row read from `input`, one JSON result line on stdout. */
export function runAuthorVerdictRowChild(input) {
  let result;
  try { result = appendAuthorVerdictRow(JSON.parse(input)); }
  catch (error) { result = { written: false, reason: error?.message ?? String(error) }; }
  console.log(JSON.stringify(result));
  return 0;
}

/** The append, run in a child so it can be bounded: a ledger on a hung mount must never hang the preflight. */
export function appendAuthorVerdictRowBounded(line, root, { boundMs = AUTHOR_VERDICT_WRITE_BOUND_MS, spawn = spawnSync } = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), AUTHOR_VERDICT_ROW_FLAG], {
    cwd: REPO_ROOT, encoding: 'utf8', input: JSON.stringify({ root, line, tty: process.stdin.isTTY === true }),
    timeout: boundMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
  if (child.error?.code === 'ETIMEDOUT') return { written: false, reason: `the write did not finish within ${boundMs} ms` };
  if (child.error || child.signal || child.status !== 0) {
    return { written: false, reason: `the ledger writer ended ${child.signal ?? child.status}: ${String(child.error?.message ?? child.stderr ?? '').trim().slice(-300)}` };
  }
  return JSON.parse(child.stdout.trim().split('\n').at(-1));
}

/**
 * W1-T12842 — append this run's row to the configured ledger.
 * INVARIANT the-verdict-never-depends-on-the-ledger: nothing here is thrown, and the result is never read by the
 * verdict. A ledger that is missing, unwritable or slow costs one stderr line saying the row was not written.
 */
export function recordAuthorVerdict(receipt, { ledger = configuredAuthorLedger, append = appendAuthorVerdictRowBounded,
  log = (line) => console.error(line), boundMs = AUTHOR_VERDICT_WRITE_BOUND_MS, ...context } = {}) {
  const notWritten = (reason) => ({ written: false, reason });
  if (receipt.dryRun) return notWritten('a dry run is read-only and appends nothing');
  let result;
  try {
    const target = ledger();
    const row = typeof target?.root === 'string' ? authorVerdictRow(receipt, context) : undefined;
    result = row ? append(row, target.root, { boundMs }) : notWritten(target?.reason ?? 'no ledger root is configured');
    if (result?.written !== true) result = notWritten(result?.reason ?? 'the writer gave no result');
    else log(`author preflight: verdict row ${row.step} written to ${result.path}`);
  } catch (error) {
    result = notWritten(error?.message ?? String(error));
  }
  if (!result.written) log(`author preflight: verdict row NOT written to the ledger (${result.reason}); the verdict and exit code are unaffected`);
  return result;
}

/** The exit status one verdict maps to. */
const authorExitCode = (verdict) => (['passed', 'not-run'].includes(verdict) ? 0 : verdict === 'over-capacity' ? OVER_CAPACITY_EXIT : 1);

/** The one exit of an author run: print the verdict, fix the exit code, and only then try the ledger row. */
export function concludeAuthorRun(receipt, { announce = true, ...context } = {}) {
  if (announce) {
    console.log(`author verdict: ${receipt.verdict}; hosted full-suite/coverage remains REQUIRED, not proven by this run`);
    console.log(`author push-eligible: ${receipt.pushEligible}; ${receipt.pushEligibleReason}`);
  }
  const exitCode = authorExitCode(receipt.verdict);
  recordAuthorVerdict(receipt, { ...context, exitCode });
  return exitCode;
}

/** W1-T10926 — this host's earlier memory-pressure waits for `stage` (ms), from the rows its author runs appended.
 *  No configured ledger, or one that cannot be read, is no history: the wait limit then falls back to its sampling rule. */
export function authorPressureWaitHistory(stage, { ledger = configuredAuthorLedger, read = (path) => readFileSync(path, 'utf8'),
  log = (line) => console.error(line) } = {}) {
  const target = (ledger ?? configuredAuthorLedger)();
  if (typeof target?.root !== 'string') return [];
  let text;
  try { text = read(ledgerPathFor({ root: target.root })); }
  catch (error) {
    log(`author preflight: no pressure-wait history read (${error.code ?? error.message}); the ${stage} wait limit uses its sampling rule`);
    return [];
  }
  const waits = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"pressure_waits"')) continue;
    let row;
    try { row = JSON.parse(line); }
    catch { continue; } // A torn line names no wait; only whole rows are history.
    for (const wait of Array.isArray(row?.pressure_waits) ? row.pressure_waits : []) {
      if (wait?.stage === stage && Number.isFinite(wait.waited_ms) && wait.waited_ms >= 0) waits.push(wait.waited_ms);
    }
  }
  return waits;
}

/** The script's entry. A capacity refusal at entry never reaches `main`, so its row is appended here. */
export function runGuardedAuthor(argv, { root = REPO_ROOT, runAuthor = main, readAdmission = readMacAuthorAdmission,
  verdictLedger = {}, memory = readAdmission === readMacAuthorAdmission
    ? macAuthorMemorySeams({ pastWaits: (stage) => authorPressureWaitHistory(stage, { ledger: verdictLedger.ledger }) }) : null } = {}) {
  const startedAt = Date.now();
  let reached = false, admission, entryCapacity;
  const exitCode = guardedAuthorEntry(argv, { root, readAdmission: (...args) => (admission = readAdmission(...args)), memory,
    recordEntry: (settled) => { entryCapacity = settled; },
    runAuthor: (args, deps) => { reached = true; return runAuthor(args, { ...deps, verdictLedger: { ...verdictLedger, entryCapacity } }); } });
  if (!reached) {
    const declared = argv.find((arg) => arg.startsWith('--head-ref='))?.slice('--head-ref='.length)
      ?? (argv.includes('--head-ref') ? argv[argv.indexOf('--head-ref') + 1] : undefined);
    recordAuthorVerdict({ verdict: 'over-capacity', pushEligible: false, dryRun: false, steps: [],
      startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt },
    { ...verdictLedger, exitCode, refusalClass: 'other', refusalStage: 'entry', capacityReasons: (entryCapacity ?? admission)?.reasons, entryCapacity,
      headRef: () => authorHeadRef(root, declared) });
  }
  return exitCode;
}

/** W1-T12166 — the inputs every stage result depends on. The head names the tree, the rules and this script. */
export function authorStageReuseKey(receipt) {
  return { headSha: receipt.headSha ?? null, baseSha: receipt.baseSha ?? null, node: receipt.node ?? null,
    dependency: receipt.dependencyProvenance?.before ?? null,
    selection: receipt.selectedArm ?? receipt.selection ?? null, suites: receipt.suites ?? null };
}

/** Whether one stage of the last receipt passed and was measured. A test stage counts only when every
 *  selected suite ran and passed: an over-capacity subset is never reused. */
function stagePassedAndMeasured(step, previous) {
  if (step.ok !== true || step.notMeasured || step.exitCode !== 0 || step.signal || step.error ||
      step.diagnostics?.mayBeIncomplete !== false) return false;
  if (!step.name.startsWith('affected-tests')) return true;
  const summary = step.testSummary;
  return step.name === 'affected-tests' && previous.tiered === undefined && previous.partial === undefined &&
    Array.isArray(previous.suites) && previous.suites.length > 0 && step.judge?.complete === true &&
    summary?.pass > 0 && summary.fail === 0 && summary.cancelled === 0;
}

/** A stage failure or admission refusal does not invalidate the stages measured before it. */
function stoppedAtStageOrAdmission(previous) {
  const steps = previous.steps;
  if (typeof previous.error !== 'string' || !Array.isArray(steps) || steps.length === 0) return false;
  if (previous.verdict === 'over-capacity') {
    const capacity = previous.hostCapacity?.at(-1);
    if (previous.testSlot?.outcome === 'over_capacity' && capacity?.stage === 'suites') {
      return capacity.state === 'not-run' && previous.capacityInconclusive === true;
    }
    return capacity?.state === 'not-run' && typeof capacity.stage === 'string' &&
      previous.error.startsWith(`Mac author capacity NOT_RUN before ${capacity.stage}: `);
  }
  if (previous.verdict !== 'refused') return false;
  if (steps.at(-1)?.ok === false) return true;
  const staticNote = previous.staticAdmission?.note;
  if (previous.staticAdmission?.outcome === 'slot' && typeof staticNote === 'string' &&
      previous.error === `author static stage NOT_RUN (${staticNote})`) return true;
  const slotNote = previous.testSlot?.note;
  return previous.error === `author preflight NOT_RUN (${slotNote})` && typeof slotNote === 'string' &&
    slotNote.startsWith('NOT_RUN:');
}

/**
 * W1-T12166 — the stages of the last receipt of this checkout that a new run need not run again.
 * OBSERVED 2026-11-10..13: 11 Azure preflights failed only on suites that pass alone, and each second run
 * repeated 15 to 20 minutes of census and static work on the same commit.
 * RULE: reuse only when the last run completed or stopped at a failed stage or admission, its dependency record
 * did not change while it ran, and the head, base, Node version, dependency record and selection are all the
 * same. Reuse the stages in their order and stop at the first one that failed, did not run or was not measured:
 * every later stage runs.
 */
export function reusableAuthorStages(previous, current) {
  const none = (reason) => ({ state: 'none', reason, stages: [] });
  if (!previous || previous.unreadable) return none(`no readable last receipt (${previous?.unreadable ?? 'absent'})`);
  if (typeof previous.startedAt !== 'string') return none('the last receipt names no run start time');
  if (previous.singleFlight?.role === 'follower') return none('the last run followed another run and measured no stage of its own');
  const stageRefusal = stoppedAtStageOrAdmission(previous);
  if (previous.dryRun !== false || (previous.error !== undefined && !stageRefusal) ||
      (!['passed', 'failed', 'over-capacity'].includes(previous.verdict) && !stageRefusal)) {
    return none(`the last run ended ${previous.verdict ?? 'running'}${previous.error ? `: ${previous.error}` : ''}`);
  }
  const record = previous.dependencyProvenance;
  if (!sameAuthorDependencyProvenance(record?.before, record?.after)) return none('the last run has no unchanged dependency record');
  const before = authorStageReuseKey(previous), now = authorStageReuseKey(current);
  const differs = Object.keys(now).find((field) => now[field] === null || JSON.stringify(before[field]) !== JSON.stringify(now[field]));
  if (differs) return none(`${differs} differs from the last run`);
  const stages = [];
  for (const step of previous.steps ?? []) {
    if (!stagePassedAndMeasured(step, previous)) break;
    stages.push(step);
  }
  return { state: stages.length ? 'reused' : 'none', reason: stages.length ? `same head, base, node, dependency and selection as the run of ${previous.startedAt}`
    : 'the first stage of the last run did not pass or was not measured', runStartedAt: previous.startedAt, stages };
}

export function testSummary(output) {
  const fields = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
  const summary = Object.fromEntries(fields.map((field) => {
    const value = [...output.matchAll(new RegExp(`^# ${field} ([0-9]+)$`, 'gm'))].at(-1)?.[1];
    return [field, value === undefined ? null : Number(value)];
  }));
  return fields.every((field) => summary[field] !== null) ? summary : null;
}

/** BACKSTOP: what one nightly-artifact fetch may take in all, its GitHub pacing included. Past it the run keeps today's selection. */
export const NIGHTLY_ARTIFACT_BOUND_MS = 60_000;
/** The transport stops its own `gh` this long before the read's child is killed, so a slow download leaves no orphan. */
const NIGHTLY_ARTIFACT_MARGIN_MS = 1000;
/** One read through the transport, which owns every `gh` spawn and routes through a live broker. It runs in a child
 *  because the transport may wait its turn synchronously, which no timeout on the `gh` call bounds. */
const TRANSPORT_READ = `import(process.argv[1]).then(({ ghExec }) => {
  const { args, opts } = JSON.parse(process.argv[2]);
  process.stdout.write(ghExec(args, opts));
}).catch((error) => { process.stderr.write(String(error.stderr || error.message)); process.exitCode = 1; });`;

/** Where one account keeps the nightly artifacts its author runs fetched: its own folder under the tmp dir. */
const nightlyArtifactCache = () => join(tmpdir(), `rmd-author-nightly-${process.getuid?.() ?? 'user'}`);

/** W1-T12505 — `file` of the newest `artifact` a successful coverage-nightly run on main uploaded, as `{ path }` in
 *  `cacheDir`, or `{ problem }`: a failure is always named, never thrown. */
/** One `gh` read through the transport child, given only the time left before `deadline`; past it, nothing starts. */
function transportReader({ root, spawn, deadline, boundMs }) {
  return (args) => {
    const left = deadline - Date.now();
    if (left <= NIGHTLY_ARTIFACT_MARGIN_MS) throw new Error(`its ${boundMs} ms bound passed`);
    const opts = { cwd: root, encoding: 'utf8', timeout: left - NIGHTLY_ARTIFACT_MARGIN_MS, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] };
    const child = spawn(process.execPath, ['--import', 'tsx', '-e', TRANSPORT_READ,
      new URL('../src/lib/github-transport.ts', import.meta.url).href, JSON.stringify({ args, opts })],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: left, killSignal: 'SIGKILL' });
    if (child.status === 0 && !child.error) return child.stdout;
    throw new Error(String(child.error?.message || child.stderr || `ended ${child.signal ?? child.status}`).trim().slice(-300));
  };
}

export function fetchNightlyArtifact({ root, artifact, file, spawn = spawnSync, cacheDir = nightlyArtifactCache(),
  boundMs = NIGHTLY_ARTIFACT_BOUND_MS }) {
  const read = transportReader({ root, spawn, deadline: Date.now() + boundMs, boundMs });
  try {
    const runs = JSON.parse(read(['run', 'list', '--workflow', 'coverage-nightly.yml', '--branch', 'main', '--status', 'success',
      '--limit', '5', '--json', 'databaseId']));
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const owned = lstatSync(cacheDir);
    if (!owned.isDirectory() || (process.getuid && owned.uid !== process.getuid())) throw new Error(`${cacheDir} is not this account's folder`);
    let missed = '';
    for (const { databaseId } of runs) {
      const name = `${artifact}-${Number(databaseId)}-${file}`, path = join(cacheDir, name);
      if (existsSync(path)) return { path };
      const staging = mkdtempSync(join(cacheDir, 'rmd-download-'));
      try {
        read(['run', 'download', String(databaseId), '--name', artifact, '--dir', staging]);
        renameSync(join(staging, file), path);
        for (const old of readdirSync(cacheDir)) if (old.startsWith(`${artifact}-`) && old !== name) rmSync(join(cacheDir, old), { force: true });
        return { path };
      } catch (error) {
        missed = ` (run ${databaseId}: ${error.message})`;
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
    throw new Error(`none in the newest ${runs.length} successful run(s)${missed}`);
  } catch (error) {
    return { problem: `the nightly ${artifact} artifact could not be fetched: ${error.message}` };
  }
}

/** BACKSTOP: what reading main's recent CI failures may take in all. Past it the bounded set goes without the rest, and says so. */
export const MAIN_RECENT_FAILURES_BOUND_MS = 30_000;
/** How many of main's newest completed ci.yml runs the bounded fallback reads for failures. */
export const MAIN_RECENT_FAILURE_RUNS = 10;
/** test-with-retry.mjs names a shard's first-pass failing files on this line (GitHub prefixes a timestamp). */
const MAIN_FAILED_FILES = /^(?:\S+Z )?FLAKE-RETRY-FILES: retrying \d+ failed file\(s\)(?: uninstrumented)? — (.+)$/;

/**
 * W1-T12507 — the test files that failed on main's last `runs` completed ci.yml push runs, each with the number of those
 * runs it failed in, read the way the selector-shadow main reader reads them (src/lib/garden-registry.ts
 * `selectorShadowMainFailures`): a failed run's failed `ci-shard`/`test-slow-shard` job logs, their FLAKE-RETRY-FILES
 * line. Every read goes through the GitHub transport inside one `boundMs`. A read that fails keeps what the runs before it
 * gave and names why in `reason`; it never reads as an empty, healthy main.
 */
export function readMainRecentFailures({ root, spawn = spawnSync, boundMs = MAIN_RECENT_FAILURES_BOUND_MS, runs = MAIN_RECENT_FAILURE_RUNS }) {
  const suites = {};
  let read = 0;
  try {
    const origin = spawn('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', timeout: 5000, env: authorEnvironment(process.env) });
    const slug = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(origin?.stdout ?? '').trim());
    if (origin?.status !== 0 || !slug) throw new Error('origin names no GitHub repository');
    const repo = `repos/${slug[1]}/${slug[2]}`;
    const gh = transportReader({ root, spawn, deadline: Date.now() + boundMs, boundMs });
    const listed = JSON.parse(gh(['api', `${repo}/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=30`,
      '--jq', '[.workflow_runs[] | {id, status, conclusion}]']));
    if (!Array.isArray(listed)) throw new Error('GitHub returned no workflow-run list');
    const completed = listed.filter((run) => run?.status === 'completed' && Number.isInteger(run.id) &&
      !['cancelled', 'skipped'].includes(run.conclusion)).slice(0, runs);
    for (const run of completed) {
      if (run.conclusion !== 'success') {
        const jobs = JSON.parse(gh(['api', `${repo}/actions/runs/${run.id}/jobs?per_page=100`, '--jq', '[.jobs[] | {id, name, conclusion}]']));
        if (!Array.isArray(jobs)) throw new Error(`GitHub returned no job list for main run ${run.id}`);
        const files = new Set();
        for (const job of jobs.filter((j) => j?.conclusion === 'failure' && Number.isInteger(j.id) && /^(?:ci-shard|test-slow-shard) \(/.test(j.name ?? ''))) {
          for (const line of gh(['api', `${repo}/actions/jobs/${job.id}/logs`]).split(/\r?\n/)) {
            for (const file of MAIN_FAILED_FILES.exec(line)?.[1].split(', ') ?? []) if (file.trim()) files.add(file.trim());
          }
        }
        for (const file of files) suites[file] = (suites[file] ?? 0) + 1;
      }
      read += 1;
    }
    return { suites, runs: read };
  } catch (error) {
    return { suites, runs: read, reason: `main's recent failures could not be read after ${read} run(s): ${error.message}` };
  }
}

/** Main's recent failures for the bounded fallback. A test-runner process never reads GitHub: a suite injects its own. */
export function mainRecentFailures({ root, testRunner = Boolean(process.env.NODE_TEST_CONTEXT), read = readMainRecentFailures }) {
  if (testRunner) return { suites: {}, runs: 0, reason: 'the main recent-failure read is off under the test runner' };
  return read({ root });
}

/** Main's nightly read map as a cached file. A test-runner process never fetches: a suite that wants a map injects one. */
export function nightlyReadMap({ root, testRunner = Boolean(process.env.NODE_TEST_CONTEXT), fetch = fetchNightlyArtifact }) {
  if (testRunner) return { problem: 'the nightly read-map fetch is off under the test runner' };
  return fetch({ root, artifact: 'read-map', file: 'read-map.json' });
}

/** Main's nightly per-test impact map as a cached file; off under a test runner as {@link nightlyReadMap} is. */
export function nightlyImpactMap({ root, testRunner = Boolean(process.env.NODE_TEST_CONTEXT), fetch = fetchNightlyArtifact }) {
  if (testRunner) return { problem: 'the nightly impact-map fetch is off under the test runner' };
  return fetch({ root, artifact: 'test-impact-map', file: 'test-impact-map.json' });
}

/** W1-T12508 — the impact arm's input for `range`, with its budget. What rules the arm out is found before the map is
 *  fetched, and is named as the reason there is none, so the arm falls back to today's selection. */
function authorImpactArm(root, changed, range, run, { fetchImpactMap, readBudget }) {
  const unusable = (mapProblem) => ({ arm: { mapProblem, diffText: '', drift: { changedSinceMap: [] } } });
  const cannot = impactMapCannotPlace(changed);
  if (cannot !== undefined) return unusable(cannot);
  const budget = readBudget(listTestFiles(root));
  if (budget.problem !== undefined) return unusable(budget.problem);
  // The old side of a three-dot diff is the merge base, so the map is placed against that commit and not against main's tip.
  const [from, to] = range.split('...');
  const base = run('git', ['merge-base', from, to]), diff = run('git', ['diff', '-U0', range, '--', 'src', 'scripts', 'bin']);
  if (base.status !== 0 || diff.status !== 0) return unusable(`git could not read ${range}`);
  const { path: mapPath, problem } = fetchImpactMap({ root });
  return mapPath === undefined ? unusable(problem) : { budget, arm: readImpactArmInput(root, mapPath, base.stdout.trim(), diff.stdout, run) };
}

/**
 * W1-T12505 — the read map for `changed`, asked for only when it could narrow one of the paths, and the paths to
 * select from. Git lists a rename by its new path alone; without a map that path forces every suite, so with one the
 * old path must be selected from too when it forces a full run, or the suites that read it would be left out.
 */
function authorReadMap(root, changed, range, run, fetchReadMap) {
  if (!changed.some(readMapCanNarrow)) return { paths: changed };
  const unusable = (mapProblem) => ({ paths: changed, readMap: { mapProblem, drift: { changedSinceMap: [] } } });
  const sides = run('git', ['diff', '--name-only', '-z', '--no-renames', range]);
  if (sides.status !== 0) return unusable(`the renamed paths of ${range} could not be read`);
  const fetched = fetchReadMap({ root });
  if (fetched.path === undefined) return unusable(fetched.problem);
  const departed = sides.stdout.split('\0').filter((path) => path && !changed.includes(path) && fullRunTrigger([path]) !== undefined);
  return { paths: [...changed, ...departed], readMap: readReadMapInput(root, fetched.path, range.split('...')[0], run) };
}

/** The author selection for `changed` over `range` (`<base>...<head>`): the floor, plus the NARROW
 *  candidate (changed tests, suites naming a changed source symbol or its src/ caller, path readers,
 *  suites naming a changed file) whenever every changed source file names a symbol. A file whose
 *  hunks name none — an import-only edit, a deletion — leaves `narrow` absent, so the floor runs. */
export function authorSelection(root, changed, range, spawn = spawnSync, { fetchReadMap = nightlyReadMap,
  fetchImpactMap = nightlyImpactMap, readBudget = readImpactBudgetInputs } = {}) {
  // W1-T7809: a plan-only diff runs plan lint and the suites that read its shards, not every loadPlan caller.
  if (isPlanOnlyDiff(changed)) return planOnlySelectionOrFull(changed, () => readPlanOnlyListing(root, changed));
  const scoped = (file, args, opts = {}) => {
    const result = spawn(file, args, { cwd: root, encoding: 'utf8', maxBuffer: 100 * 1024 * 1024,
      env: authorEnvironment(process.env), ...opts });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '',
      ...(result.error ? { error: result.error.message } : {}), ...(result.signal ? { signal: result.signal } : {}) };
  };
  const { paths, readMap } = authorReadMap(root, changed, range, scoped, fetchReadMap);
  const { arm: impact, budget } = authorImpactArm(root, paths, range, scoped, { fetchImpactMap, readBudget });
  let tiers;
  impact.onArm = (arm) => { tiers = arm.tiers; };
  const mapped = { ...(readMap === undefined ? {} : { readMap }), impact };
  const selection = affectedSelectionOrFull(paths, () => {
    const diff = scoped('git', ['diff', '-U0', range, '--', 'src', 'scripts', 'bin']);
    if (diff.status !== 0) throw new Error(`git diff -U0 ${range} exited ${diff.status}: ${diff.stderr.trim().slice(0, 200)}`);
    const readFile = (path) => readFileSync(join(root, path), 'utf8');
    const symbolless = symbollessSourceFiles(changed, diff.stdout, readFile);
    if (symbolless.length > 0) return readAffectedSuitesInput(root, paths, mapped);
    const symbols = changedSymbols(diff.stdout, readFile);
    const symbolSuites = symbols.length === 0 ? [] : callerReachableSuites(symbols, root, scoped).suites;
    return readAffectedSuitesInput(root, paths, { symbolSuites, ...mapped });
  });
  const chosen = tiers === undefined ? selection : { ...selection, impactSha: impact.map.sha, impactTiers: tiers, impactBudget: budget };
  // W1-T12507: a bounded fallback asks the same map for a set-aside path's readers. It is no part of the selection's record.
  if (readMap !== undefined) Object.defineProperty(chosen, 'readMapInput', { value: readMap });
  return chosen;
}

/** Judge the publication destination, never the local branch name. Unknown is not a pass.
 *  No automatic consumer supplies the target yet; measurement is scoped to explicit caller input.
 *  `git` is the author's checked, environment-scrubbed runner, pinned to this worktree. */
export function authorPublicationIdentity({ headRef, headSha, baseSha, publicationSha }, git) {
  const scope = { headRef: headRef ?? null, headSha, baseSha };
  const refuse = (message) => ({ ...scope, state: 'refused', message });
  if (publicationSha !== undefined && publicationSha !== headSha) {
    return refuse(`publication head ${publicationSha} is not the committed author HEAD ${headSha}; validate the tree that will be published`);
  }
  if (headRef === undefined) {
    let current = '';
    try { current = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch { /* the hint is advisory; the state stays unknown-target */ }
    const hint = current && current !== 'HEAD' ? `--head-ref ${current} --head-sha ${headSha}` : '--head-ref <destination branch>';
    return { ...scope, state: 'unknown-target', message: `publication target unknown; rerun with ${hint} before publication so a head-identity refusal is caught here, not by a hosted round; identity NOT verified` };
  }
  const branch = headRef.replace(/^refs\/heads\//, '');
  if (!branch || branch === 'HEAD' || (headRef.startsWith('refs/') && !headRef.startsWith('refs/heads/'))) {
    return refuse('--head-ref must name the destination branch, optionally prefixed with refs/heads/');
  }
  scope.headRef = branch;
  scope.targetRef = `refs/heads/${branch}`;
  try {
    git(['check-ref-format', scope.targetRef]);
    // Match head-identity-gate's author-message walk and diff, at the EXACT committed SHA.
    // No bare HEAD read: a refspec may publish another commit, which this author run cannot certify.
    const headCommitMessage = git(['log', '-1', '--first-parent', '--no-merges', '--format=%B', headSha]);
    if (!headCommitMessage.trim()) return refuse('cannot read the publication head author message');
    const changedPaths = git(['diff', '--name-only', '-z', '--no-renames', `${baseSha}...${headSha}`]).split('\0').filter(Boolean);
    const result = evaluateHeadIdentityGate({ headCommitMessage, headRef: branch, changedPaths });
    return { ...scope, state: result.ok ? 'passed' : 'refused', message: result.message };
  } catch (error) {
    return refuse(`publication identity could not be measured: ${error.message}`);
  }
}

/** BACKSTOP: a catalog read may not hold the preflight; an unanswered read leaves every scope unreadable (unenforced). */
export const AUTHOR_TRAILER_OPS_READ_MS = 60_000;

const TRAILER_OPS_CHILD_SOURCE = `import { commitTaskTrailersAtRange, planTaskFilesResolver, readCommitTrailerOpsScopes } from ${JSON.stringify(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'acceptance-author-gate.mjs')).href)};
const [root, baseSha, headSha] = process.argv.slice(1);
const trailerCommits = commitTaskTrailersAtRange({ baseSha, headSha, root }) ?? [];
const scopes = await readCommitTrailerOpsScopes({ trailerCommits, taskFilesForId: planTaskFilesResolver(root), baseSha, headSha, root });
console.log(JSON.stringify([...scopes]));`;

/**
 * W1-T16438: the `[taskId, CanonicalTaskScope]` entries the gate's shared resolver reads for the branch's trailers,
 * from a child (the preflight is synchronous; the ops read is not). A child that cannot answer yields no entries, so
 * the gate names each scope unenforced rather than passing silently.
 */
export function readTrailerOpsScopesInChild({ root, baseSha, headSha }, { spawn = spawnSync, env = process.env } = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', TRAILER_OPS_CHILD_SOURCE, root, baseSha, headSha],
    { encoding: 'utf8', timeout: AUTHOR_TRAILER_OPS_READ_MS, env });
  try {
    const entries = JSON.parse(String(child.stdout).trim().split('\n').at(-1));
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

/**
 * W1-T14669 — judge the branch's commit trailers over `baseSha..headSha` as CI's squash-trailer-gate does.
 * INVARIANT one-trailer-gate: the rule is evaluateCommitTrailerGate's alone. A range or task catalog that cannot be
 * read is `unreadable`, never a pass. Commit messages and the catalog are read only when the gate asks for them.
 * W1-T16438: a trailer the public plan lacks is judged by its ops-catalog scope, through the SAME resolver CI uses
 * (acceptance-author-gate.mjs readCommitTrailerOpsScopes). Its reads are asynchronous and this function is not, so
 * `readOpsScopes` (a child read by default: readTrailerOpsScopesInChild) answers them before the gate
 * judges, and only when the gate first asks. With no reader the scope is `unreadable`: named as unenforced, as in CI.
 */
export function authorCommitTrailers({ root, headSha, baseSha }, git, { readOpsScopes } = {}) {
  const unreadable = (what) => ({ state: 'unreadable', message: `commit trailers NOT judged: ${what} could not be read` });
  const changedPaths = changedPathsAtRange({ baseSha, headSha, root, git });
  if (changedPaths === undefined) return unreadable(`the changed paths of ${baseSha}...${headSha}`);
  let messagesUnread = false, catalog, opsScopes;
  const asked = new Set();
  const trailerCommits = { *[Symbol.iterator]() {
    const read = commitTaskTrailersAtRange({ baseSha, headSha, root, git });
    messagesUnread = read === undefined;
    yield* read ?? [];
  } };
  const result = evaluateCommitTrailerGate({ trailerCommits, changedPaths, taskFilesForId: (taskId) => {
    asked.add(taskId);
    catalog ??= { filesFor: planTaskFilesResolver(root) };
    return catalog.filesFor?.(taskId);
  }, opsScopeForId: (taskId) => {
    if (!catalog?.filesFor || !readOpsScopes) return { outcome: 'unreadable' };
    opsScopes ??= new Map(readOpsScopes({ root, baseSha, headSha }));
    return opsScopes.get(taskId) ?? { outcome: 'unreadable' };
  } });
  if (messagesUnread) return unreadable(`the commit messages of ${baseSha}..${headSha}`);
  if (catalog && !catalog.filesFor) {
    return unreadable(`the task catalog (plan/tasks.yaml and its shards), needed for the files of ${[...asked].join(', ')},`);
  }
  return result.ok ? { state: 'passed', message: result.message }
    : { state: 'refused', defect: result.defect, message: `${result.defect}: ${result.message}` };
}

/** W1-T10947: an unreadable profile is an UNKNOWN one (its reason kept), never an absent or a bounded one. */
export function readAuthorProfile(root, path) {
  try { return readBoundedJsonFile(resolve(root, path)); }
  catch (error) { return { unreadable: String(error.code ?? error.message) }; }
}

/** The time `files` took at the head: their own durations when all are recorded, else the whole stage's. */
export function headFilesMs(durations, files, stageMs) {
  const own = files.map((file) => durations?.files?.[file]);
  return own.length > 0 && own.every((ms) => Number.isFinite(ms) && ms >= 0) ? own.reduce((sum, ms) => sum + ms, 0) : stageMs;
}

/** W1-T13465: same-run runner startup overhead not accounted for by the per-file durations. */
export function measureBaseStartMs(durations, stageMs, workers = 1, expectedFiles) {
  const files = durations?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files) || !Number.isFinite(stageMs) || stageMs < 0 ||
    !Number.isSafeInteger(workers) || workers < 1 || !Array.isArray(expectedFiles) || !expectedFiles.length) return undefined;
  const values = expectedFiles.map((file) => files[file]);
  if (!values.every((ms) => Number.isFinite(ms) && ms >= 0)) return undefined;
  // The head stage runs these files across its measured workers. The part of its wall time
  // not explained by one worker's share of the file durations is the observed start cost.
  return Math.max(0, stageMs - values.reduce((sum, ms) => sum + ms, 0) / workers);
}

const ATTRIBUTION_LABELS = Object.freeze({ 'also-red': 'also red at the base on this host', 'only-head': 'red only at the head' });
const ATTRIBUTION_PRINT_MAX = 200;
/** W1-T17027: why a failing test is left unattributed; the failure row counts them by these. */
const UNATTRIBUTED_CAUSES = Object.freeze(['cut-short', 'no-summary', 'lockfile-differs', 'no-merge-base', 'other']);
// A step that ran out of time reports one of these: the capture's own limit, or spawnSync's.
const RUN_TIMEOUT_CODES = Object.freeze(['ERR_AUTHOR_STEP_TIMEOUT', 'ETIMEDOUT']);

function linkAttributionDependencies(dir, tmpRoot, nodeModules, mergeBase, probe) {
  const destination = join(dir, 'node_modules');
  try {
    symlinkSync(nodeModules, destination, 'dir');
    return;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const tracked = probe(['ls-tree', '--name-only', mergeBase, '--', 'node_modules']);
  if (tracked?.status !== 0 || typeof tracked.stdout !== 'string' || tracked.stdout.trim() !== '') {
    throw new Error('the base dependency destination is tracked or could not be checked');
  }
  const entry = lstatSync(destination);
  if (entry.isSymbolicLink() && realpathSync(destination) === realpathSync(nodeModules)) return;
  if (!entry.isDirectory()) throw new Error('the base dependency destination is not the author donor or a checkout directory');
  // A post-checkout hook can prime this new worktree. Keep those dependencies in the
  // same private scratch root until its ordinary cleanup, and run with the head donor.
  renameSync(destination, join(tmpRoot, 'checkout-node-modules'));
  symlinkSync(nodeModules, destination, 'dir');
}

/**
 * W1-T13215 — say which of the head's failing tests the change caused, by running only their files again at the merge
 * base in a scratch worktree that is removed whatever happens. INVARIANT a-failure-the-change-caused-is-never-pre-existing:
 * `also-red` needs a COMPLETED base run of the same file that reported that title failing; a test that passes at the
 * base, and one in a file the base does not hold, are `only-head`; every other doubt (no merge base, a different
 * lockfile, no worktree, a run cut short, no summary, a failure the output does not name) is `unattributed` with its
 * reason. Nothing here reads or sets the verdict. `git(args)` and `runBase({ file, args, cwd, boundMs })` are the seams.
 */
export function attributeFailures({ root, baseSha, headSha, failing, unnamed = 0, headMs, ceilingMs = AUTHOR_STEP_RUNTIME_MS,
  measured, git, runBase, runnerArgs, tmp = tmpdir, nodeModules = join(root, 'node_modules'), now = Date.now }) {
  const tests = failing.map((test) => ({ file: test.file, title: test.title }));
  const open = () => tests.filter((test) => test.state === undefined);
  const mark = (list, state, reason, cause = 'other') => {
    for (const test of list) Object.assign(test, { state, reason, ...(state === 'unattributed' ? { cause } : {}) });
  };
  const settle = (cleanup = { removed: true }, base = {}) => {
    const count = (state) => tests.filter((test) => test.state === state).length + (state === 'unattributed' ? unnamed : 0);
    // W1-T17027: each unattributed test carries one cause, so a reader can tell a cut-short base run from the rest.
    const byCause = Object.fromEntries(UNATTRIBUTED_CAUSES.map((cause) => [cause,
      tests.filter((test) => test.state === 'unattributed' && test.cause === cause).length + (cause === 'other' ? unnamed : 0)]));
    return { tests, unnamed, base, cleanup, byCause, counts: { failingAtHead: tests.length + unnamed, alsoFailingAtBase: count('also-red'),
      failingOnlyAtHead: count('only-head'), unattributed: count('unattributed') } };
  };
  const probe = (args) => { const result = git(args); return result?.error || result?.signal ? undefined : result; };
  mark(open().filter((test) => test.file === null), 'unattributed', 'the failing test names no file in this checkout');
  const mergeBase = open().length === 0 ? undefined : probe(['merge-base', baseSha, headSha]);
  const mb = String(mergeBase?.stdout ?? '').trim();
  if (open().length > 0 && (mergeBase?.status !== 0 || !mb)) {
    mark(open(), 'unattributed', 'the merge base of the head and origin/main could not be read', 'no-merge-base');
    return settle();
  }
  for (const file of new Set(open().map((test) => test.file))) {
    const held = probe(['cat-file', '-e', `${mb}:${file}`]);
    if (held === undefined) mark(open().filter((test) => test.file === file), 'unattributed', 'the merge base could not be searched for this file');
    else if (held.status !== 0) mark(open().filter((test) => test.file === file), 'only-head', 'the file is not in the merge base');
  }
  if (open().length === 0) return settle();
  const lock = probe(['diff', '--quiet', mb, headSha, '--', 'package-lock.json']);
  if (lock?.status !== 0) {
    mark(open(), 'unattributed', lock?.status === 1 ? 'package-lock.json differs between the merge base and the head, so the head\'s dependencies are not the base\'s'
      : 'the lockfile of the merge base and the head could not be compared', lock?.status === 1 ? 'lockfile-differs' : 'other');
    return settle();
  }
  const files = [...new Set(open().map((test) => test.file))];
  const headKnown = Number.isFinite(headMs) && headMs > 0;
  let boundMs = Math.ceil(Math.min(ceilingMs, headKnown ? headMs : ceilingMs));
  let tmpRoot, dir, added = false, base = { mergeBase: mb, boundMs, files, headMs: headKnown ? Math.ceil(headMs) : null, startMs: null };
  try {
    // W1-T17041: macOS's temp folder is a link and the runner reports real paths, so a linked root matches no base failure.
    tmpRoot = realpathSync(mkdtempSync(join(tmp(), 'rmd-author-base-')));
    dir = join(tmpRoot, 'base');
    const add = probe(['worktree', 'add', '--detach', dir, mb]);
    added = add?.status === 0;
    if (!added) mark(open(), 'unattributed', `the scratch worktree could not be created: ${String(add?.stderr ?? 'git did not run').trim().slice(0, 200)}`);
    else {
      linkAttributionDependencies(dir, tmpRoot, nodeModules, mb, probe);
      const command = lowPriorityCommand(process.execPath, runnerArgs(files, dir));
      // W1-T13465: measured comes from the actual head stage's wall time and its file-duration report.
      if (measured !== undefined) {
        if (headKnown && Number.isFinite(measured) && measured >= 0) {
          base.startMs = Math.ceil(measured);
          boundMs = Math.ceil(Math.min(ceilingMs, headMs + base.startMs));
        } else { base.startMs = null; boundMs = Math.ceil(ceilingMs); }
      } else if (headKnown) base.startMs = 0;
      base = { ...base, boundMs };
      const incomplete = (r) => r.error || r.signal || r.status === null || r.status === undefined || r.outputComplete === false;
      const startedAt = now();
      let result = runBase({ file: command.file, args: command.args, cwd: dir, boundMs, attempt: 1 }) ?? {};
      let lastBound = boundMs, retried = false;
      // W1-T17027: only a timeout at a bound below the ceiling earns one more run, with the time the step has left.
      if (incomplete(result) && RUN_TIMEOUT_CODES.includes(result.error?.code) && boundMs < ceilingMs) {
        const retryBoundMs = Math.ceil(ceilingMs - (now() - startedAt));
        base = { ...base, retryBoundMs: retryBoundMs > 0 ? retryBoundMs : null };
        if (retryBoundMs > 0) {
          retried = true;
          lastBound = retryBoundMs;
          result = runBase({ file: command.file, args: command.args, cwd: dir, boundMs: retryBoundMs, attempt: 2 }) ?? {};
        }
      }
      const summary = testSummary(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
      if (incomplete(result)) {
        const cause = result.signal ?? result.error?.code ?? result.error?.message ?? 'no exit status';
        mark(open(), 'unattributed', `the base run was cut short (${cause}) at its bound of ${lastBound}ms (${retried
          ? `the ${ceilingMs}ms ceiling less the ${ceilingMs - lastBound}ms the first run used, after a first run cut short at ${boundMs}ms`
          : `${base.headMs === null ? 'no head duration' : `head duration ${base.headMs}ms`} + ${
            base.startMs === null ? 'no measured start cost' : `start cost ${base.startMs}ms`}, capped at ${ceilingMs}ms`})`, 'cut-short');
      } else if (summary === null) mark(open(), 'unattributed', 'the base run reported no test summary', 'no-summary');
      else {
        const named = failingTestsFromTap(`${result.stdout ?? ''}\n${result.stderr ?? ''}`, dir);
        base = { ...base, summary };
        for (const test of open()) {
          const here = named.filter((other) => other.file === test.file);
          if (here.some((other) => other.title === test.title)) mark([test], 'also-red', 'reported failing in a completed base run of the same file');
          else if (here.some((other) => other.fileLevel)) mark([test], 'unattributed', 'the file failed as a whole at the base');
          else if (named.length < summary.fail) mark([test], 'unattributed', 'the base run failed tests its output does not name');
          else mark([test], 'only-head', 'not failing in a completed base run of the same file');
        }
      }
    }
  } catch (error) {
    mark(open(), 'unattributed', `the base run could not be set up: ${error?.message ?? error}`);
  }
  let cleanup = { removed: true };
  if (added) {
    const removal = probe(['worktree', 'remove', '--force', dir]);
    if (removal?.status !== 0) cleanup = { removed: false, reason: String(removal?.stderr ?? 'git did not run').trim().slice(0, 200) };
  }
  if (tmpRoot) {
    try { rmSync(tmpRoot, { recursive: true, force: true }); }
    catch (error) { cleanup = { removed: false, reason: cleanup.reason ?? error.message }; }
    if (cleanup.removed && existsSync(tmpRoot)) cleanup = { removed: false, reason: 'the scratch directory is still present' };
  }
  if (!cleanup.removed && added) probe(['worktree', 'prune']);
  return settle({ ...cleanup, ...(tmpRoot ? { path: tmpRoot } : {}) }, base);
}

/** The lines an author run prints for an attribution: one per failing test, then the four counts. */
export function attributionLines(result) {
  const shown = result.tests.slice(0, ATTRIBUTION_PRINT_MAX).map((test) => `author attribution: ${test.file ?? '(no file)'} :: ${test.title}: ${
    ATTRIBUTION_LABELS[test.state] ?? `unattributed: ${test.reason}`}`);
  const { counts } = result;
  return [...shown, ...(result.tests.length > shown.length ? [`author attribution: ${result.tests.length - shown.length} more failing test(s) are in the receipt`] : []),
    ...(result.unnamed > 0 ? [`author attribution: ${result.unnamed} failing test(s) the output does not name: unattributed`] : []),
    ...(result.cleanup.removed ? [] : [`author attribution: scratch worktree ${result.cleanup.path ?? ''} was NOT removed (${result.cleanup.reason}); remove it by hand`]),
    `author attribution: failing at the head ${counts.failingAtHead}; also failing at the base ${counts.alsoFailingAtBase}; failing only at the head ${
      counts.failingOnlyAtHead}; unattributed ${counts.unattributed}`];
}

/**
 * W1-T13736 — whether a run on a Node other than the .nvmrc pin re-runs itself under an installed pin. Candidates, in
 * order: ~/.local/opt/node-v<pin>, its nodejs.org archive form node-v<pin>-<platform>-<arch>, then nvm's
 * versions/node/v<pin>; the first that exists and whose own --version reads v<pin> is chosen. INVARIANT
 * never-another-node: nothing here downloads or installs a Node, a candidate reading another version is never chosen,
 * and when this process already is the chosen install (the re-run child) it refuses, so the re-run happens at most once.
 */
export function pinnedNodeReexec({ pin, current, env = process.env, home = homedir(), platform = process.platform,
  arch = process.arch, execPath = process.execPath, exists = existsSync, spawn = spawnSync,
  versionOf = (path) => spawn(path, ['--version'], { encoding: 'utf8' }).stdout?.trim(), realpath = realpathSync }) {
  const nvmDir = env.NVM_DIR || join(home, '.nvm');
  const candidates = [join(home, '.local/opt', `node-v${pin}`, 'bin/node'),
    join(home, '.local/opt', `node-v${pin}-${platform}-${arch}`, 'bin/node'), join(nvmDir, 'versions/node', `v${pin}`, 'bin/node')];
  const file = `node-v${pin}-${platform}-${arch}.tar.gz`, dist = `https://nodejs.org/dist/v${pin}`;
  const sum = { darwin: 'shasum -a 256 -c -', linux: 'sha256sum -c -' }[platform];
  const install = env.NVM_DIR || exists(join(home, '.nvm', 'nvm.sh'))
    ? `nvm install ${pin} (nvm checks the download against the release's SHASUMS256.txt)`
    : sum ? `cd "$(mktemp -d)" && curl -fsSLO ${dist}/${file} && curl -fsSLO ${dist}/SHASUMS256.txt && ` +
      `grep ' ${file}$' SHASUMS256.txt | ${sum} && mkdir -p "$HOME/.local/opt" && tar -xzf ${file} -C "$HOME/.local/opt"`
      : `the nodejs.org release for ${platform}-${arch} from ${dist}/ checked against its SHASUMS256.txt`;
  // W1-T13720: name the remedy. On the fleet host the units converge installs the pin and raises
  // host-node-behind while it cannot; a bare version pair sent every lane to guess.
  const remedy = `On the fleet host the units converge (deploy/install-host-units.sh --install) installs the .nvmrc pin and raises the ` +
    `host-node-behind alert while it cannot; read its host-node: journal lines. Elsewhere, install Node ${pin}: ${install}; ` +
    `the author preflight then re-runs itself under it`;
  const prefix = `Node ${pin} required; got ${current}. `;
  const misread = [];
  for (const path of candidates) {
    if (!exists(path)) continue;
    const read = versionOf(path);
    if (read !== `v${pin}`) { misread.push(`${path} reads ${read || 'no version'}`); continue; }
    if (realpath(path) === realpath(execPath)) {
      return { candidates, refuse: `${prefix}This Node (${execPath}) is the install at ${path}, whose --version reads v${pin}; ` +
        `it is not re-run again. ${remedy}` };
    }
    return { candidates, reexec: path };
  }
  return { candidates, refuse: prefix + (misread.length ? `Not run: ${misread.join('; ')}. ` : '') + remedy };
}

/**
 * W1-T13774 — the npm CLI of the Node running this script, so a step's `npm run` and the package script's own
 * `node` both run on it. MEASURED 2026-11-18 on the operator Mac: with PATH unchanged, the pinned Node running the
 * pinned npm-cli.js still ran the script's `node` from PATH (another version), so the step also puts `binDir` first
 * on its child's PATH. The install is the directory above the bin directory, as nodejs.org archives, nvm and
 * Homebrew lay it out. An install without the CLI is refused, naming the path looked for; npm from PATH is never
 * the fallback, since it may belong to another Node.
 */
export function npmUnderRunningNode({ execPath = process.execPath, exists = existsSync } = {}) {
  const binDir = dirname(execPath), install = dirname(binDir);
  const cli = join(install, 'lib/node_modules/npm/bin/npm-cli.js');
  if (!exists(cli)) {
    return { refuse: `the running Node (${execPath}) has no npm CLI at ${cli}; reinstall the Node at ${install} from a release ` +
      `that carries lib/node_modules/npm (the nodejs.org archive and an nvm install both do), then re-run the author preflight. ` +
      `npm from PATH is not run: it may belong to another Node` };
  }
  return { file: execPath, args: [cli], binDir };
}

/** W1-T11850: one author run. A run that leads a flight publishes its end however it ends, so no follower waits on it for nothing. */
export function main(argv, deps = {}) {
  const seat = { finish() {} };
  try { return authorRun(argv, deps, seat); }
  finally {
    const error = 'the run ended before it reached a verdict';
    seat.finish({ verdict: 'refused', receiptPath: null, error, pushEligible: false, pushEligibleReason: error });
  }
}

function authorRun(argv, { root = REPO_ROOT, spawn = spawnSync, fetchReadMap = nightlyReadMap, fetchImpactMap = nightlyImpactMap, readMainFailures = mainRecentFailures,
  readBudget = (suites) => readImpactBudgetInputs(suites, { ledger: verdictLedger.ledger }),
  select = (changed, range) => authorSelection(root, changed, range, spawnSync, { fetchReadMap, fetchImpactMap, readBudget }), host, admitHost = () => undefined,
  // W1-T16665: the real sampler pairs with the real host reader; an injected `host` sizes nothing unless a test hands one in.
  macTestSizing = host === undefined ? macAuthorTestSizing : () => undefined,
  testSlot = {}, enqueueTestSlot: enqueueSuiteSlot = enqueueTestSlot, verdictLedger = {}, pinnedNode: pinnedNodeLocation = {}, npmCli: npmCliLocation = {},
  // W1-T17941: a test names its own reader, so no suite reads the live catalog.
  readTaskHold = deriveLedgerActor() === 'test' ? undefined : readTaskHoldInChild,
  // W1-T16438: likewise, a test names its own ops reader, so no suite reads the live ops catalog.
  readOpsScopes = deriveLedgerActor() === 'test' ? undefined : readTrailerOpsScopesInChild, receiptIo,
  checkHistoryPath = deriveLedgerActor() === 'test' ? null : preflightCheckHistoryPath(),
  // W1-T11850: only a run of this script's own checkout joins the account's record; a fixture root names its own `recordRoot`.
  singleFlight = root === REPO_ROOT && deriveLedgerActor() !== 'test' ? { recordRoot: defaultAuthorFlightRoot() } : undefined }, seat) {
  const { values, helpRequested } = parseArgv(argv, {
    'dry-run': { type: 'boolean' },
    deadline: { type: 'string' },
    'runtime-profile': { type: 'string' },
    'author-profile': { type: 'string' },
    'head-ref': { type: 'string' },
    'head-sha': { type: 'string' },
  }, { allowPositionals: false, helpText: 'preflight-author.mjs [--dry-run] [--head-ref <publication destination branch> [--head-sha <committed HEAD sha>]] [--deadline <ISO> --runtime-profile <path>] [--author-profile <bounded profile JSON>]: fresh-base affected tests + default static preflight; unknown publication target is NOT identity assurance; full hosted CI remains required.' });
  if (helpRequested) return 0;
  const startedAt = Date.now();
  const receipt = { version: 1, assurance: 'author-only', hostedFullSuiteAndCoverage: 'required-pending',
    startedAt: new Date(startedAt).toISOString(), node: process.version, dryRun: Boolean(values['dry-run']), steps: [], suites: [] };
  // W1-T12166: the last receipt of this checkout, read before this run replaces it.
  let previous;
  try { previous = JSON.parse(readFileSync(join(root, 'coverage/preflight-author.json'), 'utf8')); }
  catch (error) { previous = { unreadable: String(error.code ?? error.message) }; }
  let reusable = [];
  let diagnosticsRoot;
  let checksRecorded = 0;
  const recordChecks = (rulesAnswer) => {
    if (!checkHistoryPath || receipt.dryRun) return;
    const steps = receipt.steps.slice(checksRecorded);
    checksRecorded = receipt.steps.length;
    const entries = steps.flatMap(step => {
      if (step.reused || step.name === 'single-flight-follow' || step.durationMs === null) return [];
      if (step.name === 'static-preflight') {
        try { return staticCheckMeasurements(join(root, receipt.staticSummaryPath), receipt.headSha, rulesAnswer); }
        catch (error) { console.error(`author preflight: static check history unavailable (${error.message})`); }
      }
      return [{ check: step.name, at: step.finishedAt, durationMs: step.durationMs,
        result: step.notMeasured || step.error || step.signal ? 'not-measured' : step.ok ? 'passed' : 'failed' }];
    });
    try {
      appendPreflightCheckHistory(checkHistoryPath, entries.map(entry => ({ ...entry, head: receipt.headSha, selection: receipt.selection })));
    } catch (error) {
      console.error(`author preflight: check history could not be recorded (${error.message})`);
    }
  };
  // W1-T12842: the class and stage the refusal site named, when the run ends at one.
  let refusedAt = {};
  // W1-T11850: the finished run of the same identity this one took its verdict from.
  let followed;
  const deadline = values.deadline === undefined ? undefined : Date.parse(values.deadline);
  const run = (file, args, extra = {}) => spawn(file, args, {
    cwd: root, encoding: 'utf8', maxBuffer: 100 * 1024 * 1024,
    env: authorEnvironment(process.env), ...extra,
  });
  const ensureDiagnostics = () => {
    if (!diagnosticsRoot) {
      mkdirSync(join(root, 'coverage'), { recursive: true });
      diagnosticsRoot = mkdtempSync(join(root, 'coverage', 'rmd-author-'));
      receipt.diagnosticsDir = relative(root, diagnosticsRoot);
    }
  };
  const progress = (currentStep) => {
    ensureDiagnostics();
    const path = join(diagnosticsRoot, 'progress.json');
    writeFileSync(path + '.next', JSON.stringify({ ...receipt, verdict: receipt.verdict ?? 'running',
      authorPid: process.pid, currentStep, updatedAt: new Date().toISOString() }) + '\n',
    { mode: 0o600, flag: 'wx', flush: true });
    renameSync(path + '.next', path);
  };
  /** How long a step may run: its own bound, or what the deadline leaves when that is less. */
  const stepLimitMs = (phaseMaxMs) => deadline === undefined ? phaseMaxMs :
    Math.min(phaseMaxMs, Math.max(1, deadline - Date.now() - AUTHOR_SHUTDOWN_RESERVE_MS));
  /** W1-T10948: what an over-capacity step did not start. It keeps the run from ever ending `passed`. */
  const recordDeferred = (step, suites) => {
    (receipt.deferredWork ??= []).push({ step, suites, checkedBy: 'CI' });
    console.log(`${step}: PARTIAL (over capacity) — not started: ${suites.join(', ')}; CI runs them`);
  };
  const runStep = (name, args, file = process.execPath, childEnvironment = {}, phaseMaxMs = AUTHOR_STEP_RUNTIME_MS, heartbeat = undefined, cwd = root) => {
    const runtimeLimitMs = stepLimitMs(phaseMaxMs);
    progress({ name, outputLimitBytes: AUTHOR_OUTPUT_LIMIT_BYTES, runtimeLimitMs });
    const logs = { stdoutPath: join(diagnosticsRoot, `${name}.stdout.log`),
      stderrPath: join(diagnosticsRoot, `${name}.stderr.log`) };
    // Injected spawn outcomes remain an explicit diagnostic seam; production owns live pipes.
    if (spawn !== spawnSync) return run(file, args, { cwd, env: { ...authorEnvironment(process.env), ...childEnvironment } });
    const resultPath = join(diagnosticsRoot, `${name}.native-result.json`);
    // W1-T9928: a slotted step's spooler beats the slot while this loop is blocked in spawnSync.
    const result = captureStepSync(file, args, { cwd, env: { ...authorEnvironment(process.env), ...childEnvironment }, trackParent: true,
      ...logs, resultPath, runtimeMs: runtimeLimitMs, ...(heartbeat ? { heartbeat } : {}) });
    // A group that is not proven closed keeps its owner's slot: the finalizers below consult this list.
    if (!result.groupClosed) (receipt.unclosedGroups ??= []).push(name);
    return { ...result, capturedLogs: true, nativeResult: relative(root, resultPath) };
  };
  /** Free a slot or admission only once every native group run under this author is proven closed. */
  const releaseWhenClosed = (holder, what) => {
    if (receipt.unclosedGroups?.length) {
      receipt.slotRetained = { holder: what, unclosedGroups: [...receipt.unclosedGroups] };
      return;
    }
    holder?.release();
  };
  /** W1-T11850: take this run's place among the runs of its exact identity. The answer is what it follows, or undefined to measure. */
  const enterFlight = () => {
    const independent = (reason) => { receipt.singleFlight = { role: 'independent', reason }; };
    if (singleFlight === undefined) return independent('no record root for this root');
    const { key, unknown, detail } = authorFlightKey({ root, run, headSha: receipt.headSha, baseSha: receipt.baseSha,
      headRef: values['head-ref'], declaredSha: values['head-sha'], runtimeProfile: values['runtime-profile'], authorProfile: values['author-profile'] });
    if (unknown) {
      console.log(`single flight: not joined; ${unknown} is unreadable (${detail})`);
      return independent(`key-unknown: ${unknown}`);
    }
    ensureDiagnostics();
    const flight = joinAuthorFlight({ ...singleFlight, key, diagnosticsDir: diagnosticsRoot,
      deadline: deadline === undefined ? undefined : deadline - AUTHOR_SHUTDOWN_RESERVE_MS,
      onFollow: (leader) => {
        console.log(`single flight: the same run is already in flight as pid ${leader.pid} on ${leader.host} since ${leader.startedAt}; following it (${leader.diagnosticsDir})`);
        progress({ name: 'single-flight-follow', leader: { pid: leader.pid, host: leader.host, startedAt: leader.startedAt } });
      } });
    if (flight.role === 'leader') {
      receipt.singleFlight = { role: 'leader', keyDigest: flight.keyDigest, ...(flight.takenOverFrom ? { takenOverFrom: flight.takenOverFrom } : {}) };
      seat.finish = (end) => {
        seat.finish = () => {};
        const finished = finishAuthorFlight(flight, { ...end, exitCode: authorExitCode(end.verdict), censusNotMeasured: receipt.censusNotMeasured ?? null });
        if (!finished.written) console.error(`single flight: this run's end was not published (${finished.reason}); a follower measures for itself once this process ends`);
      };
      return undefined;
    }
    const { terminal, leader, waitedMs } = flight;
    receipt.singleFlight = { role: 'follower', keyDigest: flight.keyDigest, leader: leader && { pid: leader.pid, host: leader.host, startedAt: leader.startedAt },
      ...(terminal ? { consumedReceipt: terminal.receiptPath, leaderExitCode: terminal.exitCode } : { reason: flight.reason }), waitedMs };
    if (!terminal) {
      receipt.censusNotMeasured = { reason: 'single-flight', checkedBy: 'CI' };
      receipt.affectedTestsNotRunReason = `the run this one followed was not measured: ${flight.reason}`;
      throw new Error(`NOT_MEASURED: single flight ended without a usable result (${flight.reason}); record ${flight.leaderPath}. ` +
        'No census, static or test phase was started; CI runs them');
    }
    if (terminal.censusNotMeasured) receipt.censusNotMeasured = terminal.censusNotMeasured;
    receipt.affectedTestsNotRunReason = `this run followed pid ${leader.pid}, which ended ${terminal.verdict}; its receipt is ${terminal.receiptPath ?? 'unwritten'}`;
    return terminal;
  };
  const git = (args) => {
    const result = run('git', args);
    if (result.status !== 0 || result.error || result.signal) {
      throw new Error(`git ${args.join(' ')} failed: ${result.error?.message ?? result.stderr ?? result.signal}`);
    }
    return result.stdout;
  };
  const report = (name, result, ok, metadata = {}) => {
    ensureDiagnostics();
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    const logs = { stdout: join(diagnosticsRoot, `${name}.stdout.log`), stderr: join(diagnosticsRoot, `${name}.stderr.log`) };
    if (!result.capturedLogs) {
      writeFileSync(logs.stdout, stdout, { mode: 0o600, flag: 'wx' });
      writeFileSync(logs.stderr, stderr, { mode: 0o600, flag: 'wx' });
    }
    receipt.steps.push({ name, ok, ...metadata, exitCode: result.status, signal: result.signal ?? null,
      durationMs: result.durationMs ?? null, startedAt: result.startedAt ?? null, finishedAt: result.finishedAt ?? null,
      error: result.error ? { message: result.error.message, code: result.error.code ?? null } : null,
      ...(name.startsWith('affected-tests') || name === 'workflow-contract-precheck'
        ? { testSummary: testSummary(`${stdout}\n${stderr}`) } : {}),
      diagnostics: { stdout: relative(root, logs.stdout), stderr: relative(root, logs.stderr),
        stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr),
        ...(result.nativeResult ? { nativeResult: result.nativeResult } : {}),
        mayBeIncomplete: Boolean(result.error || result.signal || result.outputComplete === false) } });
    progress();
    // Keep terminal feedback small even for thousands of suites. Never rerun to recover output.
    console.log(`${name}: ${!ok ? 'FAIL' : metadata.notMeasured ? 'NOT MEASURED' : 'PASS'}; ${result.error || result.signal ? 'captured output (may be incomplete)' : 'complete output'}: ${relative(root, diagnosticsRoot)}`);
    const failures = stdout.split('\n').filter((line) => /^\s*not ok [0-9]+/.test(line));
    const replay = (text, channel) => text.split('\n').map(line => `[author ${name} ${channel}] ${line}`).join('\n') + '\n';
    if (failures.length) console.log(replay(failures.slice(0, 40).join('\n').slice(0, 4096), 'failures'));
    if (failures.length > 40) console.log(`additional failure titles in the saved log: ${failures.length - 40}`);
    process.stdout.write(replay(stdout.slice(-4096), 'stdout'));
    process.stderr.write(replay(stderr.slice(-4096), 'stderr'));
    if (result.error) console.error(`${name}: ${result.error.code ?? 'spawn-error'}: ${result.error.message}; captured logs may be incomplete`);
  };
  /** W1-T12166: take the next reusable stage when it is `name`; any other stage ends reuse for this run. */
  const reuseStage = (name) => {
    if (reusable[0]?.name !== name) {
      reusable = [];
      return undefined;
    }
    const prior = reusable.shift();
    const reused = prior.reused ?? { runStartedAt: receipt.stageReuse.runStartedAt, measuredAt: prior.startedAt ?? receipt.stageReuse.runStartedAt,
      durationMs: prior.durationMs ?? null };
    receipt.steps.push({ ...prior, durationMs: null, reused });
    receipt.stageReuse.reused.push(name);
    progress();
    console.log(`${name}: REUSED; it passed in the run of ${reused.runStartedAt} on the same head, base, node, dependency and selection`);
    return prior;
  };
  try {
    if ((values.deadline === undefined) !== (values['runtime-profile'] === undefined) ||
        (deadline !== undefined && (!Number.isFinite(deadline) || deadline <= Date.now()))) {
      throw new Error('runtime admission requires a future ISO deadline and a native runtime profile together');
    }
    const pinnedNode = readFileSync(join(root, '.nvmrc'), 'utf8').trim().replace(/^v/, '');
    // W1-T13736: off the pin, re-run this script under an installed pin with the same flags, arguments and environment.
    if (process.versions.node !== pinnedNode) {
      const located = pinnedNodeReexec({ spawn, ...pinnedNodeLocation, pin: pinnedNode, current: process.versions.node });
      if (located.refuse !== undefined) throw refusal('node-version', located.refuse);
      console.log(`author preflight: Node ${process.versions.node} is not the .nvmrc pin ${pinnedNode}; re-running under Node ${pinnedNode} at ${located.reexec}`);
      const child = spawn(located.reexec, [...process.execArgv, fileURLToPath(import.meta.url), ...argv], { stdio: 'inherit', env: process.env });
      if (child.error) throw new Error(`the re-run under Node ${pinnedNode} (${located.reexec}) could not start: ${child.error.message}`);
      if (child.signal) throw new Error(`the re-run under Node ${pinnedNode} (${located.reexec}) ended by signal ${child.signal}`);
      return child.status;
    }
    // Turning worktreeConfig on removes Git's main-worktree-only exception for these keys.
    // A suite can enable it midway through validation and poison every sibling checkout.
    // Admit the topology, never migrate an operator's shared Git configuration here.
    receipt.gitTopology = { state: 'unknown', reads: [] };
    const inside = git(['rev-parse', '--is-inside-work-tree']).trim();
    if (inside !== 'true') {
      if (inside === 'false') receipt.gitTopology.state = 'not-worktree';
      throw new Error('a readable Git working tree is required before author selection or validation');
    }
    const commonValue = (key, boolean = false) => {
      const result = run('git', ['config', '--local', ...(boolean ? ['--type=bool'] : []), '--get', key]);
      receipt.gitTopology.reads.push({ key, status: result.status, signal: result.signal ?? null,
        error: result.error?.message ?? null });
      if (result.error || result.signal || ![0, 1].includes(result.status) ||
          (result.status === 1 && result.stdout?.trim())) {
        const reason = result.error?.message ?? (result.signal ? `signal ${result.signal}`
          : result.stderr?.trim() || `exit ${result.status}`);
        throw new Error(`shared Git ${key} is unreadable: ${reason}`);
      }
      if (result.status === 1) return undefined;
      const value = result.stdout.trim();
      if (boolean && !['true', 'false'].includes(value)) throw new Error(`shared Git ${key} is ambiguous`);
      return value;
    };
    const bare = commonValue('core.bare', true), worktree = commonValue('core.worktree');
    receipt.gitTopology.sharedCoreBare = bare ?? 'absent';
    receipt.gitTopology.sharedCoreWorktree = worktree === undefined ? 'absent' : 'present';
    if (bare === 'true' || worktree !== undefined) {
      receipt.gitTopology.state = 'hazardous-common-config';
      throw new Error('shared Git core.bare=true or core.worktree requires an owned, idle worktreeConfig migration before author validation; this gate does not change shared configuration');
    }
    receipt.gitTopology.state = 'safe';
    if (git(['status', '--porcelain', '--untracked-files=normal']).trim()) {
      throw new Error('commit the author tree first; an uncommitted or untracked change is not covered by its HEAD receipt');
    }
    git(['fetch', 'origin', 'main']);
    receipt.headSha = git(['rev-parse', 'HEAD']).trim();
    receipt.baseSha = git(['rev-parse', 'origin/main']).trim();
    if (![receipt.headSha, receipt.baseSha].every((sha) => /^[a-f0-9]{40}$/.test(sha))) throw new Error('unresolved head or base SHA');
    // A boundary can hide historical controls or make git show render the whole tree.
    // A successful ordinary fetch does not prove it removed that boundary.
    receipt.gitHistory = { state: 'unknown' };
    const shallow = git(['rev-parse', '--is-shallow-repository']).trim();
    if (shallow === 'true') {
      receipt.gitHistory.state = 'shallow';
      throw new Error('complete Git history required before author selection or validation; inspect the owned checkout and run git fetch --unshallow before a distinct admitted run');
    }
    if (shallow !== 'false') throw new Error('Git history completeness is unavailable; author selection and expensive validation were not started');
    receipt.gitHistory.state = 'complete';
    receipt.publicationIdentity = authorPublicationIdentity({ headRef: values['head-ref'],
      publicationSha: values['head-sha'], headSha: receipt.headSha, baseSha: receipt.baseSha }, git);
    console.log(`publication identity: ${receipt.publicationIdentity.state}; ${receipt.publicationIdentity.message}`);
    if (receipt.publicationIdentity.state === 'refused') {
      receipt.affectedTestsNotRunReason = 'publication identity refused; no selection, dependency, census, heavy slot, static or test phase was started';
      throw new Error(receipt.publicationIdentity.message);
    }
    receipt.changedFiles = git(['diff', '--name-only', '-z', `${receipt.baseSha}...${receipt.headSha}`]).split('\0').filter(Boolean);
    if (receipt.changedFiles.length === 0) throw new Error('empty author diff: nothing to verify');
    receipt.affectedTestsNotRunReason = 'coverage blanking refused before selection; changed-test evidence must be readable';
    const changedTests = receipt.changedFiles.filter(file => file.startsWith('test/') && file.endsWith('.ts'))
      .filter(file => {
        try {
          lstatSync(join(root, file));
          return true;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          // A missing working-tree file is a deletion only with positive committed-tree evidence.
          if (git(['ls-tree', '--name-only', '-z', receipt.headSha, '--', file]) === '') return false;
          throw error;
        }
      });
    receipt.coverageBlankingPrecheck = scanCoverageBlanking(root, changedTests);
    if (receipt.coverageBlankingPrecheck.defects.length || receipt.coverageBlankingPrecheck.suspects.length) {
      throw new Error('coverage blanking refused before selection; see coverageBlankingPrecheck findings');
    }
    delete receipt.affectedTestsNotRunReason;
    receipt.commitTrailers = authorCommitTrailers({ root, headSha: receipt.headSha, baseSha: receipt.baseSha }, git, { readOpsScopes });
    console.log(`commit trailers: ${receipt.commitTrailers.state}; ${receipt.commitTrailers.message}`);
    if (receipt.commitTrailers.state !== 'passed') {
      receipt.affectedTestsNotRunReason = `commit trailers ${receipt.commitTrailers.state}; no selection, dependency, census, heavy slot, static or test phase was started`;
      throw new Error(receipt.commitTrailers.message);
    }
    const ownTask = readTaskHold && commitTaskTrailersAtRange({ baseSha: receipt.baseSha, headSha: receipt.headSha, root, git })?.at(0)?.taskId;
    const holdLine = ownTask && authorTaskHoldLine(ownTask, readTaskHold(ownTask, values['head-ref']));
    if (holdLine) console.warn(holdLine);
    const selection = select(receipt.changedFiles, `${receipt.baseSha}...${receipt.headSha}`);
    // The narrow selection runs when it was computed and names a suite; else the floor; else all.
    const narrow = selection.fullRun ? undefined : selection.narrow;
    receipt.floorSize = selection.fullRun ? null : selection.suites.length;
    receipt.narrowSize = narrow === undefined ? null : narrow.length;
    // W1-T12507: the selector's full run (or an empty floor) is BOUNDED here, never listed whole; CI keeps the full run.
    receipt.selection = selection.fullRun ? 'bounded-fallback' : selection.planOnly ? 'plan-only' : narrow?.length ? 'affected-narrow'
      : selection.suites.length > 0 ? 'affected-floor' : 'bounded-fallback';
    receipt.reasons = selection.reasons;
    // W1-T12508: the impact arm is the selection whenever it speaks and names a suite that can run here.
    const present = (suite) => existsSync(join(root, suite));
    const impact = !selection.fullRun && selection.impactFallback === undefined ? selection.impactTiers : undefined;
    let manifest = { files: {} };
    try { manifest = JSON.parse(readFileSync(join(root, 'scripts/test-tier-manifest.json'), 'utf8')); }
    catch (error) { receipt.manifestUnavailable = error.message; }
    const planImpact = (measured) => impactRunPlan(impact, manifest, selection.impactBudget, { narrow, present, ...measured });
    const recordImpactPlan = (plan) => { receipt.impactBudget = plan.budget; receipt.suitesLeftToCi = plan.leftToCi; };
    // Priced before the wait for the slot is known; the tests are planned again once it is.
    let impactPlan = impact && planImpact();
    if (impactPlan?.ran.length > 0) {
      recordImpactPlan(impactPlan);
      receipt.selection = 'affected-impact';
      Object.assign(receipt, { impactSha: selection.impactSha, impactDistance: selection.impactDistance, floorLeftToCi: true });
    } else {
      if (impactPlan) receipt.impactFallback = 'the impact arm names no suite this run could place';
      else if (selection.impactFallback !== undefined) receipt.impactFallback = selection.impactFallback;
      impactPlan = undefined;
    }
    // W1-T12505: which read map chose the readers, or why none did.
    if (selection.readMapSha !== undefined) receipt.readMapSha = selection.readMapSha;
    if (selection.readMapFallback !== undefined) receipt.readMapFallback = selection.readMapFallback;
    if (!selection.fullRun && receipt.selection === 'bounded-fallback') receipt.reasons = [...selection.reasons, 'empty affected floor: refusing a zero-test green'];
    let partial;
    // The suites this checkout holds: only counted, so the receipt can say how many are CI's.
    let inventory = 0;
    if (receipt.selection === 'bounded-fallback') {
      const known = listTestFiles(root);
      inventory = known.length;
      if (inventory === 0) throw new Error('no verified test files in the checkout');
      const unreadable = selection.fullRun ? selection.reasons.find((reason) => reason.startsWith(SELECTOR_INPUT_UNREADABLE))
        ?.slice(SELECTOR_INPUT_UNREADABLE.length) : undefined;
      const failing = readMainFailures({ root });
      receipt.mainRecentFailures = { runs: failing.runs, listed: Object.keys(failing.suites).length, ...(failing.reason ? { reason: failing.reason } : {}) };
      partial = fullFallbackPartialSet({ root, changed: receipt.changedFiles, suites: known, fullRun: Boolean(selection.fullRun),
        range: `${receipt.baseSha}...${receipt.headSha}`, select, reasons: selection.reasons, unreadable,
        readMap: selection.readMapInput, mainFailures: Object.keys(failing.suites) });
      partial.mainFailureRuns = failing.suites;
      const unread = [...(partial.unavailable ?? []), ...(failing.reason ? [failing.reason] : [])];
      receipt.bounded = { cause: unreadable !== undefined ? 'unreadable-input' : selection.fullRun ? 'unmodelled-path' : 'empty-floor',
        setAside: partial.setAside, tiers: partial.tiers, ...(unread.length > 0 ? { unreadable: unread } : {}) };
      if (partial.suites.length === 0) receipt.reasons = [...receipt.reasons, 'empty bounded set: refusing a zero-test green'];
      receipt.ciOwns = { paths: partial.setAside, suitesLeft: inventory };
    }
    receipt.suites = verifiedSuites(root, partial ? partial.suites
      : impactPlan ? Object.keys(impact).filter(present) : receipt.selection === 'affected-narrow' ? narrow : selection.suites);
    // A plan-only selection may name no suite: plan lint is then its whole check, and it says so. A bounded set
    // that names none goes on to refuse a zero-test green where its tests would run, as an empty floor always has.
    if (receipt.suites.length === 0 && !['plan-only', 'bounded-fallback'].includes(receipt.selection)) throw new Error('no verified test files in the checkout');
    if (receipt.readMapSha) console.log(`author read map: ${receipt.readMapSha} chose the suites that read a changed deploy/ or json file`);
    if (receipt.readMapFallback) console.log(`author read map: not used; ${receipt.readMapFallback}`);
    if (impactPlan) {
      console.log(`author impact map: ${receipt.impactSha}, ${receipt.impactDistance} commit(s) behind the base, chose the suites; the module floor of ${receipt.floorSize} suite(s) is left to CI`);
    } else if (receipt.impactFallback) console.log(`author impact map: not used; ${receipt.impactFallback}`);
    console.log(`author selection: ${receipt.selection}, ${receipt.suites.length} suite(s) (floor ${receipt.floorSize ?? 'full'}, narrow ${receipt.narrowSize ?? 'none'}); head=${receipt.headSha}, base=${receipt.baseSha}`);
    // W1-T9953: name why, and set aside what forced it; the bounded set is all that may run locally.
    if (partial) {
      for (const reason of receipt.reasons) console.log(`bounded-fallback because: ${reason}`);
      for (const why of receipt.bounded.unreadable ?? []) console.log(`bounded-fallback set: ${why}`);
    }
    // W1-T17921: the suites that recently went red in CI, which an over-budget selection runs early.
    const recentRed = readRecentRedSuites(root);
    receipt.recentRed = { listed: Object.keys(recentRed.suites).length, ran: 0, ...(recentRed.reason ? { reason: recentRed.reason } : {}) };
    if (recentRed.reason) console.log(`recently red suites: not used; ${recentRed.reason}`);
    // A repo-wide count suite imports nothing that names the change, so no reach arm puts it in the selection.
    const reached = new Set(partial ? partial.suites : receipt.suites);
    const joining = Object.keys(recentRed.suites).filter((suite) => !reached.has(suite) && existsSync(join(root, suite)));
    if (values['dry-run']) receipt.singleFlight = { role: 'independent', reason: 'dry-run' };
    else {
      let dependencyBefore=authorDependencyProvenance(root);
      // W1-T11468: a checkout's own seed materialization behind its lockfile is re-primed once, then re-checked.
      const reprime=reprimeOwnSeedMaterialization(root,dependencyBefore,{run});
      if(reprime){dependencyBefore=reprime.after;console.log(`dependency re-prime: exit ${reprime.record.status}; ${reprime.record.firstLine}`);}
      receipt.dependencyProvenance={before:dependencyBefore,...(reprime?{reprime:reprime.record}:{}),assurance:'metadata/tool precheck, not cached-test permission'};
      if(dependencyBefore.state!=='present')throw refusal('dependency-precheck',`installed dependency precheck unavailable: ${dependencyBefore.reason}; expensive validation not started`);
      // Production phases only: an injected spawn is a diagnostic seam with no native slot to bind.
      const nativeBoundary = spawn === spawnSync;
      const sourceBefore = nativeBoundary ? observeAuthorContext({ root, git, dependency: () => dependencyBefore }).source : undefined;
      let boundContext;
      // The acquired test slot; assigned at admission, read when the native context is observed.
      let slot;
      const observeContext = () => observeAuthorContext({ root, git, slot,
        allocations: { diagnostics: diagnosticsRoot, scratch: tmpdir(), workspace: root } });
      /** The exact head/tree, dependencies, slot owner and allocation filesystems the phase is bound to. */
      const requireNativeContext = (intent) => {
        if (!nativeBoundary) return;
        try {
          if (!boundContext) {
            const first = observeContext();
            boundContext = { format: AUTHOR_CONTEXT_FORMAT, source: sourceBefore, dependency: dependencyBefore,
              owner: first.owner, allocations: first.allocations };
            requireAuthorContext(boundContext, first, intent);
          } else requireAuthorContext(boundContext, observeContext(), intent);
        } catch (error) {
          receipt.affectedTestsNotRunReason = `${error.message}; no native phase was started or reused`;
          throw error;
        }
        receipt.nativeContext = { format: AUTHOR_CONTEXT_FORMAT, intent, compatible: true, head: boundContext.source.head,
          tree: boundContext.source.tree, ownerNonce: boundContext.owner.ownerNonce,
          allocations: Object.keys(boundContext.allocations) };
      };
      const { stages, ...stageReuse } = reusableAuthorStages(previous, receipt);
      receipt.stageReuse = { ...stageReuse, reused: [] };
      reusable = stages;
      console.log(`stage reuse: ${stageReuse.state}; ${stageReuse.reason}`);
      // A reused census passed measured: it was never time-bound and its full-pass note is the one it printed.
      // W1-T12511: what this run leaves to CI, confirmed against this tree's ci.yml; the static child derives the same split.
      const ciSplit = authorCiSplit(readAuthorCiContract(root));
      receipt.leftToCi = ciSplit.leftToCi;
      receipt.authorPathKept = ciSplit.kept;
      console.log(leftToCiLine(ciSplit.leftToCi));
      for (const { job, reason } of ciSplit.kept) console.log(`kept on the author path: ${job} — ${reason}`);
      // W1-T11850: an identical run in flight answers for this one; it starts no census, static or test child of its own.
      followed = enterFlight();
      let censusOk = false, censusTimeBound = false, censusDeferred;
      if (followed) {
        const ok = ['passed', 'over-capacity'].includes(followed.verdict), finishedAt = Date.now();
        const notMeasured = followed.censusNotMeasured?.reason ?? (followed.verdict === 'over-capacity' ? 'over-capacity' : undefined);
        report('single-flight-follow', { status: ok ? 0 : followed.exitCode, durationMs: receipt.singleFlight.waitedMs,
          startedAt: new Date(finishedAt - receipt.singleFlight.waitedMs).toISOString(), finishedAt: new Date(finishedAt).toISOString(),
          stdout: `${receipt.affectedTestsNotRunReason}\n`, stderr: '' }, ok, notMeasured ? { notMeasured } : {});
      } else {
        const censusReused = Boolean(reuseStage('census-precheck'));
        if (!censusReused && !ciSplit.censusCountsOnly) receipt.censusAdmissionShadow = censusAdmissionShadow(testSlot);
        const census = censusReused ? { status: 0 } : runStep('census-precheck', authorCensusPrecheckArgs(root, receipt.baseSha, ciSplit.censusCountsOnly,
          stepLimitMs(AUTHOR_STEP_RUNTIME_MS)));
        receipt.censusFullPass = censusReused ? previous.censusFullPass ?? { skipped: false } : censusFullPassNote(census);
        if (receipt.censusFullPass.skipped) console.log(`census full pass SKIPPED - ${receipt.censusFullPass.reliedOn}`);
        censusTimeBound = censusTimeBoundOnly(census);
        censusDeferred = censusDeferredSuites(census);
        censusOk = (census.status === 0 || censusTimeBound || censusDeferred !== undefined) && !census.signal && !census.error;
        const failedSuite = !censusOk && /^  census-suite: (test\/.+?) fails — /m.exec(census.stderr ?? '')?.[1];
        if (!censusReused) report('census-precheck', census, censusOk, censusDeferred ? { notMeasured: 'over-capacity' } : censusTimeBound ? { notMeasured: 'time-bound' }
          : failedSuite ? { failedCheck: failedSuite } : {});
        if (censusDeferred) recordDeferred('census-precheck', censusDeferred);
        if (censusTimeBound) {
          receipt.censusNotMeasured = { reason: 'time-bound', checkedBy: 'CI' };
          console.log('census suites NOT MEASURED (time bound) — CI runs them');
        } else if (!censusDeferred && (census.status === 2 || census.signal || census.error || census.status === null)) {
          throw new Error('census precheck could not measure the author tree; expensive validation was not started');
        }
      }
      if (censusOk) {
        const workflowInputs = authorWorkflowContractInputs(receipt.changedFiles);
        receipt.workflowContractPrecheck = { required: workflowInputs.length > 0, inputs: workflowInputs, suites: [] };
        if (workflowInputs.length > 0) receipt.workflowContractPrecheck.suites = verifiedSuites(root, AUTHOR_WORKFLOW_CONTRACT_SUITES);
        if (workflowInputs.length > 0 && !reuseStage('workflow-contract-precheck')) {
          const suites = receipt.workflowContractPrecheck.suites;
          // This fixed, cheap contract runs before any heavy admission or capacity truncation.
          // R-50 walks all workflows, including new names with no literal reader hit.
          const judged = prepareJudgedRun();
          const command = lowPriorityCommand(process.execPath, judgedNodeTestArgs(authorTestRunnerArgs(boundedNodeTestArgs(['--test', '--test-reporter=tap',
            '--test-concurrency=1', '--import', 'tsx', '--import', './test/setup/tmp-hygiene.ts', ...suites], root), suites, undefined), judged.args));
          const result = runStep('workflow-contract-precheck', command.args, command.file, judged.env, AUTHOR_WORKFLOW_CONTRACT_MAX_MS);
          const judge = closeJudgedRun(judged, suites, { status: result.status ?? 1, root,
            role: 'workflow-contract-precheck', prefix: 'preflight-author' });
          const ok = completeTestResult(result) && judge.verdict.complete;
          report('workflow-contract-precheck', result, ok, { inputs: workflowInputs, suites,
            priority: command.priority, runtimeBoundMs: AUTHOR_WORKFLOW_CONTRACT_MAX_MS,
            judge: { complete: judge.verdict.complete, given: judge.verdict.given,
              reported: judge.verdict.reported, unreported: judge.verdict.missing.slice(0, 20),
              lastStarted: judge.verdict.lastStarted, exitSite: judge.verdict.exitSite } });
          if (!ok) {
            receipt.affectedTestsNotRunReason = 'workflow-contract-precheck did not succeed; no heavy slot/static/test phase was started';
            throw new Error('changed workflow inputs failed the cache/timeout contracts; see workflow-contract-precheck');
          }
        }
        const docsInputs = authorDocsIndexInputs(receipt.changedFiles);
        receipt.docsIndexPrecheck = { required: docsInputs.length > 0, inputs: docsInputs };
        if (docsInputs.length > 0) {
          // Execute the SAME governed package commands as hosted docs-index-check,
          // before claiming a heavyweight slot. Never fix generated output inside a gate.
          for (const script of ['docs-index:check', 'docs-index:check-paths']) {
            if (reuseStage(`docs-index-precheck:${script}`)) continue;
            const name = `docs-index-precheck:${script}`;
            // W1-T13774: npm and the package script's own `node` run on this Node, never on PATH's first one.
            const npm = npmUnderRunningNode(npmCliLocation);
            if (npm.refuse !== undefined) {
              report(name, { status: null, error: new Error(npm.refuse) }, false, { inputs: docsInputs, runtimeBoundMs: AUTHOR_DOCS_PRECHECK_MAX_MS });
              receipt.affectedTestsNotRunReason = `${name} did not succeed; no heavy slot/static/test phase was started`;
              throw new Error(npm.refuse);
            }
            const parentPath = authorEnvironment(process.env).PATH;
            const result = runStep(name, [...npm.args, 'run', '--silent', script], npm.file,
              { PATH: parentPath ? npm.binDir + delimiter + parentPath : npm.binDir }, AUTHOR_DOCS_PRECHECK_MAX_MS);
            const ok = result.status === 0 && !result.signal && !result.error && result.outputComplete !== false;
            report(name, result, ok, { inputs: docsInputs, runtimeBoundMs: AUTHOR_DOCS_PRECHECK_MAX_MS });
            if (!ok) {
              receipt.affectedTestsNotRunReason = `${name} did not succeed; no heavy slot/static/test phase was started`;
              throw new Error(`changed docs inputs failed ${script}; regenerate/repair the index on a separate committed tree`);
            }
          }
        }
        // The cheap census runs first. W1-T9951: the suite ticket is taken NOW, so it holds its place in
        // line while the static stage runs on its own memory admission; suites are admitted after it.
        // W1-T11891: no fixed author ceiling. The slot request is the measured pre-admission width (CPU, and
        // memory incl. darwin vm_stat): an unmeasured memory reading asks for one worker, never more.
        const requested = hostBudget((host ?? readHostCapacityInputs)());
        const queue = enqueueSuiteSlot(AUTHOR_SUITE_LABEL, { ...testSlot, perFileBytes: TEST_FILE_PEAK_BYTES, maxConcurrency: requested.workers });
        receipt.suiteQueue = { ticketed: queue.ticketed, positionAtEnqueue: queue.position ?? null, note: queue.note,
          requestedWorkers: requested.workers, requestedBoundBy: requested.inputs.boundBy };
        // W1-T11915 criterion 4: retain the ticket's arrival identity and add the selection's known price
        // before static work starts, so every heartbeat can report the same price used by capacityVerdict.
        const priced = partial ? partial.suites : impactPlan ? impactPlan.ran.map((row) => row.suite) : receipt.suites;
        // The Mac rows were measured per worker over a narrow selection, which is what a run from the impact map is.
        const measuredAs = impactPlan ? 'affected-narrow' : receipt.selection;
        queue.setPrice(priceSelection(priced, manifest).costMs);
        let staticEndedAt;
        const admitSuites = () => {
          const waitStartedAt = Date.now();
          slot = queue.admit();
          receipt.testSlot = { outcome: slot.outcome, concurrency: slot.concurrency, waitedMs: slot.waitedMs, note: slot.note,
            cpuObservation: slot.cpuObservation };
          receipt.suiteQueue = { ...receipt.suiteQueue, outcome: 'admitted', waitedMs: Date.now() - (staticEndedAt ?? waitStartedAt) };
          if (slot.outcome === 'over_capacity') {
            throw Object.assign(refusal('test-slot-wait-bound', slot.note.replace(/^NOT_RUN: /, '')), {
              suiteCapacity: { stage: 'suites', state: 'not-run', waitedMs: slot.waitedMs, cpuObservation: slot.cpuObservation },
            });
          }
          if (!testSlotExecutionAllowed(slot)) throw refusal('test-slot-wait-bound', `author preflight NOT_RUN (${slot.note})`);
          // Bind head/tree, dependencies, the slot's owner nonce and every allocation before work starts.
          requireNativeContext('start');
        };
        const cancelSuites = (reason) => {
          if (receipt.suiteQueue.outcome) return;
          queue.cancel(reason);
          receipt.suiteQueue = { ...receipt.suiteQueue, outcome: 'cancelled', reason };
        };
        try {
          let runtimeProfile, runtimeManifest;
          // `admittedWorkers` is the measured bound the width must sit within: the pre-admission request
          // before static, the exact acquired grant once a slot is held (rechecked, never assumed).
          const admitRuntime = (stage, staticReserveMs, files = receipt.suites,
            workers = requested.workers, admittedWorkers = workers) => {
            if (deadline === undefined) return;
            // Before static the slot is not held yet; price suites at the capacity the measured host can grant.
            if (stage !== 'before-static' && !['acquired', 'inherited'].includes(slot?.outcome)) throw new Error('runtime admission requires a real slot; unslotted fallback is not deadline-fit capacity');
            runtimeProfile ??= readRuntimeProfile(root, values['runtime-profile'], runtimeBindings(root, receipt.headSha, authorEnvironment(process.env)));
            // An empty full-fallback partial set runs no suite: the profile is still validated, nothing is priced.
            if (files.length === 0) return;
            runtimeManifest ??= JSON.parse(readFileSync(join(root, 'scripts/test-tier-manifest.json'), 'utf8'));
            const decision = runtimeSelectionFit(files, runtimeManifest, runtimeProfile, {
              workers, admittedWorkers, deadline, ...(staticReserveMs === undefined ? {} : { staticReserveMs }),
            });
            receipt.runtimeAdmission = { stage, profile: relative(root, resolve(root, values['runtime-profile'])), ...decision };
            progress({ name: 'runtime-admission', stage, fits: decision.fits });
            if (!decision.fits) throw new Error(`runtime deadline does not fit admitted ${decision.workers}-worker pool: need ${decision.requiredMs}ms, have ${decision.availableMs}ms; expensive phase not started`);
          };
          admitRuntime('before-static', undefined, priced);
          // W1-T10948: rule-checks this run could not leave to CI goes first, in its own bounded tiers. A tree without
          // the tiers' script keeps them inside static-preflight.
          const ruleTiers = ciSplit.staticSteps.some((step) => step.runner === 'rule-checks') && existsSync(join(root, 'scripts/author-static-phase.mjs'));
          let rulesAnswer = ruleTiers && reuseStage('static-rule-tiers') ? 'ok' : undefined;
          // W1-T12166: a reused static stage takes no host capacity and no static admission.
          const staticReused = Boolean(reuseStage('static-preflight'));
          const staticCapacity = staticReused ? undefined : admitHost('static-preflight', { selection: admittedWorkload(measuredAs), workers: 1 });
          if (staticCapacity) (receipt.hostCapacity ??= []).push(staticCapacity);
          // Its record names a cold tsc's peak; the nested typecheck sees this ancestor's record and inherits it.
          const staticAdmission = staticReused ? { outcome: 'reused', executionAllowed: true, waitedMs: 0, note: 'static-preflight reused', release() {} }
            : admitStaticWork(AUTHOR_STATIC_LABEL, { ...testSlot, memoryBytes: TYPECHECK_COLD_PEAK_BYTES });
          receipt.staticAdmission = { outcome: staticAdmission.outcome, waitedMs: staticAdmission.waitedMs, note: staticAdmission.note };
          let staticOk = staticReused;
          let lintOk = true;
          try {
            if (!staticAdmission.executionAllowed) throw refusal('static-wait-bound', `author static stage NOT_RUN (${staticAdmission.note})`);
            if (ruleTiers && rulesAnswer === undefined) {
              const tiersMs = STATIC_TIER_COUNT * STATIC_TIER_MAX_MS;
              ensureDiagnostics();
              const receiptPath = join(diagnosticsRoot, 'static-rule-tiers.json');
              const command = lowPriorityCommand(process.execPath, ['--import', 'tsx', join(root, 'scripts/author-static-phase.mjs'),
                '--head', receipt.headSha, '--receipt', receiptPath,
                '--budget-ms', String(Math.max(1, Math.min(tiersMs, stepLimitMs(Infinity) - AUTHOR_SHUTDOWN_RESERVE_MS)))]);
              const result = runStep('static-rule-tiers', command.args, command.file, staticAdmission.childEnvironment ?? {}, tiersMs + AUTHOR_SHUTDOWN_RESERVE_MS);
              let tiers;
              try { tiers = JSON.parse(readFileSync(receiptPath, 'utf8')); } catch (error) { console.error(`static-rule-tiers: receipt unreadable: ${error.message}`); }
              const { ok, deferred, ...tierVerdict } = ruleTiersVerdict(result, tiers, receipt.headSha);
              rulesAnswer = !ok ? 'failed' : deferred ? 'over-capacity' : 'ok';
              report('static-rule-tiers', result, ok, tierVerdict);
              if (deferred) recordDeferred('static-rule-tiers', deferred);
            }
            if (!staticReused && rulesAnswer !== 'failed') {
              // A per-run summary cannot name a check from an earlier run if the child exits before writing it.
              ensureDiagnostics();
              const staticSummaryPath = join(diagnosticsRoot, 'static-summary.json');
              receipt.staticSummaryPath = relative(root, staticSummaryPath);
              const staticCommand = lowPriorityCommand(process.execPath, ['--import', 'tsx',
                join(root, 'src/run-task.ts'), 'preflight', '--from', receipt.baseSha,
                '--summary-file', staticSummaryPath]);
              // The reader knows two outcomes; `time-bound` is the one that says suites were not measured.
              const censusAnswer = { RMD_AUTHOR_CENSUS_ANSWERED: `${receipt.headSha}:${censusTimeBound || censusDeferred ? 'time-bound' : 'ok'}`,
                [AUTHOR_RULES_ANSWERED_ENV]: rulesAnswer ? `${receipt.headSha}:${rulesAnswer}` : '' };
              const staticResult = runStep('static-preflight', staticCommand.args, staticCommand.file, { ...declaredHeadRefEnvironment(receipt.publicationIdentity, values['head-ref']),
                ...(staticAdmission.childEnvironment ?? {}), ...censusAnswer }, AUTHOR_STEP_RUNTIME_MS);
              staticOk = staticResult.status === 0 && !staticResult.signal && !staticResult.error;
              report('static-preflight', staticResult, staticOk, { priority: staticCommand.priority,
                ...(staticResult.status === 1 && !staticResult.signal && !staticResult.error ? staticFailureMetadata(staticSummaryPath) : {}) });
            }
            // An unsuccessful static gate already makes this tree unpublishable. Keep its failed
            // receipt and selected floor, but don't spend another full run on known-doomed tests.
            // W1-T7809: a plan-only selection is plan lint first; a failed lint is as unpublishable as a failed static gate.
            if (staticOk && receipt.selection === 'plan-only' && !reuseStage('lint-plan-fast')) {
              const lint = runStep('lint-plan-fast', ['--import', 'tsx', join(root, 'scripts/lint-plan-offline.mjs'),
                '--base', 'origin/main', '--merge-base'], process.execPath, staticAdmission.childEnvironment ?? {}, AUTHOR_STEP_RUNTIME_MS);
              lintOk = lint.status === 0 && !lint.signal && !lint.error;
              report('lint-plan-fast', lint, lintOk);
            }
          } finally {
            releaseWhenClosed(staticAdmission, 'static-admission');
            staticEndedAt = Date.now();
            recordChecks(rulesAnswer);
          }
          if (staticOk && lintOk) {
            const dependencyAfterStatic=authorDependencyProvenance(root);
            receipt.dependencyProvenance.afterStatic=dependencyAfterStatic;
            if(!sameAuthorDependencyProvenance(dependencyBefore,dependencyAfterStatic))throw new Error('installed dependency donor changed during static validation; tests not started');
            // W1-T12166: a test stage that ran every selected suite green on these inputs is not run again.
            const testsReused = Boolean(reuseStage('affected-tests'));
            if (testsReused) cancelSuites('affected-tests reused: every selected suite passed in the last run');
            else {
              // W1-T9951: a selection naming no suite leaves the line; one that names suites waits its turn here.
              if ((partial ? [...partial.suites, ...joining] : receipt.suites).length === 0) cancelSuites('the selection names no suite');
              else admitSuites();
              // W1-T7809: price the selection against what this host can carry NOW, before spending it.
              // W1-T11891: only a real acquired grant is execution capacity; its width is the measured bound.
              const slotAcquired = slot?.outcome === 'acquired' && testSlotExecutionAllowed(slot);
              // W1-T16665: on a Mac, width is priced in the measured per-worker row over the headroom admission reads, so
              // the stage asks for the workers admission will grant rather than a width it must refuse whole.
              const testSizing = macTestSizing({ selection: admittedWorkload(measuredAs) });
              if (testSizing) receipt.macTestSizing = testSizing;
              const hostInputs = (host ?? readHostCapacityInputs)();
              const sized = testSizing?.headroomBytes !== undefined;
              const legacyBudget = hostBudget(sized ? { ...hostInputs, headroomBytes: testSizing.headroomBytes } : hostInputs,
                { slotConcurrency: slot?.concurrency, slotAcquired, ...(sized ? { perFileBytes: testSizing.perWorkerBytes } : {}) });
              // A deadline without a validated native profile was refused before static work.
              // Never expand workers or restart the deadline to admit a larger selection.
              const nativeBudget = runtimeProfile ? deadlineHostBudget(legacyBudget, { deadline, grant: slot?.concurrency }) : legacyBudget;
              // W1-T9953: a full fallback is priced against the HOST, never the deadline; a deadline may only shrink it.
              const budget = partial && nativeBudget.budgetMs > legacyBudget.budgetMs ? legacyBudget : nativeBudget;
              const executionWorkers = budget.workers;
              receipt.executionWorkers = executionWorkers;
              reportManifestFallbacks(priced, manifest);
              const verdict = capacityVerdict(priced, manifest, budget);
              receipt.capacity = verdict;
              let ranSuites = receipt.suites;
              let notRun = false;
              let partialSentenceAfterRun;
              if (partial) {
                // Changed tests, then recently red suites (main's recent failures among them), then set-aside readers, then the
                // modelled rest, within the budget.
                const reds = { ...recentRed.suites };
                for (const [suite, runs] of Object.entries(partial.mainFailureRuns ?? {})) reds[suite] = (reds[suite] ?? 0) + runs;
                const subset = partialFittingSubset(partial, manifest, budget, { recentRed: reds, joining,
                  ...(runtimeProfile ? { meetsDeadline: (files) => runtimeSelectionFit(files, manifest, runtimeProfile, { workers: executionWorkers,
                    admittedWorkers: slot.concurrency, deadline, staticReserveMs: 0 }).fits } : {}) });
                if (subset.joinRefused) receipt.recentRed.reason = subset.joinRefused;
                receipt.selectedArm = 'bounded-fallback';
                receipt.selection = 'over-capacity';
                const sentence = partialSentence(subset.ran.length, inventory, partial.setAside);
                receipt.partial = { reasons: receipt.reasons, setAside: partial.setAside, tiers: partial.tiers,
                  planned: subset.ran, ran: [], leftToCi: inventory, costMs: subset.costMs,
                  ...(partial.unavailable ? { unavailable: partial.unavailable } : {}) };
                if (subset.ran.length === 0) {
                  notRun = true;
                  receipt.affectedTestsNotRunReason = sentence;
                  console.log(`affected-tests: NOT RUN — ${sentence}`);
                } else {
                  ranSuites = subset.ran;
                  receipt.tiered = { planned: subset.ran, ran: [], skipped: subset.skipped, costMs: subset.costMs };
                  partialSentenceAfterRun = sentence;
                  console.log(`bounded-fallback: SELECTED ${subset.ran.length} of ${receipt.suites.length} bounded suite(s); execution pending`);
                }
              } else if (impactPlan) {
                // The slot is held, so its wait is measured now; a validated deadline may only shrink what the host can run.
                const capacityMs = Math.min(executionWorkers * budget.inputs.stepRuntimeMs, runtimeProfile ? budget.budgetMs : Infinity);
                impactPlan = planImpact({ waitMs: slot?.waitedMs ?? 0, waitSource: "this run's own wait for the host test slot", capacityMs });
                recordImpactPlan(impactPlan);
                ranSuites = impactPlan.ran.map((row) => row.suite).sort();
                const { ran, leftToCi, costMs, budget: { budgetMs } } = impactPlan, skipped = leftToCi.map((row) => row.suite).filter(present);
                receipt.capacity = { fits: skipped.length === 0, suites: priced.length, costMs, budgetMs, workers: executionWorkers, inputs: budget.inputs,
                  budgetSource: 'measured-ci-red-cost' };
                const counts = Object.entries(Object.groupBy(leftToCi, (row) => row.tier)).map(([tier, rows]) => `${rows.length} ${tier}`).join(', ');
                console.log(`affected-tests: the impact arm runs ${ran.length} suite(s) for ${costMs}ms of a ${budgetMs}ms budget; left to CI: ${counts || 'none'}, and the module floor`);
                if (ran.length > 0 && skipped.length > 0) receipt.tiered = { planned: ranSuites, ran: [], skipped, costMs };
                if (ran.length === 0) {
                  notRun = true;
                  receipt.selectedArm = receipt.selection;
                  receipt.selection = 'over-capacity';
                  receipt.affectedTestsNotRunReason = `over capacity: no suite of the impact arm fits the ${capacityMs}ms this host can run`;
                  console.log(`affected-tests: NOT RUN — CI is the check (${receipt.affectedTestsNotRunReason})`);
                }
              } else if (!verdict.fits) {
                const subset = fittingSubset(receipt.suites, manifest, budget, { changed: receipt.changedFiles,
                  narrow: narrow ?? [], recentRed: recentRed.suites, joining });
                receipt.selectedArm = receipt.selection;
                receipt.selection = 'over-capacity';
                const inputs = JSON.stringify(verdict.inputs);
                if (subset.ran.length === 0) {
                  notRun = true;
                  receipt.affectedTestsNotRunReason = `over capacity: priced ${verdict.costMs}ms of suite work exceeds the host budget ${verdict.budgetMs}ms`;
                  console.log(`affected-tests: NOT RUN — CI is the check (priced ${verdict.costMs}ms for ${verdict.suites} suite(s) > budget ${verdict.budgetMs}ms over ${verdict.workers} worker(s); inputs ${inputs})`);
                } else {
                  ranSuites = subset.ran;
                  receipt.tiered = { planned: subset.ran, ran: [], skipped: subset.skipped, costMs: subset.costMs };
                  console.log(`affected-tests: over capacity (priced ${verdict.costMs}ms > budget ${verdict.budgetMs}ms; inputs ${inputs}); selected ${subset.ran.length} suite(s) that fit; execution pending, leaving ${subset.skipped.length} to CI: ${subset.skipped.slice(0, 20).join(', ')}${subset.skipped.length > 20 ? ', …' : ''}`);
                }
              }
              if (!notRun && ranSuites.length === 0) {
                receipt.affectedTestsNotRunReason = 'the plan-only selection named no suite; plan lint is its check';
                console.log('affected-tests: NOT RUN — the plan-only selection named no suite; lint-plan-fast is the check');
              } else if (!notRun) {
              const testsName = receipt.tiered ? 'affected-tests-subset' : 'affected-tests';
              admitRuntime('before-tests', 0, ranSuites, executionWorkers, slot.concurrency);
              // An over-capacity subset is sized by the arm it was cut from: a narrow arm's subset is narrower still.
              // W1-T10947: an explicit bounded profile is priced against the context this slot was bound to.
              // W1-T12953: a full fallback cut to fewer suites is priced by the workers that subset runs.
              const testCapacity = admitHost('affected-tests', { selection: impactPlan ? measuredAs : admittedWorkload(receipt.selectedArm ?? receipt.selection), workers: executionWorkers,
                ...(ranSuites.length < (partial ? inventory : receipt.suites.length) ? { overCapacitySubset: true } : {}),
                ...(values['author-profile'] === undefined ? {} : { boundedProfile: readAuthorProfile(root, values['author-profile']),
                  context: boundContext ? observeContext() : undefined, bound: boundContext }) });
              if (testCapacity) (receipt.hostCapacity ??= []).push(testCapacity);
              // No whole-suite retry or instrumentation. A missing target/summary is a refusal, never green.
              // The host-wide test slot, its measured CPU/memory grant (no fixed ceiling) and nice (test-slot.ts).
              slot.refresh();
              // The suites start only under the very context the slot was bound to; anything else is NOT_RUN.
              requireNativeContext('start');
              const hasDurationReporter = existsSync(join(root, 'scripts/test-duration-reporter.mjs'));
              const durationArgs = !hasDurationReporter ? [] : ['--test-reporter-destination=stdout',
                `--test-reporter=${join(root, 'scripts/test-duration-reporter.mjs')}`,
                `--test-reporter-destination=${join(diagnosticsRoot, 'durations.json')}`];
              // Judged (scripts/pure-test-pool.mjs): a suite whose own child exits 0 part-way is reported
              // `ok` with a whole summary, so the step passes only when every suite reached its own summary.
              const judged = prepareJudgedRun();
              const child = lowPriorityCommand(process.execPath, testRunArgv(judgedNodeTestArgs(authorTestRunnerArgs(boundedNodeTestArgs(['--test', '--test-reporter=tap', ...durationArgs,
                '--import', 'tsx', '--import', './test/setup/tmp-hygiene.ts', ...ranSuites], root, manifest), ranSuites, manifest), judged.args), executionWorkers));
              const tests = runStep(testsName, child.args, child.file, judged.env, AUTHOR_STEP_RUNTIME_MS, slot.heartbeat);
              if (receipt.tiered) receipt.tiered.ran = [...ranSuites];
              receipt.recentRed.ran = ranSuites.filter((suite) => recentRed.suites[suite] > 0).length;
              if (receipt.partial) {
                receipt.partial.ran = [...ranSuites];
                receipt.partial.leftToCi = inventory - ranSuites.length;
                receipt.ciOwns.suitesLeft = receipt.partial.leftToCi;
              }
              if (partialSentenceAfterRun) console.log(partialSentenceAfterRun);
              const judge = closeJudgedRun(judged, ranSuites, { status: tests.status ?? 1, root, role: testsName, prefix: 'preflight-author' });
              const testsOk = completeTestResult(tests) && judge.verdict.complete;
              report(testsName, tests, testsOk, { judge: { complete: judge.verdict.complete, given: judge.verdict.given,
                reported: judge.verdict.reported, unreported: judge.verdict.missing.slice(0, 20), lastStarted: judge.verdict.lastStarted,
                exitSite: judge.verdict.exitSite } });
              recordChecks();
              // W1-T13215: only a run that ended with failing tests is compared with the merge base; the verdict never reads it.
              const headSummary = testSummary(`${tests.stdout ?? ''}\n${tests.stderr ?? ''}`);
              if (headSummary?.fail > 0) {
                try {
                  const named = failingTestsFromTap(`${tests.stdout ?? ''}\n${tests.stderr ?? ''}`, root);
                  let durations;
                  try { durations = JSON.parse(readFileSync(join(diagnosticsRoot, 'durations.json'), 'utf8')); } catch (error) { durations = { unreadable: String(error.code ?? error.message) }; }
                  const attribution = attributeFailures({ root, baseSha: receipt.baseSha, headSha: receipt.headSha, failing: named,
                    unnamed: Math.max(0, headSummary.fail - named.length),
                    headMs: headFilesMs(durations, [...new Set(named.map((test) => test.file))], tests.durationMs),
                    git: (args) => run('git', args), runnerArgs: (files, dir) => authorTestRunnerArgs(['--test', '--test-reporter=tap',
                      '--test-concurrency=1', '--import', 'tsx', ...(existsSync(join(dir, 'test/setup/tmp-hygiene.ts')) ? ['--import', './test/setup/tmp-hygiene.ts'] : []),
                      ...files], files, manifest),
                    measured: measureBaseStartMs(durations, tests.durationMs, executionWorkers, ranSuites) ?? null,
                    runBase: ({ file, args, cwd, boundMs, attempt }) => runStep(attempt === 2 ? 'affected-tests-base-retry' : 'affected-tests-base',
                      args, file, {}, boundMs, slot.heartbeat, cwd) });
                  receipt.failureAttribution = { counts: attribution.counts, unattributedByCause: attribution.byCause, base: attribution.base, cleanup: attribution.cleanup,
                    tests: attribution.tests.map(({ file, title, state, reason, cause }) => ({ file, title, state, reason, ...(cause ? { cause } : {}) })) };
                  for (const line of attributionLines(attribution)) console.log(line);
                } catch (error) {
                  receipt.failureAttribution = { error: `the attribution could not be made: ${error?.message ?? error}` };
                  console.log(`author attribution: NOT MADE (${receipt.failureAttribution.error}); the verdict is unaffected`);
                }
              }
              receipt.runtimeEvidence = { state: 'not-collected', reason: 'duration reporter unavailable in this root' };
              if (hasDurationReporter) {
                if (!testsOk) receipt.runtimeEvidence = { state: 'incomplete', reason: 'affected-tests did not complete successfully' };
                else {
                  try {
                    receipt.runtimeEvidence = closedDurationEvidence(root, relative(root, join(diagnosticsRoot, 'durations.json')),
                      ranSuites, runtimeBindings(root, receipt.headSha, authorEnvironment(process.env)));
                  } catch (error) {
                    // Timing is diagnostic, never author assurance or a zero-cost success estimate.
                    receipt.runtimeEvidence = { state: 'unavailable', reason: error.message };
                  }
                }
              }
              }
            }
          } else {
            const gate = staticOk ? 'lint-plan-fast' : rulesAnswer === 'failed' ? 'static-rule-tiers' : 'static-preflight';
            cancelSuites(`${gate} did not succeed`);
            receipt.affectedTestsNotRunReason = `${gate} did not succeed; see its native outcome`;
            console.log(`affected-tests: NOT RUN — ${gate} did not succeed; selected floor retained in the receipt`);
          }
        } finally {
          cancelSuites('the author stage ended before suite admission');
          releaseWhenClosed(slot, 'test-slot');
        }
      }
      if (git(['rev-parse', 'HEAD']).trim() !== receipt.headSha || git(['status', '--porcelain', '--untracked-files=normal']).trim()) {
        throw new Error('the author tree changed during verification; receipt refused');
      }
      const dependencyAfter=authorDependencyProvenance(root);
      receipt.dependencyProvenance.after=dependencyAfter;
      if(!sameAuthorDependencyProvenance(dependencyBefore,dependencyAfter))throw new Error('installed dependency donor changed during author validation; receipt refused');
    }
    // An over-capacity run is never green: its tests were skipped, or only the subset that fits ran.
    // A follower's verdict is its leader's, never derived again from the one step it ran.
    receipt.verdict = values['dry-run'] ? 'not-run' : followed ? followed.verdict : !receipt.steps.every((step) => step.ok) ? 'failed'
      : receipt.deferredWork || ['over-capacity', 'bounded-fallback'].includes(receipt.selection) ? 'over-capacity' : 'passed';
    if (followed?.error) receipt.error = `the followed run ended ${followed.verdict}: ${followed.error}`;
  } catch (error) {
    followed = undefined;
    const macCapacity = error instanceof MacAuthorCapacityRefusal;
    const suiteCapacity = error.suiteCapacity;
    const overCapacity = macCapacity || Boolean(suiteCapacity);
    receipt.verdict = overCapacity ? 'over-capacity' : 'refused';
    refusedAt = { refusalClass: error.refusalClass ?? 'other', ...(macCapacity
      ? { refusalStage: error.stage, capacityReasons: error.admission?.reasons } : {}) };
    // A failed early precheck exits before the normal end-of-run provenance read. Record it here so a
    // later same-input retry can reuse only the measured prefix when the dependency donor stayed stable.
    if (receipt.dependencyProvenance?.before && receipt.dependencyProvenance.after === undefined) {
      try { receipt.dependencyProvenance.after = authorDependencyProvenance(root); }
      catch (provenanceError) {
        receipt.dependencyProvenance.after = { state: 'unavailable', reason: provenanceError.message };
      }
    }
    let refusalLines = [];
    if (macCapacity) {
      const { summary, lines } = macAuthorRefusalReport(error.stage, error.admission);
      (receipt.hostCapacity ??= []).push({stage: error.stage, ...error.admission, ...summary});
      receipt.affectedTestsNotRunReason = error.message;
      refusalLines = lines;
    }
    if (suiteCapacity) {
      (receipt.hostCapacity ??= []).push(suiteCapacity);
      receipt.affectedTestsNotRunReason = `NOT_RUN: ${error.message}`;
      receipt.capacityInconclusive = true;
    }
    receipt.error = error.message;
    console.error(`author preflight ${overCapacity ? 'NOT_RUN' : 'REFUSED'}: ${error.message}`);
    for (const line of refusalLines) console.error(line);
  }
  recordChecks();
  // W1-T11914: the one place a caller reads "may I push?"; derived from the verdict just set, never an input to it.
  Object.assign(receipt, followed ? { pushEligible: followed.pushEligible === true,
    pushEligibleReason: `the identical run it followed: ${followed.pushEligibleReason}` } : authorPushEligibility(receipt));
  if (receipt.ciOwns) console.log(ciOwnsLine(receipt.ciOwns));
  receipt.durationMs = Date.now() - startedAt;
  receipt.phaseAccounting = accountAuthorPhases(receipt);
  const rowContext = { ...verdictLedger, ...refusedAt,
    headRef: () => authorHeadRef(root, values['head-ref'] ?? receipt.publicationIdentity?.headRef, spawn) };
  const summaryPath = join(root, 'coverage/preflight-author.json');
  try {
    ensureDiagnostics();
    const serialized = JSON.stringify(receipt, null, 2) + '\n';
    writeFileSync(join(diagnosticsRoot, 'receipt.json'), serialized, { mode: 0o600, flag: 'wx' });
    writeAtomic(summaryPath, serialized, { io: receiptIo });
    progress();
    // Published only now: the per-run receipt alone can say `passed` for a run whose shared summary could not be written.
    seat.finish({ verdict: receipt.verdict, receiptPath: join(diagnosticsRoot, 'receipt.json'), error: receipt.error ?? null,
      pushEligible: receipt.pushEligible, pushEligibleReason: receipt.pushEligibleReason });
  } catch (error) {
    receipt.verdict = 'refused';
    receipt.error = `author receipt could not be written: ${summaryPath}: ${error.message}`;
    Object.assign(receipt, authorPushEligibility(receipt));
    console.error(receipt.error);
    if (diagnosticsRoot) {
      try { progress(); }
      catch (progressError) { console.error(`refused progress receipt unavailable: ${progressError.message}`); }
    }
    seat.finish({ verdict: receipt.verdict, receiptPath: null, error: receipt.error, pushEligible: receipt.pushEligible,
      pushEligibleReason: receipt.pushEligibleReason });
    return concludeAuthorRun(receipt, { ...rowContext, refusalClass: refusedAt.refusalClass ?? 'other', announce: false });
  }
  return concludeAuthorRun(receipt, rowContext);
}

// diff-cov: process-boundary — the CLI guard only hands argv to the row child, the low-footprint author or the guarded entry, each tested where it is defined.
if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv[0] === AUTHOR_VERDICT_ROW_FLAG) process.exitCode = runAuthorVerdictRowChild(readFileSync(0, 'utf8'));
  else if (argv.includes('--low-footprint')) {
    const {runLowFootprintAuthor} = await import('./lib/author-low-footprint.mjs');
    process.exitCode = await runLowFootprintAuthor(argv, {
      root: REPO_ROOT, publicationIdentity: authorPublicationIdentity, commitTrailers: authorCommitTrailers, authorEnvironment, completeTestResult,
    });
  } else process.exitCode = runGuardedAuthor(argv);
}
