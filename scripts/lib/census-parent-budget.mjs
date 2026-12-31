/**
 * W1-T10948: the time a parent gives one census run, and the suites that time cannot hold.
 *
 * A parent (scripts/preflight-author.mjs) ends its census child at a fixed time. Without that number the child
 * starts a suite it cannot finish, and the kill loses every verdict the run had. With it, a suite starts only when
 * the time left holds the longest that suite may take. So the budget never cuts a suite that started: a failure, a
 * timeout or an incomplete result is always the suite's own, and only a suite that never started is deferred.
 */
import { performance } from 'node:perf_hooks';

/** The line census-precheck prints for suites it did not start. It never reads as a pass: the exit stays 2. */
export const CENSUS_PARTIAL_LABEL = 'census suites PARTIAL (over capacity)';
/** The stdout line that carries the same suites as JSON. */
export const CENSUS_DEFERRED_PREFIX = 'census-deferred: ';
/** Kept back so the run can close its last child and print its verdict before the parent's own bound. */
export const CENSUS_PARENT_RESERVE_MS = 30_000;
const TIMER_MAX_MS = 2 ** 31 - 1;

/** `--parent-budget-ms` as a number, or undefined when it was not given. Anything else is refused. */
export function parseParentBudgetMs(text) {
  if (text === undefined) return undefined;
  const ms = /^[1-9][0-9]*$/.test(text) ? Number(text) : NaN;
  if (!(ms <= TIMER_MAX_MS)) throw new Error(`--parent-budget-ms must be a whole number of milliseconds from 1 to ${TIMER_MAX_MS}, not ${JSON.stringify(text)}`);
  return ms;
}

/** The budget counts from this process's start, which is when the parent's own clock began. */
export function censusParentBudget(budgetMs, { startedMs = 0, now = () => performance.now(), reserveMs = CENSUS_PARENT_RESERVE_MS } = {}) {
  const remainingMs = () => Math.max(0, Math.floor(budgetMs - reserveMs - (now() - startedMs)));
  return {
    budgetMs,
    remainingMs,
    /** The refusal to start work that may take `needMs`, or undefined when the time left holds it. */
    refusal(needMs) {
      const left = remainingMs();
      return needMs <= left ? undefined : { needMs, remainingMs: left };
    },
  };
}

/** The two lines a run with deferred suites prints: JSON for the parent, one sentence for a person. */
export function censusDeferredLines(deferred, budgetMs) {
  return {
    json: `${CENSUS_DEFERRED_PREFIX}${JSON.stringify({ budgetMs, suites: deferred })}`,
    sentence: `${CENSUS_PARTIAL_LABEL} - ${deferred.length} suite(s) not started in the parent's ${budgetMs} ms: ` +
      `${deferred.map(({ file, needMs, remainingMs }) => `${file} (may take ${needMs} ms, ${remainingMs} ms left)`).join(', ')}; CI runs them`,
  };
}

/** The suites a finished census run deferred, read from its own JSON line; undefined when it has no readable one. */
export function readCensusDeferred(stdout) {
  const line = String(stdout ?? '').split('\n').find((text) => text.startsWith(CENSUS_DEFERRED_PREFIX));
  if (line === undefined) return undefined;
  try {
    const { suites } = JSON.parse(line.slice(CENSUS_DEFERRED_PREFIX.length));
    return Array.isArray(suites) && suites.length > 0 && suites.every((row) => typeof row?.file === 'string') ? suites : undefined;
  } catch (error) {
    console.error(`census-deferred line unreadable: ${error.message}`);
    return undefined;
  }
}
