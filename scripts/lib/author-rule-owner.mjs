/**
 * W1-T10948: one owner for the rule suites the author's static tiers run, and the one judge of what they report.
 *
 * The owner holds a private HOME and TMPDIR and an environment with no credential and no fleet setting. Each suite
 * runs in its own process group. The directory is removed only when every group is proven closed.
 */
import { spawn } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTHOR_OUTPUT_LIMIT_BYTES } from './author-step-capture.mjs';
import { judgeRun, prepareJudgedRun } from '../pure-test-pool.mjs';

const CAPTURE = fileURLToPath(new URL('./author-step-capture.mjs', import.meta.url));

/** The approved bounds: five tiers, one at a time, each at most 120 s, inside 32 phases and one hour. */
export const STATIC_TIER_COUNT = 5;
export const STATIC_TIER_MAX_MS = 120_000;
export const STATIC_PHASE_MAX_COUNT = 32;
export const STATIC_PHASE_MAX_TOTAL_MS = 60 * 60_000;
export const RULE_TIERS_FORMAT = 'rmd-author-rule-tiers-v1';
export const RULE_TIERS_EXIT = Object.freeze({ passed: 0, failed: 1, unmeasured: 2, 'over-capacity': 3 });
/** Set for the static child once the tiers ran: `<head sha>:<ok|over-capacity>`. */
export const AUTHOR_RULES_ANSWERED_ENV = 'RMD_AUTHOR_RULES_ANSWERED';

/** The only names a rule suite inherits. A new credential variable is therefore withheld without being listed. */
const INHERITED = /^(?:PATH|LANG|LANGUAGE|LC_[A-Z]+|TERM|TZ|USER|LOGNAME|SHELL|CI|NO_COLOR|FORCE_COLOR)$/;

export function isolatedRuleEnvironment(parent, { home, tmp }) {
  return { ...Object.fromEntries(Object.entries(parent).filter(([name]) => INHERITED.test(name))),
    HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', npm_config_offline: 'true',
    // Named and blank: node gives a child its own coverage directory when the name is missing.
    NODE_V8_COVERAGE: '' };
}

/** Run one command in the capture helper's own process group and return the receipt that helper wrote. */
async function captureOwned(config, { env, signal }) {
  const settingsPath = `${config.resultPath}.settings`;
  writeFileSync(settingsPath, JSON.stringify({ ...config, maxBytes: AUTHOR_OUTPUT_LIMIT_BYTES, trackParent: true, parentPid: process.pid }),
    { flag: 'wx', mode: 0o600 });
  const settings = openSync(settingsPath, 'r');
  let helper;
  try {
    helper = spawn(process.execPath, [CAPTURE], { cwd: config.cwd, env,
      stdio: [settings, 'inherit', 'inherit'], detached: true });
  } finally {
    closeSync(settings);
  }
  // The helper stops its whole group on SIGTERM and then still writes its receipt.
  const cancel = () => helper.kill('SIGTERM');
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const transport = await new Promise((resolve) => {
    helper.once('error', (error) => resolve({ error: error.message, started: false }));
    helper.once('close', (status, ended) => resolve({ error: `the capture helper exited ${status ?? ended} with no readable receipt`, started: true }));
  });
  signal?.removeEventListener('abort', cancel);
  try {
    const native = JSON.parse(readFileSync(config.resultPath, 'utf8'));
    if (native.version !== 1 || typeof native.processGroup?.closed !== 'boolean') throw new Error('invalid capture receipt');
    return native;
  } catch (error) {
    return { status: null, signal: null, outputComplete: false, error: { message: `${transport.error} (${error.message})` },
      processGroup: { closed: !transport.started } };
  }
}

/**
 * What one suite's run says. Only a closed, complete run whose suite reached its own summary with no failure is
 * `passed`. A test that failed is `failed`. Everything else is `unmeasured`: a timeout, a signal, cut output, no
 * summary, a cancelled test, a suite that never reported, or a group that did not close.
 */
export function judgeRuleSuite(native, verdict) {
  if (native.processGroup?.closed !== true) return { outcome: 'unmeasured', reason: native.error?.message ?? 'its process group is not proven closed' };
  if (native.error || native.signal || native.outputComplete !== true) {
    return { outcome: 'unmeasured', reason: native.error?.message ?? (native.signal ? `ended by ${native.signal}` : 'incomplete output') };
  }
  if (verdict.failed > 0) return { outcome: 'failed', reason: verdict.problems.join('; ') };
  if (!verdict.complete) return { outcome: 'unmeasured', reason: verdict.problems.join('; ') };
  return native.status === 0 ? { outcome: 'passed' } : { outcome: 'unmeasured', reason: `exited ${native.status} with no failing test` };
}

export function acquireRuleOwner({ parent = tmpdir(), env = process.env } = {}) {
  const dir = realpathSync(mkdtempSync(join(parent, 'rmd-rules-')));
  const identity = lstatSync(dir);
  // Short names: a suite may put a socket under TMPDIR, and a socket path has a small length limit.
  const home = join(dir, 'h'), tmp = join(dir, 't');
  for (const path of [home, tmp]) mkdirSync(path, { mode: 0o700 });
  const childEnv = isolatedRuleEnvironment(env, { home, tmp });
  const unclosed = [];
  let runs = 0;
  return {
    dir, env: childEnv,
    /** Run one suite under `timeoutMs`; `command(judgeArgs)` builds its `node --test` child. */
    async run({ suite, root, timeoutMs, command, signal }) {
      let physical = false;
      try { physical = lstatSync(join(root, suite)).isFile(); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      // `node --test` reports success for a path that is not there.
      if (!physical) return { suite, outcome: 'unmeasured', reason: 'no such test file', output: '', ms: null };
      const base = join(dir, `run-${runs += 1}`);
      const judged = prepareJudgedRun({ makeDir: () => mkdtempSync(join(dir, 'j-')) });
      const { file, args } = command(judged.args);
      const native = await captureOwned({ file, args, cwd: root, runtimeMs: timeoutMs, stdoutPath: `${base}.stdout`,
        stderrPath: `${base}.stderr`, resultPath: `${base}.json` }, { env: { ...childEnv, ...judged.env }, signal });
      if (native.processGroup.closed !== true) unclosed.push(suite);
      const verdict = judgeRun([suite], { status: native.status ?? 1, pool: false, root, ...judged.read() });
      const text = (path) => { try { return readFileSync(path, 'utf8'); } catch (error) { return `(output unreadable: ${error.message})\n`; } };
      return { suite, ...judgeRuleSuite(native, verdict), output: text(`${base}.stdout`) + text(`${base}.stderr`), ms: native.durationMs ?? null };
    },
    /** Remove the private directory, or keep it and say why. */
    release() {
      if (unclosed.length > 0) return { state: 'retained', dir, reason: `process group not proven closed: ${unclosed.join(', ')}` };
      try {
        const current = lstatSync(dir);
        if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) throw new Error('its identity changed');
        rmSync(dir, { recursive: true });
        return { state: 'released' };
      } catch (error) {
        return { state: 'retained', dir, reason: error.message };
      }
    },
  };
}

/**
 * How the author reads the tiers' exit and receipt. Both must agree, and the receipt must account for every suite
 * exactly once on this head; otherwise the phase failed. Deferred suites are never `ok` without `notMeasured`.
 */
export function ruleTiersVerdict(result, receipt, head) {
  const refuse = (reason) => ({ ok: false, reason });
  if (result.error || result.signal || result.outputComplete === false) return refuse(result.error?.message ?? 'the tiers did not run to completion');
  if (receipt?.format !== RULE_TIERS_FORMAT || receipt.head !== head) return refuse(`no rule-tier receipt for ${head}`);
  if (RULE_TIERS_EXIT[receipt.outcome] !== result.status) return refuse(`exit ${result.status} does not match the receipt's ${receipt.outcome}`);
  const named = [...receipt.results, ...receipt.deferred].map((row) => row.suite);
  if (receipt.population.length === 0 || new Set(named).size !== named.length ||
      JSON.stringify([...named].sort()) !== JSON.stringify([...receipt.population].sort())) return refuse('the receipt does not account for every rule suite once');
  const notPassed = receipt.results.filter((row) => row.outcome !== 'passed');
  if (notPassed.length > 0 || receipt.owner?.state !== 'released' || !['passed', 'over-capacity'].includes(receipt.outcome)) {
    return { ...refuse(receipt.reason ?? 'a rule suite did not pass'), ...(notPassed.length > 0 ? { failedCheck: notPassed[0].suite } : {}) };
  }
  if ((receipt.outcome === 'over-capacity') !== (receipt.deferred.length > 0)) return refuse('the receipt outcome does not match its deferred suites');
  return receipt.deferred.length === 0 ? { ok: true } : { ok: true, notMeasured: 'over-capacity', deferred: receipt.deferred.map((row) => row.suite) };
}
