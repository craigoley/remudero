#!/usr/bin/env node
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildReadMap, readReadRecords } from '../src/lib/affected-suites.ts';
import { isMainModule, parseArgv } from './lib/argv.mjs';

const OPTIONS = { records: { type: 'string' }, sha: { type: 'string' }, output: { type: 'string' } };
const HELP = 'build-read-map.mjs --records <record directory> --sha <tested commit> --output <read-map.json>';

export function main(argv) {
  let args;
  try {
    args = parseArgv(argv, OPTIONS, { allowPositionals: false, helpText: HELP });
  } catch (error) {
    console.error(`build-read-map: ${error.message}`);
    return 2;
  }
  if (args.helpRequested) return 0;
  const { records, sha, output } = args.values;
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
