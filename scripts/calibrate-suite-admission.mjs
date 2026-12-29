#!/usr/bin/env node
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { sharedTestSlotDir } from '../src/lib/static-record-launch.ts';
import { isMainModule, parseArgv } from './lib/argv.mjs';

const SCHEMA = 'rmd-suite-admission-calibration/v1';
const UNKNOWN = 'UNKNOWN';
const TIMEOUT_CODES = ['ERR_AUTHOR_STEP_TIMEOUT', 'ETIMEDOUT'];
const count = z.number().int().nonnegative();
const reading = z.number().nonnegative();
const identity = z.object({ path: z.string().min(1), startedAt: z.iso.datetime(), headSha: z.string().regex(/^[a-f0-9]{40}$/) });
const measure = (value) => z.object({
  line: z.union([value, z.literal(UNKNOWN)]),
  counts: z.object({ green: count, timedOut: count, unusableGreen: count, unusableTimedOut: count }),
  reason: z.string().min(1).nullable(),
}).refine(({ line, counts, reason }) => line === UNKNOWN ? reason !== null :
  reason === null && counts.green > 0 && counts.timedOut > 0 && counts.unusableGreen === 0 && counts.unusableTimedOut === 0);
const calibrationSchema = z.object({
  schema: z.literal(SCHEMA),
  derivedAt: z.iso.datetime(),
  sourceReceipts: z.object({ green: z.array(identity), timedOut: z.array(identity) }),
  loadPerEffectiveCore: measure(reading),
  psiSomeAvg10: measure(reading.max(100)),
}).refine(({ sourceReceipts, loadPerEffectiveCore, psiSomeAvg10 }) =>
  [loadPerEffectiveCore, psiSomeAvg10].every(({ counts }) =>
    counts.green + counts.unusableGreen === sourceReceipts.green.length &&
    counts.timedOut + counts.unusableTimedOut === sourceReceipts.timedOut.length));

const validReading = (value) => Number.isFinite(value) && value >= 0;
const positiveCount = (value) => Number.isSafeInteger(value) && value > 0;

function deriveMeasure(samples, read) {
  const counts = { green: 0, timedOut: 0, unusableGreen: 0, unusableTimedOut: 0 };
  let highestGreen = -Infinity;
  let lowestTimeout = Infinity;
  for (const sample of samples.green) {
    const value = read(sample);
    if (!validReading(value)) counts.unusableGreen++;
    else {
      counts.green++;
      highestGreen = Math.max(highestGreen, value);
    }
  }
  for (const sample of samples.timedOut) {
    const value = read(sample);
    if (!validReading(value)) counts.unusableTimedOut++;
    else {
      counts.timedOut++;
      lowestTimeout = Math.min(lowestTimeout, value);
    }
  }
  if (counts.unusableGreen || counts.unusableTimedOut) return { line: UNKNOWN, counts, reason: 'missing or unusable readings' };
  if (!counts.green || !counts.timedOut) return { line: UNKNOWN, counts, reason: 'empty green or timeout population' };
  if (highestGreen >= lowestTimeout) return { line: UNKNOWN, counts, reason: 'green and timeout readings overlap' };
  return { line: highestGreen, counts, reason: null };
}

/** One observation per author run, even when both of its receipt files are supplied. */
export function deriveSuiteAdmissionCalibration(receipts, derivedAt) {
  const sourceReceipts = { green: [], timedOut: [] };
  const samples = { green: [], timedOut: [] };
  const seen = new Set();
  for (const { path, receipt } of receipts) {
    if (receipt?.version !== 1 || receipt.assurance !== 'author-only' || receipt.dryRun !== false ||
        !['passed', 'failed', 'over-capacity', 'refused'].includes(receipt.verdict) || !Array.isArray(receipt.steps)) continue;
    // Selected files and a launched runner alone do not show that any suite ran.
    const step = receipt.steps.find((step) => ['affected-tests', 'affected-tests-subset'].includes(step?.name) &&
      !step.reused && !step.notMeasured &&
      (positiveCount(step.judge?.reported) || positiveCount(step.testSummary?.tests) ||
        (typeof step.judge?.lastStarted === 'string' && step.judge.lastStarted.length > 0)));
    if (!step) continue;

    let cohort;
    if (step.ok === false && TIMEOUT_CODES.includes(step.error?.code)) cohort = 'timedOut';
    else if (step.ok === true && receipt.verdict === 'passed') cohort = 'green';
    else continue;

    const source = { path, startedAt: receipt.startedAt, headSha: receipt.headSha };
    if (!identity.safeParse(source).success) continue;
    const run = JSON.stringify([source.startedAt, source.headSha, step.diagnostics?.stdout]);
    if (seen.has(run)) continue;
    seen.add(run);
    sourceReceipts[cohort].push(source);
    samples[cohort].push(receipt.testSlot?.cpuObservation);
  }
  return {
    schema: SCHEMA, derivedAt, sourceReceipts,
    loadPerEffectiveCore: deriveMeasure(samples, (cpu) => Number.isFinite(cpu?.effectiveCores) && cpu.effectiveCores > 0
      ? cpu.load?.perEffectiveCore : undefined),
    psiSomeAvg10: deriveMeasure(samples, (cpu) => {
      const avg10 = cpu?.psiSome?.avg10;
      return validReading(avg10) && avg10 <= 100 ? avg10 : undefined;
    }),
  };
}

function defaultPath() {
  const slot = sharedTestSlotDir(process.env);
  return slot && join(slot.dir, 'suite-admission-calibration.json');
}

function readJson(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('expected a regular JSON file');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

function writeCalibration(path, record) {
  const stage = `${path}.calibration-${process.pid}-${randomUUID()}`;
  let fd;
  try {
    fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify(record, null, 2) + '\n');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(stage, path);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(stage); } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') error.cleanupError = cleanupError;
    }
    throw error;
  }
}

export function readSuiteAdmissionCalibration(path = defaultPath()) {
  let reason = 'shared host test-slot directory unavailable';
  if (path !== undefined) {
    try {
      const parsed = calibrationSchema.safeParse(readJson(path));
      if (parsed.success) return parsed.data;
      reason = 'wrong calibration schema';
    } catch (error) {
      reason = `unreadable calibration: ${error.code ?? error.message}`;
    }
  }
  const unknown = deriveSuiteAdmissionCalibration([], null);
  unknown.loadPerEffectiveCore.reason = reason;
  unknown.psiSomeAvg10.reason = reason;
  return unknown;
}

export function main(argv) {
  try {
    const { helpRequested, positionals } = parseArgv(argv, {}, {
      helpText: 'node --import tsx scripts/calibrate-suite-admission.mjs RECEIPT.json [...]',
    });
    if (helpRequested) return 0;
    if (!positionals.length) throw new Error('supply at least one author receipt path');
    const path = defaultPath();
    if (!path) throw new Error('shared host test-slot directory unavailable');
    const receipts = positionals.map((file) => ({ path: resolve(file), receipt: readJson(file) }));
    const record = deriveSuiteAdmissionCalibration(receipts, new Date().toISOString());
    writeCalibration(path, record);
    return 0;
  } catch (error) {
    console.error(`suite admission calibration could not be written: ${error.message}`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
