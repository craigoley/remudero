#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { closeSync, constants, copyFileSync, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { createRequire, SourceMap } from 'node:module';
import { parseArgs, promisify } from 'node:util';
import { isMainModule } from "./lib/argv.mjs";
import { parseLcovRecords } from './lib/lcov.mjs';
import { decodeCoverageChunk, encodeCoverageChunk, readCoverageChunkBytes, validCoverageChunkEncoding } from './lib/coverage-chunk-codec.mjs';

const RAW_COVERAGE_FILE = /^coverage-\d+-\d{13}-\d+\.json$/;
const COMPACT_COVERAGE_FILE = /^coverage-bundle-\d+-\d{13}-\d+\.json$/;
const COMPACT_FORMAT = 'rmd-v8-coverage-bundle-v1';
const CORPUS_FILE = /^coverage-corpus-(\d+)-(\d{13})\.json$/;
const CORPUS_PIECE = /^coverage-(?:corpus|maps|reports)-/;
const LEGACY_CORPUS_FORMAT = 'rmd-v8-coverage-corpus-v2';
const CORPUS_FORMAT = 'rmd-v8-coverage-corpus-v3';
const CHUNK_BYTES = 64 * 1024 ** 2;
const CORPUS_LOCK = '.coverage-corpus-write.lock';
// Peak of one translating process on real reports (1.8 GB, 2026-12-16). Eight at once on a 16 GB host ran slower than one.
const PART_PEAK_BYTES = 2 * 1024 ** 3;
// W1-T5923: a shard's reports already translated through pinned Node's source mapper, plus the line
// state that translation leaves behind, so the aggregator replays only the range merge.
const PREMAPPED_FILE = /^coverage-premapped-(\d+)-(\d{13})\.json$/;
const PREMAPPED_PIECE = /^coverage-(?:premapped|lines|mapped|hits)-/;
const PREMAPPED_FORMAT = 'rmd-v8-coverage-premapped-v1';
// A premapped corpus splits its records into this many buckets by source file, so a merge worker reads only its own.
const BUCKET_COUNT = 16;
const BUCKET_CHUNK_BYTES = 8 * 1024 ** 2;
// Above the peak of one merge worker (0.4 GB on 2.7 GB of shards, 2026-12-26), and the input that is worth starting one for.
const MERGE_PEAK_BYTES = 1024 ** 3;
const MERGE_WORKER_INPUT_BYTES = 32 * 1024 ** 2;
// W1-T6108: test/setup/tmp-hygiene.ts's record of which suite spawned the child reports beside it.
const CHILD_RECORD_FILE = /^rmd-v8-children-\d+-\d{13}\.json$/;
const CHILD_RECORD_FORMAT = 'rmd-v8-child-suites-v1';
const digest = source => createHash('sha256').update(source).digest('hex');

/** The bucket of `url`'s records. It follows the file path, because hits are kept by path and `a.ts?x=1` has the path of `a.ts`. */
function bucketFinder(bucketCount) {
  const known = new Map();
  return (url) => {
    let bucket = known.get(url);
    if (bucket !== undefined) return bucket;
    let path = url;
    try {
      path = fileURLToPath(url);
    } catch { /* A source map can name a source that is no file. No report names one, so its text stays under any stable key. */ }
    bucket = createHash('sha256').update(path).digest().readUInt32BE() % bucketCount;
    known.set(url, bucket);
    return bucket;
  };
}

function fileBytes(file) {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return fstatSync(descriptor).size;
  } finally {
    closeSync(descriptor);
  }
}

function coverageFilesUnder(directory, includeBundles = false) {
  const root = resolve(directory);
  const files = [];
  function walk(path) {
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch (error) {
      throw new Error(`cannot read raw coverage directory ${directory}: ${error.message}`);
    }
    if (includeBundles && entries.some(entry => CORPUS_PIECE.test(entry.name) || entry.name === CORPUS_LOCK)) {
      const manifests = entries.filter(entry => entry.isFile() && CORPUS_FILE.test(entry.name));
      if (manifests.length !== 1 || entries.some(entry => entry.name === CORPUS_LOCK || entry.name.endsWith('.part') ||
          RAW_COVERAGE_FILE.test(entry.name) || COMPACT_COVERAGE_FILE.test(entry.name))) {
        throw new Error(`${path} contains incomplete or mixed chunked coverage`);
      }
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (
        entry.isFile() &&
        (RAW_COVERAGE_FILE.test(entry.name) || (includeBundles && (COMPACT_COVERAGE_FILE.test(entry.name) || CORPUS_FILE.test(entry.name))))
      ) files.push(child);
    }
  }
  walk(root);
  return files.sort();
}

export function assertPinnedNodeVersion() {
  const expected = readFileSync(new URL('../.nvmrc', import.meta.url), 'utf8').trim().replace(/^v/, '');
  const running = process.version.replace(/^v/, '');
  if (running !== expected) {
    throw new Error(
      `raw coverage merge requires the repository-pinned Node ${expected}; running ${running}`,
    );
  }
}

function loadTestCoverage() {
  assertPinnedNodeVersion();
  try {
    const require = createRequire(import.meta.url);
    return require('internal/test_runner/coverage').TestCoverage;
  } catch (error) {
    throw new Error(`Node's pinned raw coverage merger is unavailable; invoke with node --expose-internals (${error.message})`);
  }
}

/**
 * Construct Node's internal `TestCoverage` for either supported runtime. Node 22 takes seven
 * positional arguments `(dir, origDir, cwd, excludeGlobs, includeGlobs, sourceMaps, thresholds)`;
 * Node 24 takes `(dir, origDir, options)` with `{ cwd, coverageExcludeGlobs, coverageIncludeGlobs,
 * sourceMaps, lineCoverage, branchCoverage, functionCoverage }`. Passing the old shape to the new
 * constructor silently drops the globs and source maps, so the shape is chosen from the
 * constructor's own arity, and any other arity is refused rather than guessed.
 */
export function newTestCoverage(TestCoverage, { cwd, excludeGlobs, includeGlobs, sourceMaps }) {
  if (TestCoverage.length === 7) {
    return new TestCoverage('', undefined, cwd, excludeGlobs, includeGlobs, sourceMaps, { line: 0, branch: 0, function: 0 });
  }
  if (TestCoverage.length === 3) {
    return new TestCoverage('', undefined, {
      cwd,
      coverageExcludeGlobs: excludeGlobs,
      coverageIncludeGlobs: includeGlobs,
      sourceMaps,
      lineCoverage: 0,
      branchCoverage: 0,
      functionCoverage: 0,
    });
  }
  throw new Error(`Node ${process.versions.node}'s TestCoverage takes ${TestCoverage.length} arguments; this merger knows the 7-argument (Node 22) and 3-argument (Node 24) shapes`);
}

export function stageRawCoverageFile(file, staged, { link = linkSync, copy = copyFileSync } = {}) {
  try {
    link(file, staged);
    return 0;
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    copy(file, staged);
    return fileBytes(staged);
  }
}

/** Render Node-compatible LCOV after raw-range merging, omitting branches without a valid source line. */
export function renderCoverageSummary(summary) {
  const output = ['TN:'];
  for (const file of summary.files) {
    const source = relative(summary.workingDirectory, file.path);
    output.push(`SF:${source}`);
    let functionHits = '';
    for (let index = 0; index < file.functions.length; index += 1) {
      const func = file.functions[index];
      const name = func.name || `anonymous_${index}`;
      output.push(`FN:${func.line},${name}`);
      functionHits += `FNDA:${func.count},${name}\n`;
    }
    if (functionHits) output.push(...functionHits.trimEnd().split('\n'));
    output.push(`FNF:${file.totalFunctionCount}`, `FNH:${file.coveredFunctionCount}`);
    let omittedBranches = 0;
    for (let index = 0; index < file.branches.length; index += 1) {
      const branch = file.branches[index];
      if (!Number.isInteger(branch.line) || branch.line < 1) {
        omittedBranches += 1;
        continue;
      }
      output.push(`BRDA:${branch.line},${index},0,${branch.count}`);
    }
    if (omittedBranches > 0) {
      console.error(`coverage-merge-ratchet: ${source}: branches omitted for invalid source lines: ${omittedBranches}`);
    }
    // Node counts a range with no mapped lines as covered, even if its hit count is zero.
    output.push(`BRF:${file.totalBranchCount - omittedBranches}`, `BRH:${file.coveredBranchCount - omittedBranches}`);
    for (const line of [...file.lines].sort((left, right) => left.line - right.line)) {
      output.push(`DA:${line.line},${line.count}`);
    }
    output.push(`LH:${file.coveredLineCount}`, `LF:${file.totalLineCount}`, 'end_of_record');
  }
  return `${output.join('\n')}\n`;
}

/** esbuild's name for the code a `define` substitutes. tsx's COMMONJS transform defines `import.meta`, so a module
 *  that uses it and is compiled as CommonJS carries this as a second source map source, resolved beside the module. */
const SYNTHETIC_DEFINE_SOURCE = /(?:^|\/)<define:[^>]*>$/;
/** The same source as a raw `source-map-cache` lists it: a URL, so its angle brackets are percent-encoded. */
const CACHED_DEFINE_SOURCE = /(?:^|\/)(?:<|%3C)define:[^>]*?(?:>|%3E)$/i;

/** W1-T16378: the suite a `<define:...>` record's planting report names, as `test/x.test.ts`, or null for a report
 *  that names none (a spawned child). Only the shard that planted the record can say, so it is carried in the shard artifact. */
const UNIDENTIFIED_PLANTER = 'an unidentified child process';

/** The refusal for a shard source the raw range merge never saw, naming the shard(s) and the record's functions.
 *  A `<define:...>` key is not a file at all (W1-T421): it names the CommonJS compile that produced it. */
export function missingSourceMessage(key, seen = { shards: new Set(), functions: new Set() }, plantedBy = new Set()) {
  const shards = [...seen.shards].sort((a, b) => a - b);
  const functions = [...seen.functions];
  const suites = [...plantedBy].filter((suite) => typeof suite === 'string').sort();
  const planters = [...suites, ...(plantedBy.has(null) ? [UNIDENTIFIED_PLANTER] : [])];
  const where = `coverage shard ${shards.join(', ') || '?'}` +
    (functions.length > 0 ? `; its functions: ${functions.slice(0, 8).join(', ')}${functions.length > 8 ? ', ...' : ''}` : '') +
    (SYNTHETIC_DEFINE_SOURCE.test(key) && planters.length > 0 ? `; planted by ${planters.join(', ')}` : '');
  const head = `shard LCOV has positive line hits missing from the raw range merge: ${key} (${where})`;
  if (!SYNTHETIC_DEFINE_SOURCE.test(key)) return head;
  return `${head}. This is not a source file: it is the synthetic source esbuild names when tsx compiles a module ` +
    `that uses import.meta as COMMONJS. A suite in that shard loads the real src graph through tsx's CommonJS ` +
    `loader: a generated .ts/.js module written outside any "type": "module" package scope (os.tmpdir() has none) ` +
    `that imports src/, or a tsx/cjs/api require. That is the W1-T421 out-of-root import (test/helpers/mutant-module.ts); ` +
    `the functions above live in the src modules it re-entered. Give the generated module an .mts/.mjs name or ` +
    `write {"type":"module"} into its directory's package.json.`;
}

/** The path a source file has in a report of `workingDirectory`. */
function sourceKey(workingDirectory, sourceFile) {
  return relative(workingDirectory, resolve(workingDirectory, sourceFile)).split(sep).join('/');
}

/** The highest hit count of each line in the shards' own LCOV, and where each covered source was seen. It needs no merge,
 *  so it is read while the workers merge. */
function readShardLineHits(lcovTexts, workingDirectory = process.cwd()) {
  if (!Array.isArray(lcovTexts) || lcovTexts.length === 0) throw new Error('at least one shard lcov is required');
  const shardHits = new Map();
  /** key -> { shards, functions } for every source a shard reports a positive line hit on, so a refusal names them. */
  const positive = new Map();
  for (const [shard, text] of lcovTexts.entries()) {
    if (typeof text !== 'string' || text.length === 0) throw new Error(`coverage shard ${shard + 1} has empty lcov`);
    const records = parseLcovRecords(text);
    if (records.length === 0) throw new Error(`coverage shard ${shard + 1} lcov has no source records`);
    for (const record of records) {
      if (!record.sourceFile) throw new Error(`coverage shard ${shard + 1} has an empty SF record`);
      const key = sourceKey(workingDirectory, record.sourceFile);
      let lines = shardHits.get(key);
      if (!lines) { lines = new Map(); shardHits.set(key, lines); }
      for (const { line, hits } of record.da) {
        if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(hits) || hits < 0) {
          throw new Error(`coverage shard ${shard + 1} has an invalid DA record for ${record.sourceFile}`);
        }
        lines.set(line, Math.max(lines.get(line) ?? 0, hits));
      }
      if (record.da.some(({ hits }) => hits > 0)) {
        const seen = positive.get(key) ?? { shards: new Set(), functions: new Set() };
        seen.shards.add(shard + 1);
        for (const { names } of record.fn) for (const name of names) if (name) seen.functions.add(name);
        positive.set(key, seen);
      }
    }
  }
  return { shardCount: lcovTexts.length, shardHits, positive };
}

/** Union line-hit evidence from independently generated shard LCOV. Node's serial raw-range merge
 *  can zero a line hit present in one shard; max per (SF, line) is the set union for line coverage,
 *  while branch/function totals remain sourced from the raw range merge. */
export function mergeShardLineHits(summary, lcovTexts, definePlanters = []) {
  return raiseShardLineHits(summary, readShardLineHits(lcovTexts, summary.workingDirectory), definePlanters);
}

function raiseShardLineHits(summary, { shardCount, shardHits, positive }, definePlanters) {
  const aggregate = new Map();
  let rescuedLines = 0;
  let rescuedHits = 0;
  for (const file of summary.files) {
    const key = sourceKey(summary.workingDirectory, file.path);
    aggregate.set(key, file);
    const shardLines = shardHits.get(key);
    if (!shardLines) continue;
    const lineByNumber = new Map(file.lines.map((line) => [line.line, line]));
    const coveredBefore = file.lines.filter((line) => line.count > 0).length;
    const ignoredLines = file.coveredLineCount - coveredBefore;
    for (const [lineNumber, hits] of shardLines) {
      if (hits === 0) continue;
      const line = lineByNumber.get(lineNumber);
      if (!line) throw new Error(`shard LCOV reports a positive hit outside aggregate source ${key}:${lineNumber}`);
      if (hits > line.count) {
        if (line.count <= 0) rescuedLines++;
        rescuedHits += hits - line.count;
        line.count = hits;
      }
    }
    const coveredAfter = file.lines.filter((line) => line.count > 0).length;
    file.coveredLineCount = ignoredLines + coveredAfter;
    file.coveredLinePercent = file.totalLineCount === 0 ? 100 : (file.coveredLineCount / file.totalLineCount) * 100;
  }
  for (const [key, lines] of shardHits) {
    if ([...lines.values()].some((hits) => hits > 0) && !aggregate.has(key)) {
      const seen = positive.get(key);
      const plantedBy = new Set();
      for (const shard of seen?.shards ?? []) for (const suite of definePlanters[shard - 1] ?? []) plantedBy.add(suite);
      throw new Error(missingSourceMessage(key, seen, plantedBy));
    }
  }
  summary.totals.coveredLineCount = summary.files.reduce((sum, file) => sum + file.coveredLineCount, 0);
  summary.totals.coveredLinePercent = summary.totals.totalLineCount === 0 ? 100 :
    (summary.totals.coveredLineCount / summary.totals.totalLineCount) * 100;
  return { shardCount, rescuedLines, rescuedHits };
}

function readCoverageBytes(file, limit = Infinity) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error(`${file} exceeds its coverage file byte bound or is not regular`);
  return readCoverageChunkBytes(file, stat.size, limit);
}

function readCoverageSource(file, limit = Infinity) {
  return readCoverageBytes(file, limit).toString('utf8');
}

/**
 * W1-T6083: the suite one raw process report ran, repo-relative, as `{ test, root }` — or {} for a
 * spawned child's report, which names no suite. Compaction drops every test/** script, so this is
 * read BEFORE the filter; it is what lets an impact map say which suite executed what.
 */
export function reportSuiteIdentity(result, cwd = process.cwd()) {
  for (const script of result) {
    if (typeof script?.url !== 'string' || !script.url.startsWith('file:')) continue;
    const rel = relative(cwd, fileURLToPath(script.url)).split(sep).join('/');
    if (/^test\/.*\.test\.ts$/.test(rel)) return { test: rel, root: pathToFileURL(cwd + sep).href };
  }
  return {};
}

/**
 * W1-T6108: the suite that spawned each child report in `directory`, read from the
 * `rmd-v8-children-*.json` records test/setup/tmp-hygiene.ts writes when it moves a suite's children's
 * reports into the flat coverage directory — absolute report path to repo-relative suite. A record
 * that is not the setup's own shape throws: crediting a child to a guessed suite is worse than none.
 */
export function childSuitesIn(directory) {
  const suites = new Map();
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    throw new Error(`cannot read raw coverage directory ${directory}: ${error.message}`);
  }
  for (const name of names.filter((n) => CHILD_RECORD_FILE.test(n)).sort()) {
    const path = join(directory, name);
    const record = JSON.parse(readCoverageSource(path, CHUNK_BYTES));
    if (record?.format !== CHILD_RECORD_FORMAT || typeof record.suite !== 'string' || !/^test\/.*\.test\.ts$/.test(record.suite) ||
        !Array.isArray(record.reports) || record.reports.some((r) => typeof r !== 'string' || !RAW_COVERAGE_FILE.test(r))) {
      throw new Error(`${path} is not a valid ${CHILD_RECORD_FORMAT} record`);
    }
    for (const report of record.reports) suites.set(join(directory, report), record.suite);
  }
  return suites;
}

/** The identity a raw report at `file` carries: the suite that spawned it, when a record names
 *  one, else the suite its own scripts name, else its process's (W1-T19927). */
function rawReportIdentity(file, result, childSuites, cwd = process.cwd()) {
  const { recorded, mainReportOf } = childSuites(dirname(file));
  const spawnedBy = recorded.get(file);
  if (spawnedBy !== undefined) return { test: spawnedBy, root: pathToFileURL(cwd + sep).href, child: true };
  const own = reportSuiteIdentity(result, cwd);
  const main = own.test === undefined ? mainReportOf(file) : undefined;
  if (main === undefined) return own;
  const raw = JSON.parse(readCoverageSource(main));
  return Array.isArray(raw?.result) ? rawReportIdentity(main, raw.result, childSuites, cwd) : own;
}

/**
 * W1-T19927: a thread that a suite never ends writes its report after every exit handler, so no record names it, and its
 * scripts name no suite. Its process does: V8 names a report `coverage-<pid>-<time>-<thread>.json`, and thread 0 is the
 * main one. A pid used twice is told apart by the time nearest. A main report has no other to ask, so it gets undefined.
 */
export function mainReportsIn(directory) {
  const parts = (name) => /^coverage-(\d+)-(\d{13})-(\d+)\.json$/.exec(name)?.slice(1).map(Number);
  const mains = readdirSync(directory).filter((name) => parts(name)?.[2] === 0);
  return (file) => {
    const [pid, time, thread] = parts(basename(file)) ?? [];
    if (!thread) return undefined;
    const distance = (name) => Math.abs(parts(name)[1] - time);
    const nearest = mains.filter((name) => parts(name)[0] === pid).sort((a, b) => distance(a) - distance(b))[0];
    return nearest === undefined ? undefined : join(directory, nearest);
  };
}

/** `childSuitesIn` and `mainReportsIn`, read once per directory. */
function childSuiteCache() {
  const cache = new Map();
  return (directory) => {
    if (!cache.has(directory)) cache.set(directory, { recorded: childSuitesIn(directory), mainReportOf: mainReportsIn(directory) });
    return cache.get(directory);
  };
}

function restoreReport(report, sourceMaps, file) {
  if (!Array.isArray(report?.result) || typeof report.sourceMapRefs !== 'object' || report.sourceMapRefs === null || Array.isArray(report.sourceMapRefs)) {
    throw new Error(`${file} contains an invalid compact process report`);
  }
  const cache = Object.create(null);
  for (const [url, index] of Object.entries(report.sourceMapRefs)) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= sourceMaps.length) {
      throw new Error(`${file} contains an invalid source-map reference for ${url}`);
    }
    cache[url] = sourceMaps[index];
  }
  if (report.result.length === 0) throw new Error(`${file} contains an invalid compact process report`);
  const identity = typeof report.test === 'string' && typeof report.root === 'string'
    ? { test: report.test, root: report.root, ...(report.child === true ? { child: true } : {}) } : {};
  return { result: report.result, 'source-map-cache': cache, ...identity };
}

/** W1-T16378: whether `report`'s source-map-cache holds a `<define:...>` source, i.e. it loaded a module tsx compiled as CommonJS. */
function plantsDefineSource(report) {
  for (const entry of Object.values(report?.['source-map-cache'] ?? {})) {
    const sources = entry?.data?.sources ?? entry?.sources;
    if (Array.isArray(sources) && sources.some((source) => typeof source === 'string' && CACHED_DEFINE_SOURCE.test(source))) return true;
  }
  return false;
}

/** A coverageReports hook that adds to `planters` the suite (or null) of each report that plants a define source. */
function notingDefinePlanters(planters) {
  return (report, identity) => {
    if (plantsDefineSource(report)) planters.add(typeof identity?.test === 'string' ? identity.test : null);
  };
}

/** Validate a chunked manifest's piece names, sizes and checksums against its directory, and return
 *  a reader that re-verifies each chunk's bytes and digest before parsing it. */
function verifiedChunkReader(file, manifest, format, piecePattern, stem, groups, bytes) {
  const expected = new Set([basename(file)]);
  const encoded = format === CORPUS_FORMAT;
  for (const [kind, chunks] of groups) for (const [index, chunk] of chunks.entries()) {
    const suffix = encoded && chunk?.encoding === 'gzip' ? '.json.gz' : '.json';
    const name = `coverage-${kind}-${stem[1]}-${stem[2]}-${String(index).padStart(8, '0')}${suffix}`;
    if (chunk?.file !== name || !Number.isSafeInteger(chunk.bytes) || chunk.bytes < 1 || chunk.bytes > manifest.maxChunkBytes ||
        !Number.isSafeInteger(chunk.entries) || chunk.entries < 1 || !/^[a-f0-9]{64}$/.test(chunk.sha256) ||
        (encoded && !validCoverageChunkEncoding(chunk, manifest.maxChunkBytes)) ||
        (!encoded && chunk.encoding !== undefined) ||
        (manifest.bucketCount === undefined ? chunk.bucket !== undefined
          : !Number.isSafeInteger(chunk.bucket) || chunk.bucket < 0 || chunk.bucket >= manifest.bucketCount)) {
      throw new Error(`${file} has unsafe or invalid chunk metadata`);
    }
    expected.add(name);
  }
  const actual = readdirSync(dirname(file)).filter(name => piecePattern.test(name));
  if (actual.length !== expected.size || actual.some(name => !expected.has(name))) throw new Error(`${file} has incomplete or extra coverage chunks`);
  return (chunk, key) => {
    const path = join(dirname(file), chunk.file);
    const data = readCoverageChunkBytes(path, chunk.bytes, manifest.maxChunkBytes);
    if (!encoded && digest(data) !== chunk.sha256) throw new Error(`${path} has a coverage chunk checksum mismatch`);
    const source = encoded ? decodeCoverageChunk(data, chunk, manifest.maxChunkBytes) : data.toString('utf8');
    const parsed = JSON.parse(source);
    const placed = key === 'reports' && chunk.bucket !== undefined;
    if (parsed?.format !== format || !Array.isArray(parsed[key]) || parsed[key].length !== chunk.entries ||
        (placed && (!Array.isArray(parsed.places) || parsed.places.length !== chunk.entries))) {
      throw new Error(`${path} has invalid coverage chunk contents`);
    }
    bytes.inputBytes += data.length;
    return placed ? parsed.reports.map((scripts, index) => ({ scripts, place: parsed.places[index] })) : parsed[key];
  };
}

function* corpusReports(file, manifest, bytes) {
  const stem = CORPUS_FILE.exec(basename(file));
  if (![CORPUS_FORMAT, LEGACY_CORPUS_FORMAT].includes(manifest?.format) || !Number.isSafeInteger(manifest.maxChunkBytes) ||
      manifest.maxChunkBytes < 1024 || manifest.maxChunkBytes > CHUNK_BYTES ||
      !Number.isSafeInteger(manifest.reportCount) || manifest.reportCount < 1 ||
      !Number.isSafeInteger(manifest.sourceMapCount) || manifest.sourceMapCount < 0 ||
      !Number.isSafeInteger(manifest.rawFileCount) || manifest.rawFileCount < manifest.reportCount ||
      !Array.isArray(manifest.mapChunks) || !Array.isArray(manifest.reportChunks)) {
    throw new Error(`${file} has an invalid chunked coverage manifest`);
  }
  addRecordedDrops(manifest, bytes, file);
  const readChunk = verifiedChunkReader(file, manifest, manifest.format, CORPUS_PIECE, stem,
    [['maps', manifest.mapChunks], ['reports', manifest.reportChunks]], bytes);
  const sourceMaps = [];
  for (const chunk of manifest.mapChunks) for (const map of readChunk(chunk, 'sourceMaps')) {
    if (typeof map !== 'object' || map === null || Array.isArray(map)) throw new Error(`${file} contains an invalid compact source map`);
    sourceMaps.push(map);
  }
  if (sourceMaps.length !== manifest.sourceMapCount) throw new Error(`${file} has a source-map count mismatch`);
  let count = 0;
  for (const chunk of manifest.reportChunks) for (const report of readChunk(chunk, 'reports')) {
    count++;
    bytes.rawFileCount++;
    yield restoreReport(report, sourceMaps, file);
  }
  if (count !== manifest.reportCount) throw new Error(`${file} has a process-report count mismatch`);
}

/**
 * A process that loads one `.ts` file through BOTH tsx loaders (an ESM import and a CJS require)
 * reports two scripts under one URL, but `source-map-cache` is keyed by URL and holds ONE map. Node
 * maps both instances with it, so the other instance's offsets land on unrelated lines and its
 * zero-count ranges erase real hits from every other process at the range merge (#9835: a pre-push
 * fixture's children zeroed src/lib/worker-home.ts across all eight shards). A repeated URL keeps
 * only the instances whose generated length the cached map describes; a URL that is not repeated,
 * or has no cached map, is untouched.
 */
export function scriptsTheSourceMapDescribes(result, sourceMapCache) {
  const seen = new Map();
  for (const script of result) seen.set(script?.url, (seen.get(script?.url) ?? 0) + 1);
  if (![...seen.values()].some((n) => n > 1)) return result;
  return result.filter((script) => {
    const lineLengths = sourceMapCache?.[script.url]?.lineLengths;
    if (seen.get(script.url) === 1 || !Array.isArray(lineLengths)) return true;
    const generated = lineLengths.reduce((sum, n) => sum + n, 0) + lineLengths.length - 1;
    const extent = Math.max(...script.functions.flatMap((fn) => fn.ranges.filter((r) => r.startOffset === 0).map((r) => r.endOffset)));
    return extent === generated;
  });
}

function retainDescribedScripts(result, sourceMapCache, counts) {
  const retained = scriptsTheSourceMapDescribes(result, sourceMapCache);
  counts.droppedRepeatInstances += result.length - retained.length;
  return retained;
}

function addRecordedDrops(record, counts, file) {
  const dropped = record.droppedRepeatInstances === undefined ? 0 : record.droppedRepeatInstances;
  if (!Number.isSafeInteger(dropped) || dropped < 0) throw new Error(`${file} has an invalid droppedRepeatInstances count`);
  counts.droppedRepeatInstances += dropped;
}

// W1-T17156 — A LINE ABOVE A CLASS IS NOT COVERED UNLESS A PROCESS RAN IT. esbuild (tsx, keepNames) opens each class
// with a static block that sets its name, and maps that block to line 1, column 0. V8 reports the class's static code
// as one function that ran once, so Node wrote "ran once" on every line from 1 to the class, over the zero of each
// uncalled function there: 85,206 of 606,511 lines in a replay of 2026-12-16.
const STATIC_CODE = '<static_initializer>';

/** `report` with each class's static code starting where the source's own static code does, past the compiler's
 *  block. `starts` keeps the answer per generated script. */
export function withoutCompilerStaticBlocks(report, starts) {
  const cache = report['source-map-cache'];
  if (!cache || !report.result?.some(({ url, functions }) => cache[url]?.data && functions.some((fn) => fn.functionName === STATIC_CODE))) return report;
  const result = report.result.map((script) => {
    const { data, lineLengths } = cache[script.url] ?? {};
    if (!data || !script.functions.some((fn) => fn.functionName === STATIC_CODE)) return script;
    let known = starts.get(data.mappings);
    if (!known) { known = new Map(); starts.set(data.mappings, known); }
    let map;
    const functions = script.functions.map((fn) => {
      if (fn.functionName !== STATIC_CODE || !fn.ranges?.length) return fn;
      const [{ startOffset, endOffset, count }, ...nested] = fn.ranges;
      const key = `${startOffset}:${endOffset}`;
      if (!known.has(key)) known.set(key, ownStaticCodeStart(map ??= new SourceMap(data, { lineLengths }), lineLengths, startOffset, endOffset));
      return { ...fn, ranges: [{ startOffset: known.get(key), endOffset, count }, ...nested] };
    });
    return { ...script, functions };
  });
  return { ...report, result };
}

/** The first offset in [start, end) that does not map to the very start of the source, or `end`. */
function ownStaticCodeStart(map, lineLengths, start, end) {
  let line = 0;
  let lineStart = 0;
  while (line < lineLengths.length && start > lineStart + lineLengths[line]) lineStart += lineLengths[line++] + 1;
  let offset = start;
  for (; offset < end; offset++) {
    if (offset > lineStart + lineLengths[line]) lineStart += lineLengths[line++] + 1;
    const { originalLine, originalColumn } = map.findEntry(line, offset - lineStart);
    if (originalLine > 0 || originalColumn > 0) break;
  }
  return offset;
}

/**
 * One source file's lines as the collector writes them. A shard holds about half a million lines, so what was written is
 * kept here in arrays: two closures on each line and a map entry for each write were most of the memory of packing one.
 */
class FileLines {
  constructor(lines, report) {
    this.source = lines.map((line) => line.src).join('');
    this.lines = lines;
    this.report = report;
    this.ignored = new Set();
    this.last = new Float64Array(lines.length);
    this.writtenIn = new Uint32Array(lines.length);
  }

  /** The last count written to each line that any report wrote, as [index, count]. */
  *writes(since = 1) {
    for (let index = 0; index < this.last.length; index++) if (this.writtenIn[index] >= since) yield [index, this.last[index]];
  }

  get written() { return this.writes(); }

  /** Put the counts that translating the current report wrote over `counts`. */
  reportWritesOnto(counts) {
    for (const [index, count] of this.writes(this.report.number)) if (index < counts.length) counts[index] = count;
  }
}

/** One of Node's coverage lines, with each write of its count, and each mark that it is ignored, kept by its file. */
class RecordedLine {
  #file; #index; #count; #ignore;

  constructor({ line, src, startOffset, endOffset, count, ignore }, file, index) {
    this.line = line; this.src = src; this.startOffset = startOffset; this.endOffset = endOffset;
    this.#file = file; this.#index = index; this.#count = count; this.#ignore = ignore;
  }

  get count() { return this.#count; }

  set count(value) {
    this.#count = value;
    this.#file.last[this.#index] = value;
    this.#file.writtenIn[this.#index] = this.#file.report.number;
  }

  get ignore() { return this.#ignore; }

  set ignore(value) {
    this.#ignore = value;
    if (value === true) this.#file.ignored.add(this.#index);
  }
}

const FIRST_MAPPING = Object.getOwnPropertySymbols(SourceMap.prototype).find(({ description }) => description === 'kMappings');

/**
 * Pinned Node's `mapCoverageWithSourceMap` for many reports of the same sources, with each place worked out once.
 *
 * Every process that loads a module reports the same source map again: five sixths of the bytes of a shard's reports are
 * maps, and nearly all are repeats. Node decodes each one and searches it twice for each range. Where a range lies in the
 * source depends only on the map and on the source text the collector read first, so both are kept here: a map is decoded
 * for the first range that needs it, and a range that another process also reported is looked up. The counts, their order
 * and every line write are Node's own. `coverage` is one collector, and the answers hold for that collector only.
 */
export function keptTranslation(coverage) {
  const known = new Map();
  const placesOf = (url, { data, lineLengths }) => {
    let kept = known.get(url);
    if (!kept) { kept = []; known.set(url, kept); }
    const sources = JSON.stringify([data.sources, data.sections, lineLengths]);
    let entry = kept.find((one) => one.mappings === data.mappings && one.sources === sources);
    if (!entry) { entry = { mappings: data.mappings, sources, ranges: new Map(), map: undefined, starts: undefined }; kept.push(entry); }
    return entry;
  };
  /** Where one generated range lies in its source, or null where Node skips it. */
  const placeRange = (entry, { data, lineLengths }, url, startOffset, endOffset) => {
    if (!entry.map) {
      entry.map = new SourceMap(data, { lineLengths });
      let offset = 0;
      entry.starts = lineLengths.map((length) => { const start = offset; offset += length + 1; return start; });
    }
    const { map, starts } = entry;
    // The first and last generated line the range touches: Node's mapRangeToLines, without the counts it writes on them.
    let first = -1, last = -1;
    for (let low = 0, high = starts.length; low <= high;) {
      const mid = Math.floor((low + high) / 2);
      const start = starts[mid], end = start + lineLengths[mid] + 1;
      if (startOffset >= start && startOffset <= end) {
        for (let line = mid; endOffset > starts[line]; line++) { if (first < 0) first = line; last = line; }
        break;
      } else if (startOffset >= end) low = mid + 1;
      else high = mid - 1;
    }
    if (first < 0) throw new Error(`${url} has a range ${startOffset}-${endOffset} outside its generated text`);
    let from = map.findEntry(first, Math.max(0, startOffset - starts[first]));
    const to = map.findEntry(last, endOffset - starts[last] - 1);
    if (!from.originalSource && to.originalSource && first === 0 && startOffset === 0) {
      const [, , originalSource, originalLine, originalColumn] = map[FIRST_MAPPING][0];
      from = { originalSource, originalLine, originalColumn };
    }
    if (!from.originalSource || from.originalSource !== to.originalSource) return null;
    const lines = coverage.getLines(from.originalSource);
    if (!lines) throw new Error(`the source map of ${url} names ${from.originalSource}, whose text could not be read`);
    const start = coverage.entryToOffset(from, lines);
    const end = coverage.entryToOffset(to, lines) + 1;
    return { source: from.originalSource, unplaced: start < 0 || end < 1, start, end, firstLine: from.originalLine, lastLine: to.originalLine, lines };
  };
  return ({ result, 'source-map-cache': cache }) => {
    if (!cache) return result;
    const translated = new Map();
    for (const script of result) {
      const { url, functions } = script;
      if (coverage.shouldSkipFileCoverage(url) || cache[url] == null) { translated.set(url, script); continue; }
      const cached = cache[url];
      const { data } = cached;
      if (!data) throw new Error(`the source map of ${url} is corrupt`);
      for (const [index, source] of data.sources.entries()) {
        const text = data.sourcesContent?.[index];
        if (text != null) coverage.getLines(source, text);
        coverage.markTypeScriptOnlyLines(source, text);
      }
      const entry = placesOf(url, cached);
      for (const { ranges, functionName, isBlockCoverage } of functions) {
        if (ranges == null) continue;
        let newUrl;
        const newRanges = [];
        for (const { startOffset, endOffset, count } of ranges) {
          const key = startOffset * 2 ** 26 + endOffset;
          let place = entry.ranges.get(key);
          if (place === undefined) { place = placeRange(entry, cached, url, startOffset, endOffset); entry.ranges.set(key, place); }
          if (place === null) continue;
          newUrl ??= place.source;
          if (place.unplaced) continue;
          for (let line = place.firstLine; line <= place.lastLine; line++) place.lines[line].count = count;
          newRanges.push({ startOffset: place.start, endOffset: place.end, count });
        }
        if (!newUrl) continue;
        let newScript = translated.get(newUrl);
        if (!newScript) { newScript = { url: newUrl, functions: [] }; }
        newScript.functions.push({ functionName, ranges: newRanges, isBlockCoverage });
        translated.set(newUrl, newScript);
      }
    }
    return [...translated.values()];
  };
}

/**
 * W1-T9481 — A LINE ANY SINGLE PROCESS RAN IS NEVER MERGED DOWN TO ZERO. A file a tsx test loads
 * (CJS-transformed, source-mapped) and a plain-node child loads natively reaches the merge in two
 * shapes. mergeCoverage joins only functions whose name and first range match, so both lists are
 * kept, and summary() writes each line's count last-writer-wins: a child that never called a
 * function writes its zero range over the hits a tsx test recorded (#11660,
 * scripts/build-child-entries.mjs:237). So each process report is also read ALONE, on a fresh copy of
 * the same pinned-Node lines with its own translation writes, and the merge raises a line to the
 * highest count any one process gave it. It never lowers one.
 */
function recordLineState(coverage, firstTexts = new Map()) {
  const lineState = new Map();
  const ownTexts = {};
  const staticStarts = new Map();
  let translate;
  const report = { number: 0 };
  const getLines = coverage.getLines.bind(coverage);
  coverage.getLines = (url, source) => {
    const lines = getLines(url, firstTexts.get(url) ?? source);
    if (lines && !lineState.has(url)) {
      if (firstTexts.has(url)) ownTexts[url] = source;
      const file = new FileLines(lines, report);
      lineState.set(url, file);
      // In place: Node keeps this array and reads every later line from it.
      for (let index = 0; index < lines.length; index++) lines[index] = new RecordedLine(lines[index], file, index);
    }
    return lines;
  };
  translate = keptTranslation(coverage);
  /** Translate one report, keeping the line writes that translation made for it alone. */
  const mapReport = (raw) => {
    report.number++;
    return { result: translate(withoutCompilerStaticBlocks(raw, staticStarts)), writes: { onto: (url, counts) => lineState.get(url)?.reportWritesOnto(counts) } };
  };
  return { lineState, ownTexts, mapReport };
}

/** The largest V8 offset a raw script's whole-script ranges reach: its generated extent. */
function generatedExtent(script) {
  let extent = -1;
  for (const fn of script?.functions ?? []) for (const range of fn?.ranges ?? []) {
    if (range.startOffset === 0 && range.endOffset > extent) extent = range.endOffset;
  }
  return extent;
}

/** Node 24.21.0's private mapRangeToLines line write, over typed copies of the line offsets. */
function writeRangeOnLines({ startOffset, endOffset, count }, starts, ends, counts) {
  let start = 0;
  let end = starts.length;
  while (start <= end) {
    let mid = Math.floor((start + end) / 2);
    if (startOffset >= starts[mid] && startOffset <= ends[mid]) {
      while (mid < starts.length && endOffset > starts[mid]) {
        if (startOffset <= starts[mid] && endOffset >= ends[mid]) counts[mid] = count;
        mid++;
      }
      return;
    } else if (mid < starts.length && startOffset >= ends[mid]) {
      start = mid + 1;
    } else {
      end = mid - 1;
    }
  }
}

/**
 * Per-process line hits and instance shapes for one or more process reports. `linesFor(url)` returns
 * the pinned-Node lines the merge itself reads for a URL; `skip(url)` is the merge's own filter.
 */
function processLineHitCollector(linesFor, skip) {
  const hits = new Map();
  const extents = new Map();
  const offsets = new WeakMap();
  const addShapes = (rawResult) => {
    for (const script of rawResult) {
      if (typeof script?.url !== 'string' || skip(script.url)) continue;
      let seen = extents.get(script.url);
      if (!seen) { seen = new Set(); extents.set(script.url, seen); }
      seen.add(generatedExtent(script));
    }
  };
  const addReport = (mappedResult, writes) => {
    for (const script of mappedResult) {
      if (typeof script?.url !== 'string' || skip(script.url)) continue;
      const lines = linesFor(script.url);
      if (!lines || lines.length === 0) continue;
      let lineOffsets = offsets.get(lines);
      if (!lineOffsets) {
        lineOffsets = { starts: Float64Array.from(lines, line => line.startOffset), ends: Float64Array.from(lines, line => line.endOffset) };
        offsets.set(lines, lineOffsets);
      }
      const { starts, ends } = lineOffsets;
      const counts = new Float64Array(lines.length);
      for (let index = 0; index < lines.length; index++) counts[index] = starts[index] === ends[index] ? 1 : 0;
      writes?.onto(script.url, counts);
      for (const fn of script.functions ?? []) for (const range of fn?.ranges ?? []) writeRangeOnLines(range, starts, ends, counts);
      let best = hits.get(script.url);
      if (!best) { best = []; hits.set(script.url, best); }
      for (let index = 0; index < counts.length; index++) if (counts[index] > (best[index] ?? 0)) best[index] = counts[index];
    }
  };
  /** One record per URL: 1-based [line, count] for each non-ignored line some process hit, and its extents. */
  const records = () => {
    const out = [];
    for (const url of new Set([...hits.keys(), ...extents.keys()])) {
      const best = hits.get(url);
      const lines = best && linesFor(url);
      const lineHits = [];
      if (best) for (let index = 0; index < best.length; index++) {
        if (best[index] > 0 && !lines?.[index]?.ignore) lineHits.push([index + 1, best[index]]);
      }
      out.push({ url, hits: lineHits, extents: [...(extents.get(url) ?? [])].sort((a, b) => a - b) });
    }
    return out;
  };
  return { addShapes, addReport, records };
}

/** Fold one process line-hit record into the merge's per-path maxima and extent sets. */
function foldProcessLineHits(record, processHits, shapes, file) {
  if (typeof record?.url !== 'string' || !Array.isArray(record.hits) || !Array.isArray(record.extents) ||
      record.hits.some(hit => !Array.isArray(hit) || !Number.isSafeInteger(hit[0]) || hit[0] < 1 || !Number.isFinite(hit[1]) || hit[1] <= 0) ||
      record.extents.some(extent => !Number.isSafeInteger(extent))) {
    throw new Error(`${file} contains an invalid process line-hit record`);
  }
  // Only a script the merge's own filter kept is recorded, and that filter already read its file URL.
  const path = fileURLToPath(record.url);
  let lines = processHits.get(path);
  if (!lines) { lines = new Map(); processHits.set(path, lines); }
  for (const [line, count] of record.hits) if (count > (lines.get(line) ?? 0)) lines.set(line, count);
  let seen = shapes.get(path);
  if (!seen) { seen = new Set(); shapes.set(path, seen); }
  for (const extent of record.extents) seen.add(extent);
}

/** Raise each summary line to the highest count one process gave it; returns lines raised and files touched. */
function raiseProcessLineHits(summary, processHits) {
  let lines = 0;
  let files = 0;
  for (const file of summary.files) {
    const hits = processHits.get(file.path);
    if (!hits) continue;
    const coveredBefore = file.lines.filter((line) => line.count > 0).length;
    const ignoredLines = file.coveredLineCount - coveredBefore;
    let raised = 0;
    for (const line of file.lines) {
      const count = hits.get(line.line) ?? 0;
      if (count > line.count) { line.count = count; raised++; }
    }
    if (raised === 0) continue;
    lines += raised;
    files++;
    file.coveredLineCount = ignoredLines + file.lines.filter((line) => line.count > 0).length;
    file.coveredLinePercent = file.totalLineCount === 0 ? 100 : (file.coveredLineCount / file.totalLineCount) * 100;
  }
  if (files > 0) {
    summary.totals.coveredLineCount = summary.files.reduce((sum, file) => sum + file.coveredLineCount, 0);
    summary.totals.coveredLinePercent = summary.totals.totalLineCount === 0 ? 100 :
      (summary.totals.coveredLineCount / summary.totals.totalLineCount) * 100;
  }
  return { lines, files };
}

/** W1-T17155: leave a line covered only when one process ran it. Range trees of several processes can combine into a
 *  count no process recorded, and a shard report must not add such a line to the final merge. */
function keepProcessLines(summary, processHits) {
  for (const file of summary.files) {
    const hits = processHits.get(file.path);
    let dropped = 0;
    for (const line of file.lines) {
      if (line.count <= 0 || hits?.has(line.line)) continue;
      if (line.ignore) continue;
      line.count = 0;
      dropped++;
    }
    if (dropped === 0) continue;
    file.coveredLineCount -= dropped;
    file.coveredLinePercent = (file.coveredLineCount / file.totalLineCount) * 100;
    summary.totals.coveredLineCount -= dropped;
  }
  summary.totals.coveredLinePercent = (summary.totals.coveredLineCount / summary.totals.totalLineCount) * 100;
}

function* coverageReports(directories, bytes, onReport = () => {}, chosen = undefined) {
  const childSuites = childSuiteCache();
  for (const directory of directories) {
    const files = coverageFilesUnder(directory, true);
    if (files.length === 0) throw new Error(`${directory} contains no V8 coverage files`);
    for (const file of files) {
      if (chosen && !chosen.has(file)) continue;
      const source = readCoverageSource(file, CORPUS_FILE.test(basename(file)) ? CHUNK_BYTES : Infinity);
      bytes.inputBytes += Buffer.byteLength(source);
      const parsed = JSON.parse(source);
      if (CORPUS_FILE.test(basename(file))) {
        for (const report of corpusReports(file, parsed, bytes)) {
          onReport(report, report);
          yield report;
        }
        continue;
      }
      if (!COMPACT_COVERAGE_FILE.test(basename(file))) {
        bytes.rawFileCount += 1;
        const spawnedBy = Array.isArray(parsed?.result) ? rawReportIdentity(file, parsed.result, childSuites) : {};
        if (Array.isArray(parsed?.result)) parsed.result = retainDescribedScripts(parsed.result, parsed['source-map-cache'], bytes);
        onReport(parsed, spawnedBy);
        yield spawnedBy.test ? { ...parsed, ...spawnedBy } : parsed;
        continue;
      }
      if (parsed?.format !== COMPACT_FORMAT || !Array.isArray(parsed.sourceMaps) || !Array.isArray(parsed.reports)) {
        throw new Error(`${file} is not a valid ${COMPACT_FORMAT} report`);
      }
      addRecordedDrops(parsed, bytes, file);
      for (const report of parsed.reports) {
        bytes.rawFileCount += 1;
        const restored = restoreReport(report, parsed.sourceMaps, file);
        onReport(restored, restored);
        yield restored;
      }
    }
  }
}

/**
 * Deduplicate repeated source maps without changing process-report boundaries or V8 ranges. Node's
 * source-map translation mutates line-hit state in report order, so even a plausible pre-merge can
 * change LCOV totals: the final pass rebuilds the retained reports unchanged, then pinned Node maps
 * and merges them exactly once.
 */
function collectCompactReports(directories, onMap, onReport) {
  if (directories.length === 0) throw new Error('at least one raw coverage directory is required');
  assertPinnedNodeVersion();
  const TestCoverage = loadTestCoverage();
  const collector = newTestCoverage(TestCoverage, { cwd: process.cwd(), excludeGlobs: ['test/**'], includeGlobs: undefined, sourceMaps: false });
  const sourceMapIndexes = new Map();
  let rawFileCount = 0;
  let reportCount = 0;
  const counts = { droppedRepeatInstances: 0 };
  const childSuites = childSuiteCache();

  for (const directory of directories) {
    const files = coverageFilesUnder(directory);
    if (files.length === 0) throw new Error(`${directory} contains no V8 coverage files`);
    for (const file of files) {
      const raw = JSON.parse(readCoverageSource(file));
      rawFileCount += 1;
      if (!Array.isArray(raw?.result)) throw new Error(`${file} has invalid raw coverage results`);
      const identity = rawReportIdentity(file, raw.result, childSuites);
      const result = retainDescribedScripts(raw.result, raw['source-map-cache'], counts).filter((script) => !collector.shouldSkipFileCoverage(script.url));
      if (result.length === 0) continue;
      const sourceMapRefs = Object.create(null);
      for (const script of result) {
        const sourceMap = raw['source-map-cache']?.[script.url];
        if (sourceMap === undefined || sourceMap === null) continue;
        if (typeof sourceMap !== 'object' || Array.isArray(sourceMap)) throw new Error(`${file} contains an invalid raw source map`);
        const serializedSourceMap = JSON.stringify(sourceMap);
        let sourceMapIndex = sourceMapIndexes.get(serializedSourceMap);
        if (sourceMapIndex === undefined) {
          sourceMapIndex = sourceMapIndexes.size;
          sourceMapIndexes.set(serializedSourceMap, sourceMapIndex);
          onMap(serializedSourceMap, sourceMap);
        }
        sourceMapRefs[script.url] = sourceMapIndex;
      }
      onReport({ result, sourceMapRefs, ...identity });
      reportCount++;
    }
  }

  if (reportCount === 0) throw new Error('raw coverage compaction produced no source records');
  return { rawFileCount, reportCount, sourceMapCount: sourceMapIndexes.size, ...counts };
}

export function compactRawCoverageDirectories(directories) {
  const sourceMaps = [];
  const reports = [];
  const { rawFileCount, droppedRepeatInstances } = collectCompactReports(directories, (_source, map) => sourceMaps.push(map), report => reports.push(report));
  return { rawFileCount, bundle: { format: COMPACT_FORMAT, sourceMaps, reports, droppedRepeatInstances } };
}

function atomicCoverageFile(path, source) {
  const temporary = `${path}.part`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, source); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, path);
}

/** Bounded, checksummed chunk files of one JSON array (`key`), shared by the compact corpus and the
 *  premapped corpus so both carry the same size, order and integrity guarantees. A premapped entry goes to a chunk of its
 *  own `bucket`; a report entry also keeps its `place`: the report's number, then where each of its scripts stood. */
function chunkWriter(outputDirectory, stem, format, kind, key, maxChunkBytes) {
  const header = `{"format":${JSON.stringify(format)},"${key}":[`;
  const emptyBytes = Buffer.byteLength(header) + 2;
  const chunks = [];
  const open = new Map();
  const flush = (bucket) => {
    const { pending, places } = open.get(bucket);
    open.delete(bucket);
    const source = `${header}${pending.join(',')}]${places.length > 0 ? `,"places":[${places.join(',')}]` : ''}}`;
    const encoded = format === CORPUS_FORMAT ? encodeCoverageChunk(source) : undefined;
    const data = encoded?.data ?? Buffer.from(source);
    const suffix = encoded?.encoding === 'gzip' ? '.json.gz' : '.json';
    const file = `coverage-${kind}-${stem}-${String(chunks.length).padStart(8, '0')}${suffix}`;
    atomicCoverageFile(join(outputDirectory, file), data);
    const codec = encoded ? { encoding: encoded.encoding, decodedBytes: encoded.decodedBytes } : {};
    chunks.push({ file, bytes: data.length, sha256: encoded?.sha256 ?? digest(data), entries: pending.length, ...codec, ...(bucket === undefined ? {} : { bucket }) });
  };
  return { chunks, flush: () => { for (const bucket of [...open.keys()].sort((a, b) => a - b)) flush(bucket); }, add: (source, bucket, place) => {
    const bytes = Buffer.byteLength(source) + (place === undefined ? 0 : place.length + 1);
    const empty = emptyBytes + (place === undefined ? 0 : ',"places":[]'.length);
    if (empty + bytes > maxChunkBytes) throw new Error(`single coverage ${key} entry exceeds ${maxChunkBytes} byte bound`);
    const wanted = bucket === undefined ? maxChunkBytes : Math.min(maxChunkBytes, BUCKET_CHUNK_BYTES);
    if (open.has(bucket) && open.get(bucket).size + bytes + 1 > wanted) flush(bucket);
    let chunk = open.get(bucket);
    if (!chunk) { chunk = { pending: [], places: [], size: empty - 1 }; open.set(bucket, chunk); }
    chunk.size += bytes + 1;
    chunk.pending.push(source);
    if (place !== undefined) chunk.places.push(place);
  } };
}

export function writeCompactCoverageDirectories(directories, outputDirectory, { maxChunkBytes = CHUNK_BYTES } = {}) {
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1024 || maxChunkBytes > CHUNK_BYTES) throw new Error('invalid coverage chunk byte bound');
  mkdirSync(outputDirectory, { recursive: true });
  const lock = join(outputDirectory, CORPUS_LOCK);
  const fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    if (readdirSync(outputDirectory).some(name => name !== CORPUS_LOCK)) throw new Error(`${outputDirectory} already contains compact coverage files`);
    const stem = `${process.pid}-${Date.now()}`;
    const writer = (kind, key) => chunkWriter(outputDirectory, stem, CORPUS_FORMAT, kind, key, maxChunkBytes);
    const maps = writer('maps', 'sourceMaps'), reports = writer('reports', 'reports');
    const counts = collectCompactReports(directories, source => maps.add(source), report => reports.add(JSON.stringify(report)));
    maps.flush(); reports.flush();
    const manifest = { format: CORPUS_FORMAT, maxChunkBytes, ...counts, mapChunks: maps.chunks, reportChunks: reports.chunks };
    const source = JSON.stringify(manifest);
    if (Buffer.byteLength(source) > maxChunkBytes) throw new Error('coverage manifest exceeds its byte bound');
    const output = join(outputDirectory, `coverage-corpus-${stem}.json`);
    atomicCoverageFile(output, source);
    const compactBytes = Buffer.byteLength(source) + [...maps.chunks, ...reports.chunks].reduce((sum, chunk) => sum + chunk.bytes, 0);
    return { ...counts, compactBytes, output };
  } finally { closeSync(fd); unlinkSync(lock); }
}

/** Write a premapped corpus's line and hit records beside its report chunks, then the manifest naming them all. */
function finishPremappedCorpus(outputDirectory, stem, maxChunkBytes, counts, definePlanters, reportChunks, lineState, hitRecords) {
  const lines = chunkWriter(outputDirectory, stem, PREMAPPED_FORMAT, 'lines', 'lines', maxChunkBytes);
  const bucketOf = bucketFinder(BUCKET_COUNT);
  for (const [url, { source, written, ignored }] of lineState) lines.add(JSON.stringify({ url, source, written: [...written], ignored: [...ignored] }), bucketOf(url));
  lines.flush();
  const hits = chunkWriter(outputDirectory, stem, PREMAPPED_FORMAT, 'hits', 'hits', maxChunkBytes);
  for (const record of hitRecords) hits.add(JSON.stringify(record), bucketOf(record.url));
  hits.flush();
  const manifest = {
    format: PREMAPPED_FORMAT, maxChunkBytes, bucketCount: BUCKET_COUNT, ...counts, definePlanters: [...definePlanters].sort((a, b) => String(a).localeCompare(String(b))),
    lineFileCount: lineState.size, hitFileCount: hitRecords.length, lineChunks: lines.chunks, reportChunks, hitChunks: hits.chunks,
  };
  const source = JSON.stringify(manifest);
  if (Buffer.byteLength(source) > maxChunkBytes) throw new Error('coverage manifest exceeds its byte bound');
  const output = join(outputDirectory, `coverage-premapped-${stem}.json`);
  atomicCoverageFile(output, source);
  const premappedBytes = Buffer.byteLength(source) + [...lines.chunks, ...reportChunks, ...hits.chunks].reduce((sum, chunk) => sum + chunk.bytes, 0);
  return { ...counts, lineFileCount: lineState.size, hitFileCount: hitRecords.length, premappedBytes, output };
}

/**
 * W1-T5923 — PRE-REDUCE A SHARD WITHOUT CHANGING THE MERGE IT FEEDS. Translating each process
 * report through its source maps (`mapCoverageWithSourceMap`) was ~70% of the aggregator's serial
 * merge, and it depends only on the report and the source maps, so each shard runs it in parallel.
 * Translation has exactly two effects beyond its return value, and both are recorded so the
 * aggregator reproduces them in shard order: it populates Node's per-file line cache (the FIRST
 * content seen for a URL wins), and it assigns `count` on cached lines (the LAST assignment wins).
 * Node 24 also sets `ignore` on TypeScript type-only lines, so that write is recorded too.
 * The range merge (`mergeCoverage`) is NOT pre-applied: it is order-sensitive and not associative,
 * so folding a shard locally could reorder or drop ranges. The aggregator merges the translated
 * reports in exactly the order it would have produced them itself. That order counts per file only, so each report is
 * split by the file its scripts belong to, and {@link mergeCoverageInWorkers} merges the buckets side by side.
 */
export function writePremappedCoverageDirectories(directories, outputDirectory, { maxChunkBytes = CHUNK_BYTES, chosen, firstReport = 0, firstTexts } = {}) {
  if (directories.length === 0) throw new Error('at least one raw coverage directory is required');
  assertPinnedNodeVersion();
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1024 || maxChunkBytes > CHUNK_BYTES) throw new Error('invalid coverage chunk byte bound');
  mkdirSync(outputDirectory, { recursive: true });
  const lock = join(outputDirectory, CORPUS_LOCK);
  const fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    if (readdirSync(outputDirectory).some(name => name !== CORPUS_LOCK)) throw new Error(`${outputDirectory} already contains premapped coverage files`);
    const stem = `${process.pid}-${Date.now()}`;
    const newCoverage = () => newTestCoverage(loadTestCoverage(), { cwd: process.cwd(), excludeGlobs: ['test/**'], includeGlobs: undefined, sourceMaps: true });
    const mapper = newCoverage();
    const { lineState, ownTexts, mapReport } = recordLineState(mapper, firstTexts);
    // A native script's lines come from disk at the merge, so a separate reader keeps them out of the line records.
    const reader = newCoverage();
    const processHits = processLineHitCollector((url) => lineState.get(url)?.lines ?? reader.getLines(url), (url) => mapper.shouldSkipFileCoverage(url));
    const mapped = chunkWriter(outputDirectory, stem, PREMAPPED_FORMAT, 'mapped', 'reports', maxChunkBytes);
    const bytes = { rawFileCount: 0, inputBytes: 0, droppedRepeatInstances: 0 };
    let reportCount = 0;
    let scriptCount = 0;
    const bucketOf = bucketFinder(BUCKET_COUNT);
    const definePlanters = new Set();
    for (const report of coverageReports(directories, bytes, notingDefinePlanters(definePlanters), chosen)) {
      processHits.addShapes(report.result ?? []);
      const { result: translated, writes } = mapReport(report);
      // A script the merge would skip (node:, test/**, node_modules) can never reach a summary, so
      // it is dropped here rather than shipped; translation itself never touches such a script.
      const result = translated.filter((script) => !mapper.shouldSkipFileCoverage(script.url));
      if (result.length === 0) continue;
      const split = new Map();
      for (const [at, script] of result.entries()) {
        const bucket = bucketOf(script.url);
        if (!split.has(bucket)) split.set(bucket, { place: [firstReport + bytes.rawFileCount - 1], scripts: [] });
        split.get(bucket).place.push(at);
        split.get(bucket).scripts.push(script);
      }
      for (const [bucket, { place, scripts }] of split) mapped.add(JSON.stringify(scripts), bucket, JSON.stringify(place));
      scriptCount += result.length;
      processHits.addReport(result, writes);
      reportCount++;
    }
    // One part of a shard may hold only reports the merge skips; the fold refuses a shard where every part does.
    if (reportCount === 0 && !chosen) throw new Error('raw coverage premapping produced no source records');
    mapped.flush();
    const counts = { rawFileCount: bytes.rawFileCount, reportCount, scriptCount, droppedRepeatInstances: bytes.droppedRepeatInstances, ...(chosen ? { ownTexts } : {}) };
    return finishPremappedCorpus(outputDirectory, stem, maxChunkBytes, counts, definePlanters, mapped.chunks, lineState, processHits.records());
  } finally { closeSync(fd); unlinkSync(lock); }
}

/** The raw files of `directories` in report order, or undefined when one holds a bundle or corpus, which is not split. */
function rawReportFiles(directories) {
  const files = directories.flatMap((directory) => coverageFilesUnder(directory, true));
  return files.every((file) => RAW_COVERAGE_FILE.test(basename(file))) ? files : undefined;
}

/** How many parts translate at once: one per core, and only as many as the free memory holds. */
export function premapPartCount(cores = availableParallelism(), freeBytes = freemem()) {
  return Math.max(1, Math.min(cores, Math.floor(freeBytes / PART_PEAK_BYTES)));
}

/** Cut `files` into at most `parts` runs, in order, of about equal bytes; no run is empty. */
function contiguousRuns(files, parts) {
  const sizes = files.map(fileBytes);
  const share = sizes.reduce((sum, size) => sum + size, 0) / parts;
  const runs = [];
  let start = 0, passed = 0;
  for (const [index, size] of sizes.entries()) {
    passed += size;
    if (index + 1 < files.length && passed < share * (runs.length + 1)) continue;
    runs.push([start, index + 1]); start = index + 1;
  }
  return runs;
}

/** The files one part translates, and the number of the first. The parent's listing must still be the directory's, or the parts would not add up. */
function chosenRun(directories, spec) {
  const [start, end, total] = spec.split(':').map(Number);
  const files = rawReportFiles(directories);
  if (files?.length !== total) throw new Error(`the raw coverage listing changed: ${total} file(s) expected, ${files?.length ?? 'a bundle'} found`);
  return { chosen: new Set(files.slice(start, end)), firstReport: start };
}

/**
 * The text the single pass would read first for each `<define:...>` source. Two modules of one directory compiled as
 * CommonJS plant one such URL with a text each, and Node places every later count on the first text it saw, so each
 * part is told that text. {@link foldPremappedParts} checks it against what the earliest part really read.
 */
function firstDefineTexts(files) {
  const texts = new Map();
  const coverage = newTestCoverage(loadTestCoverage(), { cwd: process.cwd(), excludeGlobs: ['test/**'], includeGlobs: undefined, sourceMaps: true });
  for (const file of files) {
    // W1-T17938: searched as bytes. Few reports hold such a source, and decoding each one costs several times the read.
    const bytes = readCoverageBytes(file);
    if (!bytes.includes('%3Cdefine:') && !bytes.includes('<define:')) continue;
    const report = JSON.parse(bytes.toString('utf8'));
    for (const { url } of retainDescribedScripts(report.result ?? [], report['source-map-cache'], { droppedRepeatInstances: 0 })) {
      const { sources = [], sourcesContent = [] } = report['source-map-cache']?.[url]?.data ?? {};
      if (coverage.shouldSkipFileCoverage(url)) continue;
      for (const [index, name] of sources.entries()) {
        if (CACHED_DEFINE_SOURCE.test(name) && sourcesContent[index] != null && !texts.has(name)) texts.set(name, sourcesContent[index]);
      }
    }
  }
  return texts;
}

/**
 * Fold parts of one shard, in report order, into the line state and hit records the single pass keeps: the first text
 * seen for a file, the last count written to a line, and the most hits one process gave a line that is not ignored.
 * Counts and offsets mean one text only, so parts that read different text for a file throw. Pinned Node marks a
 * file's ignored lines once, from its first text, so parts that agree on the text agree on those too.
 */
function foldPremappedParts(parts, firstTexts) {
  const lineState = new Map();
  for (const { lines, manifest } of parts) for (const { url, source, written, ignored } of lines) {
    const kept = lineState.get(url);
    if (!kept && firstTexts.has(url) && manifest.ownTexts[url] !== source) throw new Error(`the parts were given the wrong first text for ${url}`);
    if (!kept) { lineState.set(url, { source, written: new Map(written), ignored: new Set(ignored) }); continue; }
    if (kept.source !== source) throw new Error(`two parts read different text for ${url}`);
    for (const [index, count] of written) kept.written.set(index, count);
  }
  const records = new Map();
  for (const { lines, hits } of parts) {
    const mapped = new Set(lines.map(({ url }) => url));
    for (const { url, hits: lineHits, extents } of hits) {
      const state = lineState.get(url);
      // No source map supplied this part's text, so it read the file itself.
      if (state && !mapped.has(url) && readFileSync(fileURLToPath(url), 'utf8') !== state.source) throw new Error(`two parts read different text for ${url}`);
      let record = records.get(url);
      if (!record) { record = { best: new Map(), extents: new Set() }; records.set(url, record); }
      for (const [line, count] of lineHits) if (!state?.ignored.has(line - 1) && count > (record.best.get(line) ?? 0)) record.best.set(line, count);
      for (const extent of extents) record.extents.add(extent);
    }
  }
  const ascending = (a, b) => a - b;
  return { lineState, hitRecords: [...records].map(([url, { best, extents }]) =>
    ({ url, hits: [...best].sort((a, b) => a[0] - b[0]), extents: [...extents].sort(ascending) })) };
}

/** One finished part: its manifest, and its verified line and hit records. */
function readPremappedPart(directory) {
  const file = premappedManifestIn(directory);
  if (!file) throw new Error(`${directory} holds no premapped part`);
  const manifest = JSON.parse(readCoverageSource(file, CHUNK_BYTES));
  const readChunk = verifiedChunkReader(file, manifest, PREMAPPED_FORMAT, PREMAPPED_PIECE, PREMAPPED_FILE.exec(basename(file)),
    [['lines', manifest.lineChunks], ['mapped', manifest.reportChunks], ['hits', manifest.hitChunks]], { inputBytes: 0 });
  return { directory, manifest, lines: manifest.lineChunks.flatMap((chunk) => readChunk(chunk, 'lines')),
    hits: manifest.hitChunks.flatMap((chunk) => readChunk(chunk, 'hits')) };
}

/**
 * W1-T17138 — THE SAME CORPUS, TRANSLATED ON EVERY CORE. Translation is per report and took 4 to 8 minutes a shard in
 * one process (2026-12-16), so each part translates one run of the reports in its own process and the parts are folded.
 * INVARIANT: one corpus leaves here, as {@link writePremappedCoverageDirectories} writes it. Parts that fail or cannot
 * be folded are discarded, and the single pass answers, or refuses, with `singlePassReason` saying why.
 */
export async function writePremappedCoverageInParts(directories, outputDirectory, { maxChunkBytes = CHUNK_BYTES, parts = premapPartCount() } = {}) {
  const singlePass = (reason) => ({ ...writePremappedCoverageDirectories(directories, outputDirectory, { maxChunkBytes }), parts: 1, ...(reason ? { singlePassReason: reason } : {}) });
  if (directories.length === 0) return singlePass();
  const files = rawReportFiles(directories);
  const runs = files && files.length > 0 ? contiguousRuns(files, Math.min(parts, files.length)) : [];
  if (runs.length < 2) return singlePass();
  mkdirSync(dirname(resolve(outputDirectory)), { recursive: true });
  const work = mkdtempSync(`${resolve(outputDirectory)}-parts-`);
  let reason;
  try {
    const partDirectories = runs.map((_, index) => join(work, String(index)));
    const firstTexts = firstDefineTexts(files), textsFile = join(work, 'first-texts.json');
    writeFileSync(textsFile, JSON.stringify([...firstTexts]));
    const settled = await Promise.allSettled(runs.map(([start, end], index) => promisify(execFile)(process.execPath, [
      ...process.execArgv, fileURLToPath(import.meta.url), '--premap-output', partDirectories[index], '--premap-run', `${start}:${end}:${files.length}`, '--premap-texts', textsFile, ...directories,
    ])));
    const failed = settled.find(({ status }) => status === 'rejected');
    if (failed) throw new Error(`a part failed: ${String(failed.reason.stderr || failed.reason.message).trim().split('\n').at(-1)}`);
    const read = partDirectories.map(readPremappedPart);
    const { lineState, hitRecords } = foldPremappedParts(read, firstTexts);
    const sum = (key) => read.reduce((total, { manifest }) => total + manifest[key], 0);
    const counts = { rawFileCount: sum('rawFileCount'), reportCount: sum('reportCount'), scriptCount: sum('scriptCount'), droppedRepeatInstances: sum('droppedRepeatInstances') };
    if (counts.reportCount === 0) throw new Error('no part kept a report');
    mkdirSync(outputDirectory, { recursive: true });
    if (readdirSync(outputDirectory).length > 0) throw new Error(`${outputDirectory} is not empty`);
    const stem = `${process.pid}-${Date.now()}`;
    const reportChunks = [];
    const made = read.flatMap(({ directory, manifest }) => manifest.reportChunks.map((chunk) => ({ directory, chunk })));
    for (const { directory, chunk } of made.sort((a, b) => a.chunk.bucket - b.chunk.bucket)) {
      const file = `coverage-mapped-${stem}-${String(reportChunks.length).padStart(8, '0')}.json`;
      renameSync(join(directory, chunk.file), join(outputDirectory, file));
      reportChunks.push({ ...chunk, file });
    }
    const planters = new Set(read.flatMap(({ manifest }) => manifest.definePlanters));
    return { ...finishPremappedCorpus(outputDirectory, stem, maxChunkBytes, counts, planters, reportChunks, lineState, hitRecords), parts: runs.length };
  } catch (error) {
    reason = error.message;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return singlePass(reason);
}

/** The one premapped manifest in `directory`, or undefined when the directory holds none of its
 *  pieces. A directory with premapped pieces must hold exactly that corpus and nothing else. */
function premappedManifestIn(directory) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    throw new Error(`cannot read raw coverage directory ${directory}: ${error.message}`);
  }
  if (!entries.some(entry => PREMAPPED_PIECE.test(entry.name))) return undefined;
  const manifests = entries.filter(entry => entry.isFile() && PREMAPPED_FILE.test(entry.name));
  if (manifests.length !== 1 || entries.some(entry => !PREMAPPED_PIECE.test(entry.name))) {
    throw new Error(`${directory} contains incomplete or mixed premapped coverage`);
  }
  return join(directory, manifests[0].name);
}

/** A premapped shard's validated manifest and the bytes it holds. */
function premappedManifest(file) {
  const source = readCoverageSource(file, CHUNK_BYTES);
  const manifest = JSON.parse(source);
  if (manifest?.format !== PREMAPPED_FORMAT || !Number.isSafeInteger(manifest.maxChunkBytes) ||
      manifest.maxChunkBytes < 1024 || manifest.maxChunkBytes > CHUNK_BYTES ||
      !Number.isSafeInteger(manifest.reportCount) || manifest.reportCount < 1 ||
      !Number.isSafeInteger(manifest.rawFileCount) || manifest.rawFileCount < manifest.reportCount ||
      !Number.isSafeInteger(manifest.lineFileCount) || manifest.lineFileCount < 0 ||
      !Number.isSafeInteger(manifest.hitFileCount) || manifest.hitFileCount < 0 ||
      (manifest.bucketCount !== undefined && (!Number.isSafeInteger(manifest.bucketCount) || manifest.bucketCount < 1 ||
        !Number.isSafeInteger(manifest.scriptCount) || manifest.scriptCount < manifest.reportCount)) ||
      !Array.isArray(manifest.lineChunks) || !Array.isArray(manifest.reportChunks) || !Array.isArray(manifest.hitChunks)) {
    throw new Error(`${file} has an invalid premapped coverage manifest`);
  }
  if (manifest.definePlanters !== undefined &&
      (!Array.isArray(manifest.definePlanters) || manifest.definePlanters.some((suite) => suite !== null && typeof suite !== 'string'))) {
    throw new Error(`${file} has an invalid definePlanters list`);
  }
  return { manifest, bytes: Buffer.byteLength(source) };
}

/** Refuse a shard whose buckets, read together, do not hold every record its manifest counts. */
function assertWholeShard(file, manifest, read) {
  if (read.hits !== manifest.hitFileCount) throw new Error(`${file} has a process line-hit record count mismatch`);
  if (read.lines !== manifest.lineFileCount) throw new Error(`${file} has a premapped line-record count mismatch`);
  if (read.reports !== manifest.reportCount) throw new Error(`${file} has a process-report count mismatch`);
  if (manifest.bucketCount !== undefined && read.scripts !== manifest.scriptCount) throw new Error(`${file} has a process-script count mismatch`);
}

/** Whether `place` puts `scripts` in one report of the shard, after the bucket's `last` one. */
function validPlace(place, scripts, last, rawFileCount) {
  return Array.isArray(place) && place.length === scripts.length + 1 && place.length > 1 && place.every((n) => Number.isSafeInteger(n) && n >= 0) &&
    place[0] > last && place[0] < rawFileCount && place.every((n, index) => index < 2 || n > place[index - 1]);
}

/** Replay one shard's recorded translation effects onto `collector`, then yield its translated reports for the caller to
 *  range-merge: a bucket's reports in their recorded order. `buckets` limits the read to those, and `read` counts it. */
function* premappedReports(file, manifest, collector, bytes, onHitRecord, read, buckets) {
  const readChunk = verifiedChunkReader(file, manifest, PREMAPPED_FORMAT, PREMAPPED_PIECE, PREMAPPED_FILE.exec(basename(file)),
    [['lines', manifest.lineChunks], ['mapped', manifest.reportChunks], ['hits', manifest.hitChunks]], bytes);
  const bucketOf = bucketFinder(manifest.bucketCount);
  const wanted = (chunks) => chunks.filter(({ bucket }) => !buckets || buckets.has(bucket));
  const checkBucket = ({ bucket }, url) => {
    if (bucket !== undefined && bucketOf(url) !== bucket) throw new Error(`${file} holds a record of ${url} in the wrong bucket`);
  };
  for (const chunk of wanted(manifest.hitChunks)) for (const record of readChunk(chunk, 'hits')) {
    onHitRecord(record, file);
    checkBucket(chunk, record.url);
    read.hits++;
  }
  for (const chunk of wanted(manifest.lineChunks)) for (const entry of readChunk(chunk, 'lines')) {
    if (typeof entry?.url !== 'string' || typeof entry.source !== 'string' || !Array.isArray(entry.written) || !Array.isArray(entry.ignored)) {
      throw new Error(`${file} contains an invalid premapped line record`);
    }
    checkBucket(chunk, entry.url);
    const lines = collector.getLines(entry.url, entry.source);
    for (const index of entry.ignored) {
      if (!Number.isSafeInteger(index) || !lines?.[index]) throw new Error(`${file} ignores a line outside ${entry.url}`);
      lines[index].ignore = true;
    }
    for (const write of entry.written) {
      if (!Array.isArray(write) || !Number.isSafeInteger(write[0]) || !lines?.[write[0]] || !Number.isFinite(write[1])) {
        throw new Error(`${file} writes a line outside ${entry.url}`);
      }
      lines[write[0]].count = write[1];
    }
    read.lines++;
  }
  const last = new Map();
  for (const chunk of wanted(manifest.reportChunks)) for (const entry of readChunk(chunk, 'reports')) {
    const { scripts, place } = chunk.bucket === undefined ? { scripts: entry } : entry;
    if (!Array.isArray(scripts) || (chunk.bucket !== undefined && !validPlace(place, scripts, last.get(chunk.bucket) ?? -1, manifest.rawFileCount))) {
      throw new Error(`${file} contains an invalid premapped process report`);
    }
    for (const { url } of scripts) checkBucket(chunk, url);
    // Every report has a first script, so counting those counts the reports, whichever buckets they fall in.
    if (!place || place[1] === 0) read.reports++;
    read.scripts += scripts.length;
    if (place) last.set(chunk.bucket, place[0]);
    yield { result: scripts, place };
  }
}

/**
 * Branch IDs vary across shards: feed retained reports, in order, to pinned Node's source mapper
 * and range merger before it assigns LCOV indexes. Only its directory reader changes, so repeated
 * source maps need no disk expansion; Node still owns mapping and summary algorithms. `buckets` limits the merge to
 * those of premapped shards, and `read` then says what each shard held of them.
 */
export function mergeRawCoverageDirectories(directories, { processLines = false, buckets } = {}) {
  if (directories.length === 0) throw new Error('at least one raw coverage directory is required');
  assertPinnedNodeVersion();
  const TestCoverage = loadTestCoverage();
  const newCoverage = () => newTestCoverage(TestCoverage, { cwd: process.cwd(), excludeGlobs: ['test/**'], includeGlobs: undefined, sourceMaps: true });
  const collector = newCoverage();
  const bytes = { rawFileCount: 0, inputBytes: 0, droppedRepeatInstances: 0 };
  // W1-T9481: a premapped shard ships its per-process line hits; a raw directory's are read here, the same way.
  const processHits = new Map();
  const shapes = new Map();
  /** W1-T16378: per shard directory, the suites (null: none named) whose reports planted a `<define:...>` source. */
  const definePlanters = directories.map(() => new Set());
  const read = directories.map(() => ({ hits: 0, lines: 0, reports: 0, scripts: 0 }));
  /** Where each merged URL was first seen: directory, report, script. One process keeps its files in this order. */
  const firstSeen = new Map();
  let filePlaces;
  const onHitRecord = (record, file) => foldProcessLineHits(record, processHits, shapes, file);
  collector.getCoverageFromDirectory = () => {
    const premappedManifests = directories.map(premappedManifestIn);
    // Only a raw directory is translated here, so an all-premapped merge leaves pinned Node's lines unwrapped.
    const { lineState, mapReport } = premappedManifests.every(Boolean) ? {} : recordLineState(collector);
    const reader = newCoverage();
    const merged = new Map();
    for (const [index, directory] of directories.entries()) {
      let count = 0;
      const merge = (result, [report, ...at] = [count++]) => {
        for (const [script, { url }] of result.entries()) if (!firstSeen.has(url)) firstSeen.set(url, [index, report, at[script] ?? script]);
        collector.mergeCoverage(merged, result);
      };
      const premapped = premappedManifests[index];
      if (premapped) {
        const { manifest, bytes: manifestBytes } = premappedManifest(premapped);
        for (const suite of manifest.definePlanters ?? []) definePlanters[index].add(suite);
        addRecordedDrops(manifest, bytes, premapped);
        for (const { result, place } of premappedReports(premapped, manifest, collector, bytes, onHitRecord, read[index], buckets)) merge(result, place);
        if (!buckets) {
          assertWholeShard(premapped, manifest, read[index]);
          bytes.inputBytes += manifestBytes;
        }
        bytes.rawFileCount += manifest.rawFileCount;
        continue;
      }
      const rawHits = processLineHitCollector((url) => lineState.get(url)?.lines ?? reader.getLines(url), (url) => collector.shouldSkipFileCoverage(url));
      for (const report of coverageReports([directory], bytes, notingDefinePlanters(definePlanters[index]))) {
        rawHits.addShapes(report.result ?? []);
        const { result, writes } = mapReport(report);
        rawHits.addReport(result, writes);
        merge(result);
      }
      for (const record of rawHits.records()) onHitRecord(record, directory);
    }
    const scripts = [...merged.values()].sort((a, b) => comparePlaces(firstSeen.get(a.url), firstSeen.get(b.url)));
    if (buckets) filePlaces = scripts.filter(({ url }) => collector.getLines(url)).map(({ url }) => ({ path: fileURLToPath(url), place: firstSeen.get(url) }));
    return scripts;
  };
  const summary = collector.summary();
  if (summary.files.length === 0 && !buckets) throw new Error('raw coverage merge produced no source records');
  const processLineHitsRescued = raiseProcessLineHits(summary, processHits);
  if (processLines) keepProcessLines(summary, processHits);
  const mixedShapeFiles = [...shapes.values()].filter((extents) => extents.size > 1).length;
  return { ...bytes, summary, stagingBytes: 0, peakBytes: bytes.inputBytes, stagingDir: 'none', processLineHitsRescued, mixedShapeFiles, definePlanters,
    ...(buckets ? { read, places: filePlaces.sort(byPath).map(({ place }) => place) } : {}) };
}

const comparePlaces = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
/** The order of Node's own summary. The sort is stable, so files that compare equal stay as they were first seen. */
const byPath = (a, b) => a.path.localeCompare(b.path);

/** How many workers merge at once: one per core, as many as the free memory holds, and none for input too small to gain. */
export function mergeWorkerCount(inputBytes, cores = availableParallelism(), freeBytes = freemem()) {
  return Math.max(1, Math.min(cores, Math.floor(freeBytes / MERGE_PEAK_BYTES), Math.floor(inputBytes / MERGE_WORKER_INPUT_BYTES)));
}

/** The buckets of `shards` dealt to at most `workers` workers, the largest first and each to the least loaded one. */
function bucketsPerWorker(shards, workers) {
  const sizes = new Map();
  for (const { manifest } of shards) for (const { bucket, bytes } of [...manifest.lineChunks, ...manifest.reportChunks, ...manifest.hitChunks]) {
    sizes.set(bucket, (sizes.get(bucket) ?? 0) + bytes);
  }
  const count = workers ?? mergeWorkerCount([...sizes.values()].reduce((sum, size) => sum + size, 0));
  const loads = Array.from({ length: Math.min(count, sizes.size) }, () => ({ size: 0, buckets: [] }));
  for (const [bucket, size] of [...sizes].sort((a, b) => b[1] - a[1])) {
    const load = loads.reduce((least, next) => next.size < least.size ? next : least);
    load.size += size;
    load.buckets.push(bucket);
  }
  return loads.map(({ buckets }) => buckets);
}

/**
 * THE SAME MERGE, ON EVERY CORE. Pinned Node keeps merged scripts by URL and its line state by URL, and its summary reads
 * one script at a time, so no file's figures depend on another file. Each worker merges some buckets of every shard, in
 * shard and report order, and the files are put back in the order of the single pass.
 * INVARIANT: every record a manifest counts is merged once, or nothing is. When a worker fails, or the shards are not all
 * split into the same buckets, {@link mergeRawCoverageDirectories} answers, or refuses, in one pass.
 */
export async function mergeCoverageInWorkers(directories, { processLines = false, workers } = {}) {
  let reason;
  try {
    const { shards, dealt } = splitMerge(directories, workers);
    if (dealt.length > 1) {
      const settled = await Promise.allSettled(dealt.map((buckets) => promisify(execFile)(process.execPath, [
        ...process.execArgv, fileURLToPath(import.meta.url), '--merge-buckets', buckets.join(), ...(processLines ? ['--process-lines'] : []), ...directories,
      ], { maxBuffer: Infinity })));
      const failed = settled.find(({ status }) => status === 'rejected');
      if (failed) throw new Error(`a merge worker failed: ${String(failed.reason.stderr || failed.reason.message).trim().split('\n').at(-1)}`);
      return { ...joinMergedBuckets(shards, settled.map(({ value }) => JSON.parse(value.stdout))), workers: dealt.length };
    }
  } catch (error) {
    reason = error.message;
  }
  return { ...mergeRawCoverageDirectories(directories, { processLines }), workers: 1, ...(reason ? { singlePassReason: reason } : {}) };
}

/** The premapped shards and each worker's buckets: no worker when a directory holds something else, or other buckets. */
function splitMerge(directories, workers) {
  const files = directories.map(premappedManifestIn);
  const shards = files.every(Boolean) ? files.map((file) => ({ file, ...premappedManifest(file) })) : [];
  const counts = new Set(shards.map(({ manifest }) => manifest.bucketCount));
  return { shards, dealt: counts.size === 1 && !counts.has(undefined) ? bucketsPerWorker(shards, workers) : [] };
}

/** One result, as the single pass returns it, from what each worker made of its buckets. */
function joinMergedBuckets(shards, merged) {
  for (const [index, { file, manifest }] of shards.entries()) {
    const sum = (key) => merged.reduce((total, { read }) => total + read[index][key], 0);
    assertWholeShard(file, manifest, { hits: sum('hits'), lines: sum('lines'), reports: sum('reports'), scripts: sum('scripts') });
  }
  const empty = newTestCoverage(loadTestCoverage(), { cwd: process.cwd(), excludeGlobs: [], includeGlobs: undefined, sourceMaps: false });
  empty.getCoverageFromDirectory = () => [];
  const summary = empty.summary();
  summary.files = merged.flatMap(({ summary: { files }, places }) => files.map((file, index) => ({ file, place: places[index] })))
    .sort((a, b) => comparePlaces(a.place, b.place)).map(({ file }) => file).sort(byPath);
  const { totals } = summary;
  for (const kind of ['Line', 'Branch', 'Function']) {
    const [total, covered] = [`total${kind}Count`, `covered${kind}Count`];
    for (const file of summary.files) { totals[total] += file[total]; totals[covered] += file[covered]; }
    totals[`covered${kind}Percent`] = totals[total] === 0 ? 100 : (totals[covered] / totals[total]) * 100;
  }
  const add = (read) => merged.reduce((total, one) => total + read(one), 0);
  const inputBytes = add((one) => one.inputBytes) + shards.reduce((total, { bytes }) => total + bytes, 0);
  return {
    rawFileCount: shards.reduce((total, { manifest }) => total + manifest.rawFileCount, 0), inputBytes,
    droppedRepeatInstances: merged[0].droppedRepeatInstances, summary, stagingBytes: 0, peakBytes: inputBytes, stagingDir: 'none',
    processLineHitsRescued: { lines: add((one) => one.processLineHitsRescued.lines), files: add((one) => one.processLineHitsRescued.files) },
    mixedShapeFiles: add((one) => one.mixedShapeFiles), definePlanters: shards.map(({ manifest }) => new Set(manifest.definePlanters)),
  };
}

// W1-T4436: refuse a merge whose shard-directory count differs from ci.yml's `--shard-count`.
export function assertExpectedShardCount(directories, expectedShardCount) {
  if (expectedShardCount === undefined) return;
  const expected = Number(expectedShardCount);
  if (!Number.isInteger(expected) || expected < 1) {
    throw new Error(`--shard-count must be a positive integer, got ${expectedShardCount}`);
  }
  if (directories.length !== expected) {
    throw new Error(
      `expected exactly ${expected} shard director(y/ies), got ${directories.length}: ` +
        `${JSON.stringify(directories)}`,
    );
  }
}

/**
 * W1-T6083: the per-suite impact map of raw, compact or chunked coverage directories, written to
 * `output` (run with `--import tsx`: the builder is TypeScript). `sourceRoot` supplies an unmapped
 * script's text at the same sha, so its functions can be placed.
 */
export async function writeImpactMap(directories, output, { sha, sourceRoot } = {}) {
  if (directories.length === 0) throw new Error('at least one coverage directory is required');
  if (!sha) throw new Error('--impact-map requires --sha <the main sha the coverage ran on>');
  const { buildImpactMap } = await import('../src/lib/test-impact-map.ts');
  const bytes = { rawFileCount: 0, inputBytes: 0, droppedRepeatInstances: 0 };
  const readSource = sourceRoot === undefined ? undefined : (path) => {
    try {
      return readFileSync(join(sourceRoot, path), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const counts = { placed: 0, maps: 0 };
  const map = buildImpactMap(coverageReports(directories, bytes), { sha, root: pathToFileURL(process.cwd() + sep).href, readSource, counts });
  writeFileSync(output, JSON.stringify(map));
  return { ...bytes, ...counts, suites: map.suites.length, files: Object.keys(map.files).length, orphanReports: map.orphanReports, spawnCredited: map.spawnCredited.length };
}

export async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      'compact-output': { type: 'string' },
      'premap-output': { type: 'string' },
      'premap-parts': { type: 'string' },
      'premap-run': { type: 'string' },
      'premap-texts': { type: 'string' },
      'merge-workers': { type: 'string' },
      'merge-buckets': { type: 'string' },
      'impact-map': { type: 'string' },
      sha: { type: 'string' },
      'source-root': { type: 'string' },
      'shard-count': { type: 'string' },
      'line-lcov': { type: 'string', multiple: true },
      'process-lines': { type: 'boolean' },
    },
  });
  const lineLcovFiles = values['line-lcov'] === undefined ? [] :
    Array.isArray(values['line-lcov']) ? values['line-lcov'] : [values['line-lcov']];
  if ([values.output, values['compact-output'], values['premap-output'], values['impact-map'], values['merge-buckets']].filter(Boolean).length !== 1) {
    throw new Error('exactly one of --output, --compact-output or --premap-output is required, or --impact-map alone');
  }
  if (lineLcovFiles.length > 0 && (!values.output || lineLcovFiles.length !== positionals.length)) {
    throw new Error('--line-lcov requires --output and exactly one shard lcov per raw shard');
  }
  if (!values['impact-map']) assertPinnedNodeVersion();
  assertExpectedShardCount(positionals, values['shard-count']);
  if (values['impact-map']) {
    const r = await writeImpactMap(positionals, values['impact-map'], { sha: values.sha, sourceRoot: values['source-root'] });
    console.log(
      `coverage-merge-ratchet: impact map of ${r.rawFileCount} process report(s): ${r.suites} suite(s), ${r.files} source file(s), ` +
        `${r.orphanReports} orphan report(s) -> ${values['impact-map']} (${r.spawnCredited} suite(s) credited with a child's report; ` +
        `${r.placed} function span(s) placed on ${r.maps} source map(s))`,
    );
  } else if (values['merge-buckets']) {
    const buckets = new Set(values['merge-buckets'].split(',').map(Number));
    process.stdout.write(JSON.stringify(mergeRawCoverageDirectories(positionals, { processLines: values['process-lines'], buckets })));
  } else if (values['premap-output']) {
    const run = values['premap-run'];
    const { rawFileCount, reportCount, lineFileCount, hitFileCount, output, premappedBytes, droppedRepeatInstances, parts = 1, singlePassReason } =
      run === undefined
        ? await writePremappedCoverageInParts(positionals, values['premap-output'], values['premap-parts'] === undefined ? {} : { parts: Number(values['premap-parts']) })
        : writePremappedCoverageDirectories(positionals, values['premap-output'], {
            ...chosenRun(positionals, run), firstTexts: new Map(JSON.parse(readFileSync(values['premap-texts'], 'utf8'))),
          });
    if (singlePassReason) console.error(`coverage-merge-ratchet: premapped in one pass: ${singlePassReason}`);
    console.log(
      `coverage-merge-ratchet: premapped ${positionals.length} raw shard(s), ${rawFileCount} V8 file(s), ` +
        `${reportCount} retained process report(s), ` +
        `${lineFileCount} source file line record(s), ${hitFileCount} process line-hit record(s), ` +
        `premappedBytes=${premappedBytes} droppedRepeatInstances=${droppedRepeatInstances} parts=${parts} -> ${output}`,
    );
  } else if (values['compact-output']) {
    const outputDirectory = values['compact-output'];
    const rawBytes = positionals.flatMap((directory) => coverageFilesUnder(directory)).reduce((sum, file) => sum + fileBytes(file), 0);
    const { rawFileCount, reportCount, sourceMapCount, output, compactBytes, droppedRepeatInstances } = writeCompactCoverageDirectories(positionals, outputDirectory);
    console.log(
      `coverage-merge-ratchet: bundled ${positionals.length} raw shard(s), ${rawFileCount} V8 file(s), ` +
        `${reportCount} retained process report(s), ${sourceMapCount} unique source map(s), ` +
        `rawBytes=${rawBytes} compactBytes=${compactBytes} peakBytes=${rawBytes + compactBytes} droppedRepeatInstances=${droppedRepeatInstances} -> ${output}`,
    );
  } else {
    // The workers start first and leave this process idle, so it reads the shards' own LCOV meanwhile.
    const [merged, shardLines] = await Promise.allSettled([
      mergeCoverageInWorkers(positionals, {
        processLines: values['process-lines'], ...(values['merge-workers'] === undefined ? {} : { workers: Number(values['merge-workers']) }),
      }),
      (async () => lineLcovFiles.length === 0 ? undefined : readShardLineHits(lineLcovFiles.map((file) => readFileSync(file, 'utf8'))))(),
    ]);
    for (const { status, reason } of [merged, shardLines]) if (status === 'rejected') throw reason;
    const { rawFileCount, summary, inputBytes, stagingBytes, peakBytes, stagingDir, droppedRepeatInstances, processLineHitsRescued, mixedShapeFiles, definePlanters, workers, singlePassReason } = merged.value;
    if (singlePassReason) console.error(`coverage-merge-ratchet: merged in one pass: ${singlePassReason}`);
    const lineUnion = shardLines.value && raiseShardLineHits(summary, shardLines.value, definePlanters);
    writeFileSync(values.output, renderCoverageSummary(summary));
    console.log(
      `coverage-merge-ratchet: ${positionals.length} raw shard(s), ${rawFileCount} V8 file(s), ` +
        `${summary.files.length} source record(s), inputBytes=${inputBytes} stagingBytes=${stagingBytes} ` +
        `peakBytes=${peakBytes} stagingDir=${stagingDir} droppedRepeatInstances=${droppedRepeatInstances}` +
        ` processLineHitsRescued=${processLineHitsRescued.lines}/${processLineHitsRescued.files} mixedShapeFiles=${mixedShapeFiles} workers=${workers}` +
        (lineUnion ? ` lineHitsRescued=${lineUnion.rescuedLines}/${lineUnion.rescuedHits} across ${lineUnion.shardCount} shard LCOV(s)` : '') +
        ` -> ${values.output}`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`coverage-merge-ratchet: ${error.message}`);
    process.exitCode = 1;
  });
}
