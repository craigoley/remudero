#!/usr/bin/env node
// scripts/pool-leak-search.mjs — run the leak search a PASSED ci-shard handed off (W1-T17701).
//
// A shard whose pool failed while every pooled file passes isolated has passed; naming the leaking file
// is a diagnostic of up to ~20 minutes. The shard writes the search it owes (handOffLeakSearch in
// scripts/pure-test-pool.mjs) and reports at once; .github/workflows/pool-leak-search.yml runs it here,
// under the same node arguments and the same bounds, and prints the same `POOL DEFECT` line.
//
// Exit 0 means the search ran and its finding was reported. Exit 1 means it could NOT run, so a lost
// finding is a red run and never silence.
//
//   node scripts/pool-leak-search.mjs --record <record.json> [--output <finding.json>] [--label <name>]
//
// Plain .mjs on purpose, like the pool it serves: CI runs it under plain node, with no tsx.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { jobCancelAtMs, POOL_ISOLATION_FLAG, searchLeak, spawnJudgedRun } from "./pure-test-pool.mjs";
import { DEFAULT_MANIFEST_RELATIVE_PATH, fastTierHangBoundArgs, loadManifest, NODE_EXIT_DEADLOCK_WORKAROUND_ARGS } from "./test-tier-manifest.mjs";

const TEST_FILE = /^test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts$/;

/** The record a shard wrote, or a throw naming what is wrong with it. Every file is a repository test path. */
export function parseLeakRecord(text) {
  const record = JSON.parse(text);
  if (record?.version !== 1) throw new Error(`unknown record version ${JSON.stringify(record?.version)}`);
  if (!Number.isFinite(record.poolMs) || record.poolMs <= 0) throw new Error("poolMs is not a positive number");
  if (!Array.isArray(record.pooled) || record.pooled.length === 0) throw new Error("no pooled files are named");
  const failed = record.failed ?? []; // absent from a record written before the shard named its failing files
  if (!Array.isArray(failed)) throw new Error("the failing files are not a list");
  const foreign = [...record.pooled, ...failed].find((file) => typeof file !== "string" || !TEST_FILE.test(file) || file.includes(".."));
  if (foreign !== undefined) throw new Error(`${JSON.stringify(foreign)} is not a test file path`);
  return { poolMs: record.poolMs, pooled: record.pooled, failed };
}

/** The node arguments of the shard's own pooled run, so a probe fails for the reason the pool did, with the
 *  exit-freeze flags every force-exited run should carry. */
export function poolProbeArgs(manifest) {
  const bounds = fastTierHangBoundArgs(manifest);
  return [
    ...NODE_EXIT_DEADLOCK_WORKAROUND_ARGS.filter((flag) => !bounds.includes(flag)),
    "--test", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
    "--test-reporter=tap", "--test-reporter-destination=stdout",
    POOL_ISOLATION_FLAG, ...bounds,
  ];
}

/** One sentence on what the search found, for the run's annotation and step summary. */
export function describeFinding(label, finding, failed = []) {
  if (finding.stopped) return `${label}: the search stopped early; the leak lies among ${finding.narrowed.length} file(s): ${finding.narrowed.join(" ")}`;
  if (finding.leaker === null && finding.victim !== null) {
    return `${label}: ${finding.victim} fails in the shared pool and no single file breaks it; look for a time it fixes when it loads, or for state that several files change`;
  }
  if (finding.leaker === null) {
    const seen = failed.length > 0 ? ` (failed in the shard: ${failed.join(" ")})` : "";
    return `${label}: the pool failure did not reproduce, so no leaking file is named${seen}`;
  }
  if (finding.leaker === finding.victim) return `${label}: ${finding.victim} fails without process isolation even alone`;
  return `${label}: ${finding.leaker} leaks into ${finding.victim} when they share one process`;
}

function flagValue(argv, flag) {
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
}

export function main(argv, { root = process.cwd(), env = process.env, spawn = (cmd, args, options) => spawnSync(cmd, args, options), log = (line) => console.log(line) } = {}) {
  const recordPath = flagValue(argv, "--record");
  if (!recordPath) {
    log("::error::pool-leak-search: --record <record.json> is required");
    return 1;
  }
  const label = flagValue(argv, "--label") ?? "ci-shard";
  let record;
  try {
    record = parseLeakRecord(readFileSync(resolve(root, recordPath), "utf8"));
  } catch (error) {
    log(`::error::pool-leak-search: ${label}: the handed-off search could not be read (${error.message}), so its leak is NOT located`);
    return 1;
  }
  // The search runs on main's current head, which may have deleted a file since the shard ran.
  const pooled = record.pooled.filter((file) => existsSync(join(root, file)));
  const gone = record.pooled.length - pooled.length;
  if (gone > 0) log(`pool-leak-search: ${gone} of ${record.pooled.length} pooled file(s) no longer exist on this head and are left out`);
  if (pooled.length === 0) {
    log(`::error::pool-leak-search: ${label}: none of its pooled files exist on this head, so its leak is NOT located`);
    return 1;
  }
  const args = poolProbeArgs(loadManifest(resolve(root, DEFAULT_MANIFEST_RELATIVE_PATH)));
  const run = (files, { pool, quiet, role, deadlineMs, onVerdict }) =>
    spawnJudgedRun(files, { spawn, cwd: root, args, pool, quiet, role, log, env, deadlineMs, onVerdict });
  const finding = searchLeak(pooled, { poolMs: record.poolMs, failed: record.failed, run, log, cancelAtMs: jobCancelAtMs(env) });

  const sentence = describeFinding(label, finding, record.failed);
  log(`::warning title=Test pool leak::${sentence}`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${sentence}\n`);
  const output = flagValue(argv, "--output");
  if (output) {
    const path = resolve(root, output);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ label, ...finding }, null, 2)}\n`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
