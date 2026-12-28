#!/usr/bin/env node
/**
 * Runs the tests a build is most likely to break, on a checkout of its head. src/lib/nearby-suites.ts holds the logic.
 *
 * By hand, from any checkout of this repository, on a clean checkout of the head with its dependencies installed:
 *   node --import tsx scripts/nearby-suites.mjs --repo <checkout> [--out report.json] [--no-limit]
 * `--no-limit` lets a machine slower than a hosted runner finish; `--part 1/3` runs what one hosted part runs.
 *
 * .github/workflows/preopen-gate.yml plans first (--plan-only), before any code of the head has run, and then runs the plan
 * with everything of the head started through the command after `--`, which makes it `nobody`. This process stays outside:
 * it takes each exit status itself and writes the report where the head cannot.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { listRuleSuites } from "../src/lib/ci-parity.ts";
import { COVERAGE_SOURCE_FILE } from "../src/lib/coverage-narrow.ts";
import { diffWords, emptyReport, NEARBY_TEST_FILE, planSuites, rankByWords, repeatedReds, runPlan } from "../src/lib/nearby-suites.ts";
import { gateDetailTail, gateTimeoutBin } from "../src/lib/preopen-gate.ts";
import { redactProofOutput } from "../src/lib/proofExecutor.ts";
import { discoverSourceTextReaders, readerJoins } from "../src/lib/source-text-readers.ts";
import { isMainModule, parseArgv } from "./lib/argv.mjs";
import { ruleSuiteConcurrency, runRuleSuitesConcurrently, spawnSuiteCaptured, suiteCommand } from "./list-rule-suites.mjs";
import { loadManifest } from "./test-tier-manifest.mjs";

const MANIFEST = fileURLToPath(new URL("./test-tier-manifest.json", import.meta.url));
const RECENT_REDS = new URL("./recent-red-suites.json", import.meta.url);
/** BACKSTOP: how much of a failure's text is redacted; a report keeps far less of it. */
const TAIL_CHARS = 64 * 1024;
const DAY_MS = 24 * 60 * 60_000;
const NO_LIMIT = { lastStartMs: DAY_MS, endMs: DAY_MS };

/** What this checkout's suites are, by its diff with its merge base. Reads git and files, and runs nothing of the head. */
export function planCheckout(repo, main, part, reds = JSON.parse(readFileSync(RECENT_REDS, "utf8"))) {
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr || String(result.error?.message ?? result.status)).trim()}`);
    return result.stdout;
  };
  const paths = (...args) => git(...args, "--", "test", "src", "scripts").split("\0").filter(Boolean);
  const head_sha = git("rev-parse", "HEAD").trim();
  const base_sha = git("merge-base", main, "HEAD").trim();
  const changed = paths("diff", "--name-only", "-z", "--no-renames", base_sha, head_sha);
  const tests = paths("ls-files", "-z").filter((path) => NEARBY_TEST_FILE.test(path));
  const sources = changed.filter((path) => COVERAGE_SOURCE_FILE.test(path));
  const words = sources.length === 0 ? new Set() : diffWords(git("diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", base_sha, head_sha, "--", ...sources));
  const texts = function* () { for (const suite of tests) yield [suite, readFileSync(join(repo, suite), "utf8")]; };
  const present = new Set(tests);
  // A suite may read a workflow or a document too, so its reads are compared with every path of the diff.
  const touched = git("diff", "--name-only", "-z", "--no-renames", base_sha, head_sha).split("\0").filter(Boolean);
  return planSuites({
    head_sha, base_sha, part, manifest: loadManifest(MANIFEST),
    own: changed.filter((path) => present.has(path)), ranked: words.size === 0 ? [] : rankByWords(words, texts()), rule: listRuleSuites(repo),
    recent: repeatedReds(reds).filter((path) => present.has(path)),
    readers: discoverSourceTextReaders(repo).filter(({ testFile }) => testFile in reds.suites)
      .filter((reader) => touched.some((path) => readerJoins(reader, path))).map(({ testFile }) => testFile),
    atBase: new Set(paths("ls-tree", "-r", "-z", "--name-only", base_sha)),
  });
}

/** The merge base's own files beside the head's, with the head's dependencies. Made on first use: a green head needs none. */
function baseTree(repo, base_sha, dir, as) {
  let made;
  return () => made ??= (() => {
    const run = (...command) => {
      const [file, ...args] = [...as, ...command];
      const result = spawnSync(file, args, { cwd: repo, encoding: "utf8", timeout: 120_000 });
      if (result.status !== 0) throw new Error(`the merge base could not be checked out: ${(result.stderr || String(result.error?.message ?? result.status)).trim()}`);
    };
    run("git", "worktree", "add", "--quiet", "--detach", dir, base_sha);
    run("ln", "-s", realpathSync(join(repo, "node_modules")), join(dir, "node_modules"));
    return dir;
  })();
}

/** Run `plan` on `repo`. `as` is the command each process of the head is started through; empty runs it as this user. */
export async function runCheckout(repo, plan, { gateId, as = [], save = () => {}, concurrency = ruleSuiteConcurrency(), write, baseDir, limits }) {
  const scratch = baseDir === undefined ? mkdtempSync(join(tmpdir(), "rmd-nearby-base-")) : undefined;
  const base = baseTree(repo, plan.base_sha, baseDir ?? join(scratch, "tree"), as);
  // A suite's own `node --test` must not take this process for its parent runner.
  const { NODE_TEST_CONTEXT: _parent, ...env } = process.env;
  const bin = gateTimeoutBin();
  const command = (limitMs) => (suite, cwd) => {
    const { file, args } = suiteCommand(suite, cwd);
    const [first, ...rest] = [...as, ...(bin === null ? [] : [bin, "-k", "5", String(Math.max(1, Math.ceil(limitMs / 1000)))]), file, ...args];
    return { file: first, args: rest };
  };
  try {
    return await runPlan(gateId, plan, {
      now: () => performance.now(), save,
      pool: (suites, run) => runRuleSuitesConcurrently(repo, { concurrency, suites, run, ...(write ? { write } : {}) }),
      runSuite: async (suite, at, limitMs) => {
        try {
          return await spawnSuiteCaptured(suite, at === "head" ? repo : base(), env, command(limitMs));
        } catch (error) {
          // A tree that cannot be prepared judges nothing: the run is unfinished, with this reason.
          return { status: null, output: "", error };
        }
      },
      tail: (text) => gateDetailTail(redactProofOutput(text.slice(-TAIL_CHARS))),
    }, limits);
  } finally {
    if (scratch !== undefined) {
      spawnSync("git", ["worktree", "remove", "--force", join(scratch, "tree")], { cwd: repo });
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

export function reportLines(report) {
  const seconds = (ms) => `${Math.round(ms / 1000)} s`;
  return [
    `nearby-suites: ${report.result}: part ${report.part} of ${report.head_sha.slice(0, 10)}${report.reason ? `: ${report.reason}` : ""}`,
    `nearby-suites: ${report.run.length} suites in ${seconds(report.run_ms)} (predicted ${seconds(report.predicted_ms)}), failures judged in ${seconds(report.judge_ms)}`,
    ...report.failing.map(({ suite, source, base, titles }) => `nearby-suites: the build's (${source}, base ${base}): ${suite}: ${titles.join(" | ")}`),
    ...report.main_failing.map(({ suite }) => `nearby-suites: main's too: ${suite}`),
    ...report.passed_alone.map((suite) => `nearby-suites: passed alone: ${suite}`),
    ...report.unjudged.map(({ suite, reason }) => `nearby-suites: not judged: ${suite}: ${reason}`),
  ];
}

/** 0 for a pass, 1 for a failure of the build's own, 2 when the part was not wholly measured. */
export async function main(argv, { env = process.env, log = console.log } = {}) {
  const split = argv.indexOf("--");
  const { values } = parseArgv(split < 0 ? argv : argv.slice(0, split), {
    repo: { type: "string" }, main: { type: "string", default: "origin/main" }, part: { type: "string", default: "1/1" },
    plan: { type: "string" }, "plan-only": { type: "boolean" }, out: { type: "string" }, "base-dir": { type: "string" }, "no-limit": { type: "boolean" },
  }, { allowPositionals: false });
  const save = (report) => { if (values.out) writeFileSync(values.out, JSON.stringify(report)); };
  const gateId = env.GATE_ID ?? "by-hand";
  try {
    if (!values.repo) throw new Error("--repo <checkout> is required");
    const repo = resolve(values.repo);
    const plan = values.plan && !values["plan-only"] ? JSON.parse(readFileSync(values.plan, "utf8")) : planCheckout(repo, values.main, values.part);
    if (values["plan-only"]) {
      if (values.plan) writeFileSync(values.plan, JSON.stringify(plan));
      log(`nearby-suites: planned ${plan.suites.length} suites for part ${plan.part}, about ${Math.round(plan.predicted_ms / 1000)} s`);
      return 0;
    }
    const report = await runCheckout(repo, plan, { gateId, as: split < 0 ? [] : argv.slice(split + 1), save, baseDir: values["base-dir"], limits: values["no-limit"] ? NO_LIMIT : undefined });
    for (const line of reportLines(report)) log(line);
    return { pass: 0, fail: 1, incomplete: 2 }[report.result];
  } catch (error) {
    // An older head can lack a file this needs. That is not measured, and the report says why.
    const reason = String(error?.message ?? error).slice(0, 500);
    save(emptyReport(gateId, { head_sha: env.HEAD_SHA ?? "", base_sha: "", part: values.part, predicted_ms: 0, left_out: [] }, reason));
    log(`nearby-suites: not measured: ${reason}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
