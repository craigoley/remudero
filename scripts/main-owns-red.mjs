#!/usr/bin/env node
// scripts/main-owns-red.mjs — IS THIS FAILURE MAIN'S, OR THE PULL REQUEST'S?
//
// ci-shard runs the fast tests that a pull request's short coverage run leaves out. When main itself is red on one of
// them, every open pull request would turn red with it. So a shard that failed twice asks one question here: do the same
// tests fail on main's own tree, the first parent of the merge commit under test? Exit 0 means yes for every one of them,
// and the shard names them and passes. Any other answer, every doubt included, exits 1 and the shard stays red.
//
// The tests run in this same checkout, moved to main and back, so the runner, its dependencies and its environment are the
// ones that saw the failure. Main must fail them in two runs: one flake there must not excuse a real break here.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule, parseArgv } from "./lib/argv.mjs";
import { clockShiftArgs } from "./pure-test-pool.mjs";
import { parseFailingTestEntries } from "./test-with-retry.mjs";

/** BACKSTOP: more failing files than this is no inherited break. Main's worst red in 2026-12-14..28 had 4. */
export const MAX_FILES = 20;
/** BACKSTOP: one run on main. A fast-tier file takes 5 s or less, so 20 of them end far inside this. */
const RUN_TIMEOUT_MS = 4 * 60_000;
const RUNS_ON_MAIN = 2;
/** Files that decide what the installed dependencies are. When they differ, main cannot be judged with these ones. */
const DEPENDENCY_FILES = ["package.json", "package-lock.json"];

/** Every failing test at any depth, so a new failure inside a suite that main already fails is still seen as new. */
export function failingNames(output, root) {
  return new Set(output.split(/\r?\n/).flatMap((line) => {
    const name = /^\s*not ok \d+ - (.+?)\s*$/.exec(line)?.[1];
    return name === undefined ? [] : [name.replaceAll(`${root}/`, "")];
  }));
}

/** The shard's second attempt: exactly the files that failed, run again. Undefined when it says less than that. */
export function retryFailures(output, root) {
  const at = output.lastIndexOf("\nFLAKE-RETRY-FILES: retrying ");
  if (at < 0 || output.includes("TRACKED-TREE DIRT:")) return undefined;
  const retry = output.slice(at + 1);
  const count = (key) => Number(retry.match(new RegExp(`^# ${key} (\\d+)$`, "gm"))?.at(-1)?.split(" ")[2] ?? NaN);
  const entries = parseFailingTestEntries(retry, root);
  // Every top-level failure must name its file, and the run must have reached its own summary.
  const topLevel = retry.split(/\r?\n/).filter((line) => /^not ok \d+ - /.test(line)).length;
  if (!(count("tests") > 0) || count("cancelled") !== 0 || entries.length === 0 || entries.length !== topLevel) return undefined;
  return { files: [...new Set(entries.map((entry) => entry.file))].sort(), names: failingNames(retry, root) };
}

/** `{ mains: boolean, reason, files? }` */
export function judge({ output, root = process.cwd(), run = spawnSync, log = console.log, env = {} }) {
  const git = (...args) => {
    const r = run("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr ?? "").trim().slice(0, 200)}`);
    return r.stdout.trim();
  };
  const no = (reason) => ({ mains: false, reason });
  const failed = retryFailures(output, root);
  if (failed === undefined) return no("the second attempt does not name every failure and its file");
  if (failed.files.length > MAX_FILES) return no(`${failed.files.length} files failed, more than ${MAX_FILES}`);
  let head;
  try {
    head = git("rev-parse", "HEAD");
    if (git("rev-list", "--parents", "-n", "1", "HEAD").split(" ").length !== 3) return no("the commit under test is not a merge into main");
    const base = git("rev-parse", "HEAD^1");
    if (git("status", "--porcelain", "--untracked-files=no") !== "") return no("the checkout has changed files");
    if (git("diff", "--name-only", base, head, "--", ...DEPENDENCY_FILES) !== "") return no("the pull request changes the dependencies");
    const absent = failed.files.filter((file) => git("ls-tree", "--name-only", base, "--", file) === "");
    if (absent.length > 0) return no(`main does not hold ${absent.join(", ")}`);
    git("checkout", "--quiet", "--detach", base);
    try {
      for (let attempt = 1; attempt <= RUNS_ON_MAIN; attempt += 1) {
        const r = run(process.execPath, ["--test", "--test-reporter=tap", "--test-force-exit", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", ...clockShiftArgs(env), ...failed.files],
          { cwd: root, encoding: "utf8", timeout: RUN_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 });
        if (r.error) return no(`the run on main did not finish: ${r.error.message}`);
        const onMain = failingNames(r.stdout, root);
        const own = [...failed.names].filter((name) => !onMain.has(name));
        if (own.length > 0) return no(`run ${attempt} on main (${base.slice(0, 9)}) does not fail: ${own.slice(0, 5).join(" | ")}`);
        log(`main-owns-red: run ${attempt} on main (${base.slice(0, 9)}) fails the same ${failed.names.size} test(s).`);
      }
    } finally {
      git("checkout", "--quiet", "--force", "--detach", head);
    }
    return { mains: true, reason: `main (${base.slice(0, 9)}) fails the same tests without this pull request`, files: failed.files };
  } catch (error) {
    return no(`the check could not finish: ${error.message}`);
  }
}

export function main(argv, { run = spawnSync, log = console.log } = {}) {
  const { values } = parseArgv(argv, { output: { type: "string" } }, { allowPositionals: false });
  let output;
  try {
    output = readFileSync(values.output, "utf8");
  } catch (error) {
    log(`main-owns-red: no — the shard's output is unreadable (${error.message})`);
    return 1;
  }
  const verdict = judge({ output, root: resolve("."), run, log, env: process.env });
  log(`main-owns-red: ${verdict.mains ? "yes" : "no"} — ${verdict.reason}${verdict.files ? `: ${verdict.files.join(", ")}` : ""}`);
  return verdict.mains ? 0 : 1;
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
