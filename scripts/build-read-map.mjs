#!/usr/bin/env node
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { isMainModule, parseArgv } from './lib/argv.mjs';

// `node --test` loads a reporter before any TypeScript loader, so the process that loads this file as its reporter
// cannot read a .ts module. It needs none: only the map build does.
const asReporter = process.execArgv.some((arg) => arg.endsWith('build-read-map.mjs'));
const { buildReadMap, readReadRecords } = asReporter ? {} : await import('../src/lib/affected-suites.ts');

const OPTIONS = { records: { type: 'string' }, sha: { type: 'string' }, output: { type: 'string' }, 'keep-passing': { type: 'string' } };
const HELP = 'build-read-map.mjs --records <record directory> --sha <tested commit> --output <read-map.json>\n' +
  '       build-read-map.mjs --records <record directory> --keep-passing <suite results>';

/**
 * W1-T19348: a node:test reporter. It writes one line for each finished test file, then one for the closing summary.
 * A file's own row is the top-level one named by its path. It carries an error when any test in the file failed,
 * wherever that test was declared, and when the file did not load or exited red, so no other row has to be tied to a file.
 */
export default async function* suiteResults(source) {
  for await (const { type, data } of source) {
    const suite = data?.file && relative(process.cwd(), data.file).split(sep).join('/');
    if (type === 'test:complete' && data.nesting === 0 && data.name === suite) {
      yield JSON.stringify({ suite, passed: data.details?.error === undefined }) + '\n';
    }
    if (type === 'test:summary' && data.file === undefined) yield JSON.stringify({ finished: true, success: data.success }) + '\n';
  }
}

/** The suites a finished run proves passed. Throws when the run did not finish, or was red with no failing suite named. */
export function passingSuites(text) {
  const rows = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const closing = rows.find((row) => row.finished === true);
  if (closing === undefined) throw new Error('the test run ended before its summary');
  const suites = rows.filter((row) => typeof row.suite === 'string');
  const failed = new Set(suites.filter((row) => row.passed !== true).map((row) => row.suite));
  if (closing.success !== true && failed.size === 0) throw new Error('the test run was red, and no failure names a test file');
  return new Set(suites.map((row) => row.suite).filter((suite) => !failed.has(suite)));
}

/** Deletes every record whose suite is not proven to have passed. Returns what is left and what was dropped. */
export function keepPassingRecords(records, resultsFile) {
  const passed = passingSuites(readFileSync(resultsFile, 'utf8'));
  const dropped = [];
  let kept = 0;
  for (const name of readdirSync(records).sort()) {
    let suite;
    try {
      suite = JSON.parse(readFileSync(join(records, name), 'utf8')).suite;
    } catch {
      // A half-written record names no suite, so it is dropped under its own file name.
    }
    if (typeof suite === 'string' && passed.has(suite)) {
      kept += 1;
      continue;
    }
    rmSync(join(records, name), { force: true });
    dropped.push(suite ?? name);
  }
  return { kept, dropped };
}

/** The nightly shard's step: filter the records, name each dropped suite, and say whether anything may be uploaded. */
function keepPassing(records, resultsFile, env) {
  let kept = 0;
  let lines;
  try {
    const result = keepPassingRecords(records, resultsFile);
    kept = result.kept;
    lines = [`- Read map: kept the records of ${kept} passing suite(s) and dropped ${result.dropped.length}.`,
      ...result.dropped.map((suite) => `  - dropped \`${suite}\``)];
  } catch (error) {
    lines = [`- Read map: kept no record of this shard: ${error.message}.`];
  }
  console.log(lines.join('\n'));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `upload=${kept > 0}\n`);
  return 0;
}

export function main(argv, env = process.env) {
  let args;
  try {
    args = parseArgv(argv, OPTIONS, { allowPositionals: false, helpText: HELP });
  } catch (error) {
    console.error(`build-read-map: ${error.message}`);
    return 2;
  }
  if (args.helpRequested) return 0;
  const { records, sha, output, 'keep-passing': results } = args.values;
  if (records && results) return keepPassing(records, results, env);
  if (!records || !output || !/^[0-9a-f]{40}$/.test(sha ?? '')) {
    console.error('build-read-map: --records, --output and a 40-hex --sha are required');
    return 2;
  }
  try {
    for (const entry of readdirSync(records, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) throw new Error(`${entry.name} is not a read record`);
    }
    const read = readReadRecords(records);
    if (read.problems.length > 0) throw new Error(read.problems.join('; '));
    if (read.records.length === 0) throw new Error(`no read records in ${records}`);
    const invalid = read.records.find((record) =>
      [...record.reads, ...record.listed].some((path) => typeof path !== 'string' || path.length === 0));
    if (invalid) throw new Error(`${invalid.suite} has an invalid read path`);

    const map = buildReadMap(read.records, { sha });
    mkdirSync(dirname(output), { recursive: true });
    const staging = mkdtempSync(join(dirname(output), '.read-map-'));
    try {
      const next = join(staging, 'read-map.json.next');
      writeFileSync(next, JSON.stringify(map) + '\n');
      renameSync(next, output);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    console.log(`build-read-map: ${output} for ${sha}: ${map.suites.length} suite(s), ${map.unknownDescriptorSuites.length} with unknown descriptor coverage`);
    return 0;
  } catch (error) {
    console.error(`build-read-map: ${error.message}; no map written`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
