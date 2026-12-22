#!/usr/bin/env node
// scripts/refresh-short-run.mjs — W1-T17961: A GREEN PULL REQUEST THAT ONLY TOOK IN MAIN RUNS THE TESTS ITS CHANGE REACHES.
//
// `decide` answers one question for ci.yml's coverage lane: is this head nothing but a clean merge of main into a head
// whose CI passed? `narrow` needs every check below to answer yes. Anything else, an unreadable answer included, is
// `full` with its reason, so a doubt always costs a full run and never a skipped test.
// `record` writes which test files the short run ran, so a later failure on main can be matched to what was skipped
// (src/lib/refresh-short-run-misses.ts reads it).
// Dependency-free: both callers use a sparse checkout with nothing installed.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { isMainModule } from "./lib/argv.mjs";

export const RECORD_SCHEMA = 1;
/** BACKSTOP: one GitHub read or one fetch. The step's own `timeout` bounds the whole decision. */
const CALL_TIMEOUT_MS = 10_000;
const SHA = /^[0-9a-f]{40}$/;

/** Paths that decide how tests are set up, run, chosen or measured. When main changed one of them since the last green
 *  head, the selection itself may be wrong, so the whole suite runs. */
export const FULL_RUN_PATHS = [
  /^test\/(?:setup|helpers)\//,
  /^\.github\//,
  /^(?:package(?:-lock)?\.json|\.nvmrc|tsconfig[^/]*\.json)$/,
  /^scripts\/(?:refresh-short-run|test-tier-manifest|test-with-retry|test-duration-reporter|select-affected-suites|diff-class|diff-coverage)\.mjs$/,
  /^scripts\/coverage-/,
  /^scripts\/(?:lib|selector-edges)\//,
  /^src\/lib\/(?:affected-suites|test-impact-map|ci-parity|rule-suites|plan-scope|commit-message|test-path-resolver)\.ts$/,
];

export function needsFullRun(path) {
  return FULL_RUN_PATHS.some((pattern) => pattern.test(path));
}

function call(command, args, run) {
  const r = run(command, args, { encoding: "utf8", timeout: CALL_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) {
    const detail = ((r.stderr ?? "") || (r.stdout ?? "") || (r.error ? String(r.error.message) : "")).trim().slice(0, 200);
    throw new Error(`${command} ${args.slice(0, 2).join(" ")} failed: ${detail}`);
  }
  return r.stdout;
}

/** The parents a commit object names. A shallow clone hides them from `rev-list`, never from the object itself. */
export function commitParents(raw) {
  const header = raw.split("\n\n", 1)[0];
  return header.split("\n").filter((line) => line.startsWith("parent ")).map((line) => line.slice("parent ".length));
}

/** `{ decision, reason, previous?, main_from?, main_to? }` for the merge commit checked out at HEAD. */
export function decide({ repo, base = "main", run = spawnSync }) {
  const git = (...args) => call("git", args, run);
  const api = (path, jq) => call("gh", ["api", `repos/${repo}/${path}`, "--jq", jq], run).trim();
  const full = (reason) => ({ decision: "full", reason });
  try {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) return full("the repository name is missing");
    const tested = git("rev-parse", "HEAD^1").trim();
    const head = git("rev-parse", "HEAD^2").trim();
    const parents = commitParents(git("cat-file", "-p", head));
    if (parents.length !== 2 || !parents.every((sha) => SHA.test(sha))) return full("the head is not a merge of two commits");
    const [previous, taken] = parents;

    // "behind" or "identical": every commit of `taken` is already on main.
    const onMain = api(`compare/${base}...${taken}?per_page=1`, ".status");
    if (onMain !== "behind" && onMain !== "identical") return full(`the commit merged in is not on ${base} (${onMain || "unread"})`);

    // GitHub lists the newest run first. A re-run keeps its id, so the newest run is the head's current answer.
    const ci = api(`actions/workflows/ci.yml/runs?head_sha=${previous}&event=pull_request&per_page=1`,
      '.workflow_runs[0] | "\\(.status) \\(.conclusion)"');
    if (ci !== "completed success") return full(`CI on the previous head ${previous} did not pass (${ci || "unread"})`);

    const from = api(`compare/${taken}...${previous}?per_page=1`, ".merge_base_commit.sha");
    if (!SHA.test(from)) return full("the previous head's merge base with main is unreadable");
    git("fetch", "--quiet", "--no-tags", "--depth=1", "--filter=blob:none", "origin", from, taken, previous);

    // A conflict exits 1 and throws; a hand edit inside the merge gives another tree.
    // `merge-tree --merge-base` needs git 2.40 and the fleet's reviewers run 2.39, so each side becomes a commit on `from`.
    const onFrom = (sha) => git("-c", "user.name=refresh-short-run", "-c", "user.email=refresh-short-run@example.invalid",
      "commit-tree", `${sha}^{tree}`, "-p", from, "-m", "one side of the merge").trim();
    const merged = git("merge-tree", "--write-tree", onFrom(previous), onFrom(taken)).split("\n", 1)[0];
    if (merged !== git("rev-parse", `${head}^{tree}`).trim()) return full("the head differs from the automatic merge, so it holds an edit of its own");

    // Up to the main this run tests against, which may be newer than the one the branch took in.
    const changed = git("diff", "--name-only", "--no-renames", "-z", from, tested).split("\0").filter(Boolean);
    const blocking = changed.filter(needsFullRun);
    if (blocking.length > 0) {
      return full(`main changed how tests are run or chosen: ${blocking.slice(0, 3).join(", ")}${blocking.length > 3 ? ` and ${blocking.length - 3} more` : ""}`);
    }
    // The pull request's own edit of the runner or the selector: the short selection would be judged by the edit itself.
    const own = git("diff", "--name-only", "--no-renames", "-z", from, previous).split("\0")
      .filter((path) => path && !path.startsWith("test/") && needsFullRun(path));
    if (own.length > 0) return full(`the pull request changes how tests are run or chosen: ${own.slice(0, 3).join(", ")}`);
    return { decision: "narrow", reason: `a clean merge of ${changed.length} file(s) from main into ${previous}, whose CI passed`,
      previous, main_from: from, main_to: tested };
  } catch (error) {
    return full(`the check could not finish: ${String(error?.message ?? error).replaceAll(/\s+/g, " ")}`);
  }
}

/** The short run's own record, from the shards' staged files; undefined when no shard ran the short selection. */
export function buildRecord(shardsDir, env = process.env) {
  const ran = new Set();
  let short = 0;
  let full = 0;
  for (const name of readdirSync(shardsDir).filter((entry) => /^coverage-shard-\d+$/.test(entry))) {
    const read = (file) => {
      const path = join(shardsDir, name, file);
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    };
    if (read("selection").trim() === "refresh") short++;
    else full++;
    for (const file of read("ran-files.txt").split("\n")) if (file.trim()) ran.add(file.trim());
  }
  if (short === 0) return undefined;
  if (ran.size === 0) throw new Error("the short run staged no list of the files it ran");
  return { schema: RECORD_SCHEMA, pr: Number(env.PR_NUMBER), head_sha: env.PR_HEAD_SHA ?? "", run_id: Number(env.GITHUB_RUN_ID),
    previous_head: env.REFRESH_PREVIOUS ?? "", main_sha: env.REFRESH_MAIN_TO ?? "", short_shards: short, full_shards: full,
    ran: [...ran].sort() };
}

export function main(argv, { env = process.env, run = spawnSync, log = console.log } = {}) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: {
    "github-output": { type: "string" }, shards: { type: "string" }, out: { type: "string" } } });
  if (command === "decide") {
    const result = decide({ repo: env.GH_REPO, base: env.GITHUB_BASE_REF || "main", run });
    log(`refresh-short-run: ${result.decision} — ${result.reason}`);
    if (values["github-output"]) {
      appendFileSync(values["github-output"],
        // A changed file's name reaches `reason`, and a line break in it would write an output of its own.
        Object.entries(result).map(([key, value]) => `${key}=${value.replaceAll(/\s+/g, " ")}\n`).join(""));
    }
    return 0;
  }
  if (command === "record" && values.shards && values.out) {
    const record = buildRecord(values.shards, env);
    if (record === undefined) {
      log("refresh-short-run: every shard ran its full share; nothing to record.");
      return 0;
    }
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, `${JSON.stringify(record)}\n`);
    log(`refresh-short-run: recorded ${record.ran.length} test file(s) from ${record.short_shards} short shard(s).`);
    return 0;
  }
  console.error("usage: refresh-short-run.mjs decide [--github-output <path>] | record --shards <dir> --out <path>");
  return 2;
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
