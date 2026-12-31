#!/usr/bin/env node
/**
 * W1-T10948: the author preflight's rule suites in five serial tiers, each at most 120 s.
 *
 * scripts/preflight-author.mjs starts this only when ci.yml cannot be confirmed to run `rule-checks` (W1-T12511
 * leaves them to CI otherwise). A suite starts only when its recorded duration fits the time its tier has left. One
 * that does not fit is deferred by name and the run exits 3. A suite that started is never deferred or run again.
 */
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { isMainModule, parseArgv } from './lib/argv.mjs';
import { git } from './lib/git.mjs';
import { REPO_ROOT } from './lib/repo-root.mjs';
import { acquireRuleOwner, RULE_TIERS_EXIT, RULE_TIERS_FORMAT, STATIC_PHASE_MAX_COUNT, STATIC_PHASE_MAX_TOTAL_MS, STATIC_TIER_COUNT,
  STATIC_TIER_MAX_MS } from './lib/author-rule-owner.mjs';
import { ruleSuites, suiteCommand } from './list-rule-suites.mjs';
import { balanceFilesByDuration, loadManifest, medianMeasuredDurationMs, weightedDurationMs } from './test-tier-manifest.mjs';

/** Kept back from each tier so that a stopped suite's group is closed before the tier's 120 s end. */
const TIER_CLOSE_MS = 5_000;
/** A suite is asked for twice its recorded duration, or a whole tier when that is less: the host may be busy. */
const DURATION_MARGIN = 2;

export async function runStaticTiers({ root, head, suites, manifest, budgetMs = STATIC_TIER_COUNT * STATIC_TIER_MAX_MS, tierMs = STATIC_TIER_MAX_MS,
  tierCount = STATIC_TIER_COUNT, signal, acquire = acquireRuleOwner, now = () => performance.now(), log = console.log }) {
  if (tierCount > STATIC_PHASE_MAX_COUNT || !(tierMs <= STATIC_TIER_MAX_MS) || !(budgetMs <= STATIC_PHASE_MAX_TOTAL_MS)) {
    throw new Error(`static tiers exceed ${STATIC_PHASE_MAX_COUNT} phases, ${STATIC_TIER_MAX_MS} ms each or ${STATIC_PHASE_MAX_TOTAL_MS} ms in all`);
  }
  if (suites.length === 0) throw new Error('no rule suite to run');
  const median = medianMeasuredDurationMs(manifest);
  const results = [], deferred = [];
  const startedMs = now();
  const owner = acquire();
  let released;
  try {
    for (const [index, files] of balanceFilesByDuration(suites, manifest, tierCount).entries()) {
      const tier = index + 1;
      const endsMs = Math.min(now() + tierMs, startedMs + budgetMs) - TIER_CLOSE_MS;
      for (const suite of files) {
        const priceMs = weightedDurationMs(suite, manifest, median);
        const needMs = Math.max(priceMs, Math.min(DURATION_MARGIN * priceMs, tierMs - TIER_CLOSE_MS));
        const remainingMs = Math.floor(endsMs - now());
        if (signal?.aborted || remainingMs < 1 || needMs > remainingMs) {
          deferred.push({ suite, tier, needMs, remainingMs: Math.max(0, remainingMs) });
          log(`rule-tiers: tier ${tier}/${tierCount}: ${suite}: NOT STARTED (may take ${needMs} ms, ${Math.max(0, remainingMs)} ms left)`);
          continue;
        }
        const { output, ...result } = await owner.run({ suite, root, timeoutMs: remainingMs, signal, command: (judge) => suiteCommand(suite, root, judge) });
        results.push({ ...result, tier });
        if (result.outcome !== 'passed' && output) log(output.replace(/\n$/, ''));
        log(`rule-tiers: tier ${tier}/${tierCount}: ${suite}: ${result.outcome}${result.reason ? ` (${result.reason})` : ''}, ${result.ms ?? 'no'} ms`);
      }
    }
  } finally {
    released = owner.release();
  }
  const bad = (outcome) => results.filter((row) => row.outcome === outcome).map((row) => `${row.suite}: ${row.reason}`);
  const failed = bad('failed');
  const unmeasured = [...bad('unmeasured'), ...(signal?.aborted ? ['the run was cancelled'] : []),
    ...(released.state === 'released' ? [] : [`private directory ${released.dir} kept: ${released.reason}`])];
  const outcome = failed.length > 0 ? 'failed' : unmeasured.length > 0 ? 'unmeasured' : deferred.length > 0 ? 'over-capacity' : 'passed';
  const reason = [...failed, ...unmeasured].join('; ');
  return { format: RULE_TIERS_FORMAT, head, outcome, ...(reason ? { reason } : {}), population: [...suites], results, deferred, owner: released,
    durationMs: Math.round(now() - startedMs) };
}

/** Exit 0 passed, 1 failed, 2 not measured, 3 suites deferred. The receipt is the full account. */
export async function main(argv, { root = REPO_ROOT, suites, manifest, signals = process, acquire } = {}) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signals.once('SIGTERM', cancel);
  signals.once('SIGINT', cancel);
  try {
    const { values, helpRequested } = parseArgv(argv, { head: { type: 'string' }, receipt: { type: 'string' }, 'budget-ms': { type: 'string' } },
      { allowPositionals: false, helpText: 'author-static-phase.mjs --head <sha> --receipt <new file> [--budget-ms <ms>]' });
    if (helpRequested) return 0;
    if (!values.head || !values.receipt || !/^(?:[1-9][0-9]*)?$/.test(values['budget-ms'] ?? '')) throw new Error('--head, --receipt and a whole positive --budget-ms are required');
    const at = git(['rev-parse', 'HEAD'], { cwd: root });
    if (at.status !== 0 || at.stdout.trim() !== values.head) throw new Error(`the tree is not at ${values.head}`);
    const receipt = await runStaticTiers({ root, head: values.head, suites: suites ?? ruleSuites(root), signal: controller.signal,
      manifest: manifest ?? loadManifest(`${root}/scripts/test-tier-manifest.json`), ...(acquire ? { acquire } : {}),
      ...(values['budget-ms'] ? { budgetMs: Number(values['budget-ms']) } : {}) });
    writeFileSync(values.receipt, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    const { results, deferred, outcome } = receipt;
    console.log(`rule-tiers: ${outcome.toUpperCase()} - ${results.filter((row) => row.outcome === 'passed').length} of ${receipt.population.length} suite(s) passed, ` +
      `${deferred.length} not started${receipt.reason ? `; ${receipt.reason}` : ''}`);
    return RULE_TIERS_EXIT[outcome];
  } catch (error) {
    console.error(`rule-tiers: could not run - ${error.message}`);
    return RULE_TIERS_EXIT.unmeasured;
  } finally {
    signals.off('SIGTERM', cancel);
    signals.off('SIGINT', cancel);
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
