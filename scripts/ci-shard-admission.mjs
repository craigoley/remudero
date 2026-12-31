#!/usr/bin/env node
// Dependency-free admission. Only the already-idle source PR shards may avoid setup.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { classifyCoverage, parseChangedFiles } from './diff-class.mjs';
import { isMainModule, parseArgv } from './lib/argv.mjs';
import { AFFECTED_TESTS_OFF_REF, needsFullRun } from './refresh-short-run.mjs';

const readable = (files) => Array.isArray(files) && files.length > 0 &&
  files.every((file) => typeof file === 'string' && file.length > 0);

/**
 * Does ci-shard run the fast tests on this pull request? Yes while the coverage lane runs a short selection: the tests
 * it leaves out would otherwise first run on main, after the merge. No when that lane runs every test itself (W1-T3207:
 * one full run is enough). An unreadable diff is a doubt, and a doubt runs them.
 */
export function runsLeftOutTests(files, { event, shortRunsOff = false }) {
  if (event !== 'pull_request' || shortRunsOff) return false;
  if (!readable(files)) return true;
  return classifyCoverage(files).class === 'SOURCE' && !files.some(needsFullRun);
}

// W1-T5930: RMD_AFFECTED_SUITE_LIVE narrows only the coverage lane, so the flag admits no setup here.
export function requiresSetup(files, { event, shard, leftOut = false }) {
  return leftOut || event !== 'pull_request' || !/^[2-8]$/.test(String(shard)) ||
    !readable(files) || classifyCoverage(files).class !== 'SOURCE';
}

/** True only when the switch back to full runs was read and is on. An unread switch leaves the fast tests running. */
export function readShortRunsOff(run = spawnSync) {
  const r = run('git', ['ls-remote', 'origin', AFFECTED_TESTS_OFF_REF], { encoding: 'utf8', timeout: 20_000 });
  return r.status === 0 && r.stdout.split('\n').some((line) => line.endsWith(`\t${AFFECTED_TESTS_OFF_REF}`));
}

export function main(argv, env = process.env, run = spawnSync) {
  const { values } = parseArgv(argv, {
    'changed-files': { type: 'string' }, shard: { type: 'string' },
    'decide-left-out': { type: 'boolean' }, 'left-out': { type: 'string' },
  }, { allowPositionals: false });
  let files;
  try { files = parseChangedFiles(readFileSync(values['changed-files'], 'utf8')); }
  catch (error) { console.error(`CI admission: unreadable diff; keeping setup (${error.message})`); }
  const event = env.GITHUB_EVENT_NAME;
  if (values['decide-left-out']) {
    const wanted = runsLeftOutTests(files, { event });
    const leftOut = wanted && !readShortRunsOff(run);
    console.error(`CI admission: left_out=${leftOut}; ${leftOut ? 'coverage runs a short selection, so ci-shard runs the fast tests' : 'no pull request test is left out here'}`);
    console.log(String(leftOut));
    return 0;
  }
  const setup = requiresSetup(files, { event, shard: values.shard, leftOut: values['left-out'] === 'true' });
  console.error(`CI admission: setup=${setup}; ${setup ? 'real work or uncertainty' : 'coverage owns source tests; no duplicate shard work'}`);
  console.log(setup ? 'true' : 'false');
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
