#!/usr/bin/env node
// scripts/refresh-short-run.mjs — W1-T17961, W1-T18396: A PULL REQUEST RUNS THE TESTS ITS CHANGE REACHES.
//
// `decide` answers one question for ci.yml's coverage lane: may this pull request run a short selection? main runs every
// test after each merge. `kind` says which short run it is:
//   refresh   nothing but a clean merge of main into a head whose CI passed, so that head's coverage gates stand;
//   affected  any other head, whose added lines are judged on the short run itself.
// Both need every check below to answer yes. Anything else, an unreadable answer included, is `full` with its reason, so
// a doubt always costs a full run and never a skipped test. While AFFECTED_TESTS_OFF_REF exists every run is full: the
// garden pass creates it when skipped tests break main too often (src/lib/refresh-short-run-misses.ts), and deleting it
// turns short runs on again.
// `record` writes which test files the short run ran, so a later failure on main can be matched to what was skipped
// (src/lib/refresh-short-run-misses.ts reads it).
// Dependency-free: both callers use a sparse checkout with nothing installed.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { isMainModule } from "./lib/argv.mjs";

export const RECORD_SCHEMA = 1;
/** The switch back to full runs. refresh-short-run-misses.ts creates the same ref; one test holds the two together. */
export const AFFECTED_TESTS_OFF_REF = "refs/rmd-switch/affected-tests-off";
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
    throw Object.assign(new Error(`${command} ${args.slice(0, 2).join(" ")} failed: ${detail}`), { status: r.status });
  }
  return r.stdout;
}

/** The parents a commit object names. A shallow clone hides them from `rev-list`, never from the object itself. */
export function commitParents(raw) {
  const header = raw.split("\n\n", 1)[0];
  return header.split("\n").filter((line) => line.startsWith("parent ")).map((line) => line.slice("parent ".length));
}

const text = (error) => String(error?.message ?? error).replaceAll(/\s+/g, " ");
const namedFiles = (paths) => `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`;

/** `{ decision, kind?, reason, previous?, main_from?, main_to? }` for the merge commit checked out at HEAD. */
export function decide({ repo, base = "main", run = spawnSync, attempt = 1 }) {
  const full = (reason) => ({ decision: "full", reason });
  try {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) return full("the repository name is missing");
    // A prefix search answers an empty list when nothing matches, so an absent switch is told from an unread one.
    const refs = call("gh", ["api", `repos/${repo}/git/matching-refs/${AFFECTED_TESTS_OFF_REF.slice("refs/".length)}`,
      "--jq", "[.[].ref] | join(\" \")"], run).trim();
    if (refs.split(" ").includes(AFFECTED_TESTS_OFF_REF)) return full(`short runs are switched off (${AFFECTED_TESTS_OFF_REF})`);

    const refresh = decideRefresh({ repo, base, run });
    if (refresh.decision === "narrow") return { ...refresh, kind: "refresh" };
    // A clean refresh keeps its own answer, and an unread one is a doubt: only a head known to be no refresh goes on.
    if (!refresh.ordinary) return full(refresh.reason);

    if (attempt > 1) return full("someone asked for this run again, so it runs everything");
    const tested = call("git", ["rev-parse", "HEAD^1"], run).trim();
    if (!SHA.test(tested)) return full("the main commit under test is unreadable");
    const own = call("git", ["diff", "--name-only", "--no-renames", "-z", tested, "HEAD"], run).split("\0").filter(Boolean);
    if (own.length === 0) return full("the pull request changes no file");
    const blocking = own.filter(needsFullRun);
    if (blocking.length > 0) return full(`the pull request changes how tests are run or chosen: ${namedFiles(blocking)}`);
    return { decision: "narrow", kind: "affected", reason: `${own.length} changed file(s); main runs every test after the merge`,
      main_to: tested };
  } catch (error) {
    return full(`the check could not finish: ${text(error)}`);
  }
}

/** Is HEAD's pull request head nothing but a clean merge of main into a head whose CI passed? `ordinary` marks a full
 *  answer that says no, so `decide` may judge the head by its own files; a full answer without it is final. */
export function decideRefresh({ repo, base = "main", run = spawnSync }) {
  const git = (...args) => call("git", args, run);
  const api = (path, jq) => call("gh", ["api", `repos/${repo}/${path}`, "--jq", jq], run).trim();
  const full = (reason) => ({ decision: "full", reason });
  const ordinary = (reason) => ({ ...full(reason), ordinary: true });
  try {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) return full("the repository name is missing");
    const tested = git("rev-parse", "HEAD^1").trim();
    const head = git("rev-parse", "HEAD^2").trim();
    const parents = commitParents(git("cat-file", "-p", head));
    if (parents.length !== 2 || !parents.every((sha) => SHA.test(sha))) return ordinary("the head is not a merge of two commits");
    const [previous, taken] = parents;

    // "behind" or "identical": every commit of `taken` is already on main.
    const onMain = api(`compare/${base}...${taken}?per_page=1`, ".status");
    if (!onMain) return full(`whether the commit merged in is on ${base} is unread`);
    if (onMain !== "behind" && onMain !== "identical") return ordinary(`the commit merged in is not on ${base} (${onMain})`);

    // GitHub lists the newest run first. A re-run keeps its id, so the newest run is the head's current answer.
    const ci = api(`actions/workflows/ci.yml/runs?head_sha=${previous}&event=pull_request&per_page=1`,
      '.workflow_runs[0] | "\\(.status) \\(.conclusion)"');
    if (!ci) return full(`CI on the previous head ${previous} is unread`);
    if (ci !== "completed success") return ordinary(`CI on the previous head ${previous} did not pass (${ci})`);

    const from = api(`compare/${taken}...${previous}?per_page=1`, ".merge_base_commit.sha");
    if (!SHA.test(from)) return full("the previous head's merge base with main is unreadable");
    git("fetch", "--quiet", "--no-tags", "--depth=1", "--filter=blob:none", "origin", from, taken, previous);

    // A conflict exits 1; a hand edit inside the merge gives another tree.
    // `merge-tree --merge-base` needs git 2.40 and the fleet's reviewers run 2.39, so each side becomes a commit on `from`.
    const onFrom = (sha) => git("-c", "user.name=refresh-short-run", "-c", "user.email=refresh-short-run@example.invalid",
      "commit-tree", `${sha}^{tree}`, "-p", from, "-m", "one side of the merge").trim();
    const sides = [onFrom(previous), onFrom(taken)];
    let merged;
    try {
      merged = git("merge-tree", "--write-tree", ...sides).split("\n", 1)[0];
    } catch (error) {
      if (error.status !== 1) throw error;
      return ordinary("the merge of main had a conflict, so the head holds an edit of its own");
    }
    if (merged !== git("rev-parse", `${head}^{tree}`).trim()) return ordinary("the head differs from the automatic merge, so it holds an edit of its own");

    // Up to the main this run tests against, which may be newer than the one the branch took in.
    const changed = git("diff", "--name-only", "--no-renames", "-z", from, tested).split("\0").filter(Boolean);
    const blocking = changed.filter(needsFullRun);
    if (blocking.length > 0) {
      return full(`main changed how tests are run or chosen: ${namedFiles(blocking)}`);
    }
    // The pull request's own edit of the test setup, the runner or the selector: the short selection would be judged by the edit itself.
    const own = git("diff", "--name-only", "--no-renames", "-z", from, previous).split("\0")
      .filter((path) => path && needsFullRun(path));
    if (own.length > 0) return full(`the pull request changes how tests are run or chosen: ${own.slice(0, 3).join(", ")}`);
    return { decision: "narrow", reason: `a clean merge of ${changed.length} file(s) from main into ${previous}, whose CI passed`,
      previous, main_from: from, main_to: tested };
  } catch (error) {
    return full(`the check could not finish: ${text(error)}`);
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
    if (["refresh", "affected"].includes(read("selection").trim())) short++;
    else full++;
    for (const file of read("ran-files.txt").split("\n")) if (file.trim()) ran.add(file.trim());
  }
  if (short === 0) return undefined;
  if (ran.size === 0) throw new Error("the short run staged no list of the files it ran");
  return { schema: RECORD_SCHEMA, pr: Number(env.PR_NUMBER), head_sha: env.PR_HEAD_SHA ?? "", run_id: Number(env.GITHUB_RUN_ID),
    kind: env.REFRESH_KIND ?? "", previous_head: env.REFRESH_PREVIOUS ?? "", main_sha: env.REFRESH_MAIN_TO ?? "", short_shards: short, full_shards: full,
    ran: [...ran].sort() };
}

export function main(argv, { env = process.env, run = spawnSync, log = console.log } = {}) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: {
    "github-output": { type: "string" }, shards: { type: "string" }, out: { type: "string" } } });
  if (command === "decide") {
    const result = decide({ repo: env.GH_REPO, base: env.GITHUB_BASE_REF || "main", run,
      attempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1) });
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
