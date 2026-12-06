// scripts/ci-risk-history-refresh.mjs — W1-T16041 (rationale: this task's own plan shard).
//
// Rebuilds the W1-T16022 first-CI risk table (src/lib/ci-risk-model.json) from recent public CI history and writes
// a CANDIDATE beside it. Landing a candidate is a separate reviewed PR: without --write the live file is never
// touched, and nothing runs this on a schedule.
//
//   node --import tsx scripts/ci-risk-history-refresh.mjs [--days 90] [--repo owner/name] [--out <file>] [--write]
//
// Label and diff follow the fitting set exactly: a pull request is one source repository's head branch of
// `pull_request` runs of the CI workflow (a fork's run is resolved to its pull request number); its label is the
// first run that ended success or failure (cancelled, skipped and timed-out runs are passed over), and its diff is
// `git diff origin/main...<that run's head sha>` in a full checkout.
//
// FALSIFIER: test/ci/parity/the-first-ci-risk-history-table-is-rebuilt-from-recent-ci-runs.test.ts.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ciRiskBranchKey, ciRiskPathKey } from "../src/lib/ci-risk.ts";
import { changedFileLines } from "../src/lib/review-triage.ts";
import { isMainModule } from "./lib/argv.mjs";

export const LIVE_MODEL_PATH = join("src", "lib", "ci-risk-model.json");
export const CANDIDATE_MODEL_PATH = join("src", "lib", "ci-risk-model.candidate.json");
/** A table row needs this many pull requests; a rarer key reads the prior, as in W1-T16022. */
export const MIN_PULL_REQUESTS = 5;
const SMOOTHING = 5;
/** The time-split AUC fits the oldest 85% of the window and scores the newest 15%. */
const AUC_TRAIN_SHARE = 0.85;
const DAY_MS = 86_400_000;

/** The pull request a run belongs to: the number GitHub attached to the run; else, for a fork's run (GitHub
 *  attaches none), the number `resolvePr` finds for its source repository and head branch; else that source
 *  repository and branch, so two forks' same-named branches never share one history entry. */
export function pullRequestKey(run, resolvePr = () => undefined, repo = undefined) {
  const attached = (run.pull_requests ?? []).find((pr) => pr.head?.ref === undefined || pr.head.ref === run.head_branch);
  if (attached !== undefined) return `#${attached.number}`;
  const source = run.head_repository?.full_name ?? "";
  const fork = source !== "" && source.toLowerCase() !== repo?.toLowerCase();
  const number = fork ? resolvePr(source, run.head_branch, run.created_at) : undefined;
  if (number === AMBIGUOUS) return AMBIGUOUS;
  return number === undefined ? `${source}:${run.head_branch}` : `#${number}`;
}

/** What a resolver returns for a fork run that more than one pull request was open on (the same head against two
 *  bases): GitHub attaches no number to a fork's run, so nothing says which one CI ran for. */
export const AMBIGUOUS = Symbol("ambiguous fork run");

/** Resolves a fork's head to the pull request open on it at a run's time (created at or before the run, and not
 *  closed before it): one `pulls?head=` listing per source and branch. Two such pull requests make the run
 *  {@link AMBIGUOUS}; none leaves it unresolved. */
export function pullRequestResolver(repo, gh = ghApiJson) {
  const listed = new Map();
  return (source, branch, createdAt) => {
    const key = `${source}:${branch}`;
    if (!listed.has(key)) {
      const owner = encodeURIComponent(source.split("/")[0]);
      listed.set(key, gh(`repos/${repo}/pulls?state=all&head=${owner}:${encodeURIComponent(branch)}&per_page=100`));
    }
    const open = listed.get(key).filter((pr) => pr.created_at <= createdAt && (pr.closed_at == null || pr.closed_at >= createdAt));
    return open.length > 1 ? AMBIGUOUS : open[0]?.number;
  };
}

/** One entry per pull request (see {@link pullRequestKey}): its first run that passed or failed. A fork head with
 *  any {@link AMBIGUOUS} run is dropped whole, since any of its pull requests' first runs may be the ambiguous one;
 *  the result's `ambiguous` counts those heads. */
export function firstDecidingRuns(runs, resolvePr = undefined, repo = undefined) {
  const byPullRequest = new Map();
  const headOf = (run) => `${run.head_repository?.full_name ?? ""}:${run.head_branch}`;
  const ambiguousHeads = new Set();
  for (const run of runs) {
    if (run.status !== "completed" || (run.conclusion !== "success" && run.conclusion !== "failure")) continue;
    const key = pullRequestKey(run, resolvePr, repo);
    if (key === AMBIGUOUS) { ambiguousHeads.add(headOf(run)); continue; }
    const held = byPullRequest.get(key);
    if (held === undefined || run.created_at < held.created_at) byPullRequest.set(key, run);
  }
  const firsts = [...byPullRequest.values()].filter((run) => !ambiguousHeads.has(headOf(run)))
    .map((run) => ({ branch: run.head_branch, sha: run.head_sha, createdAt: run.created_at, failed: run.conclusion === "failure" }))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return Object.assign(firsts, { ambiguous: ambiguousHeads.size });
}

/** A labelled pull request's diff facts: the per-file counts W1-T16022 scores. */
export function pullRequestFacts(pr, diff) {
  return { ...pr, files: changedFileLines(diff) };
}

/** [failures, pull requests] per path key and branch word, keys with at least {@link MIN_PULL_REQUESTS} only. */
export function historyTables(prs) {
  const paths = new Map();
  const branches = new Map();
  const count = (table, key, failed) => {
    const row = table.get(key) ?? [0, 0];
    row[0] += failed ? 1 : 0;
    row[1] += 1;
    table.set(key, row);
  };
  for (const pr of prs) {
    for (const key of new Set(pr.files.map((file) => ciRiskPathKey(file.path)))) count(paths, key, pr.failed);
    count(branches, ciRiskBranchKey(pr.branch), pr.failed);
  }
  const kept = (table) => Object.fromEntries([...table].filter(([, row]) => row[1] >= MIN_PULL_REQUESTS)
    .sort(([a], [b]) => (a < b ? -1 : 1)));
  const prior = prs.filter((pr) => pr.failed).length / prs.length;
  return { prior, paths: kept(paths), branches: kept(branches) };
}

/** The seven W1-T16022 inputs for one pull request against one table, in the model's coefficient order. */
export function featureRow(pr, tables) {
  const rate = (row) => (row === undefined ? tables.prior : (row[0] + tables.prior * SMOOTHING) / (row[1] + SMOOTHING));
  const keys = [...new Set(pr.files.map((file) => ciRiskPathKey(file.path)))];
  const pathRates = keys.length === 0 ? [tables.prior] : keys.map((key) => rate(tables.paths[key]));
  return [
    Math.log1p(pr.files.reduce((sum, file) => sum + file.added, 0)),
    Math.log1p(pr.files.reduce((sum, file) => sum + file.deleted, 0)),
    Math.log1p(pr.files.length),
    Math.max(...pathRates),
    pathRates.reduce((sum, value) => sum + value, 0) / pathRates.length,
    rate(tables.branches[ciRiskBranchKey(pr.branch)]),
    pr.files.filter((file) => file.path.includes("test")).length / Math.max(1, pr.files.length),
  ];
}

/** Solves `a x = b` by Gaussian elimination with partial pivoting (a small dense system). */
function solve(a, b) {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < n; r += 1) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    for (let r = col + 1; r < n; r += 1) {
      const f = m[r][col] / m[col][col];
      for (let c = col; c <= n; c += 1) m[r][c] -= f * m[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r -= 1) {
    let s = m[r][n];
    for (let c = r + 1; c < n; c += 1) s -= m[r][c] * x[c];
    x[r] = s / m[r][r];
  }
  return x;
}

/** L2 logistic regression by Newton's method: minimizes C * total log loss + ||w||^2 / 2 with an unpenalized
 *  intercept, the objective scikit-learn's LogisticRegression(C) minimizes. */
export function fitL2Logistic(x, y, c = 1) {
  const d = x[0].length;
  let w = new Array(d + 1).fill(0);
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const grad = new Array(d + 1).fill(0);
    const hess = Array.from({ length: d + 1 }, () => new Array(d + 1).fill(0));
    for (let i = 0; i < x.length; i += 1) {
      const row = [...x[i], 1];
      const p = 1 / (1 + Math.exp(-row.reduce((sum, v, j) => sum + v * w[j], 0)));
      for (let j = 0; j <= d; j += 1) {
        grad[j] += c * (p - y[i]) * row[j];
        for (let k = 0; k <= d; k += 1) hess[j][k] += c * p * (1 - p) * row[j] * row[k];
      }
    }
    for (let j = 0; j < d; j += 1) { grad[j] += w[j]; hess[j][j] += 1; }
    const step = solve(hess, grad);
    w = w.map((v, j) => v - step[j]);
    if (Math.max(...step.map(Math.abs)) < 1e-12) break;
  }
  return { coefficients: w.slice(0, d), intercept: w[d] };
}

/** Area under the ROC curve, ties counting half. */
export function rocAuc(scores, y) {
  let wins = 0;
  let pairs = 0;
  for (let i = 0; i < scores.length; i += 1) {
    if (y[i] !== 1) continue;
    for (let j = 0; j < scores.length; j += 1) {
      if (y[j] !== 0) continue;
      pairs += 1;
      wins += scores[i] > scores[j] ? 1 : scores[i] === scores[j] ? 0.5 : 0;
    }
  }
  return wins / pairs;
}

/** W1-T16022's fit: tables from the oldest 70% of time-ordered pull requests, coefficients on the newest 30%, so
 *  no table counts a pull request it is fitted on. */
export function fitWindow(prs) {
  const cut = Math.floor(prs.length * 0.7);
  const tables = historyTables(prs.slice(0, cut));
  const rest = prs.slice(cut);
  return fitL2Logistic(rest.map((pr) => featureRow(pr, tables)), rest.map((pr) => (pr.failed ? 1 : 0)));
}

const score = (fit, row) => 1 / (1 + Math.exp(-row.reduce((sum, v, i) => sum + v * fit.coefficients[i], fit.intercept)));

/** Why this window cannot be fitted and measured, or undefined when it can: every logistic fit (the whole window's
 *  newest 30%, and the newest 30% of the oldest 85% the time-split AUC fits) and the newest 15% it scores must hold
 *  both a pass and a failure, or the intercept has no finite optimum and the AUC no meaning. */
export function oneClassSlice(prs) {
  const { older, newer } = aucSplit(prs);
  const fitSlice = (window) => window.slice(Math.floor(window.length * 0.7));
  for (const [name, slice] of [["the newest 30% the model is fitted on", fitSlice(prs)],
    ["the newest 30% of the oldest 85% the time-split fit uses", fitSlice(older)], ["the newest 15% the time-split AUC scores", newer]]) {
    const fails = slice.filter((pr) => pr.failed).length;
    if (fails === 0 || fails === slice.length) return `${name} (${slice.length} pull requests) holds only ${fails === 0 ? "passes" : "failures"}`;
  }
  return undefined;
}

/** True when every number a candidate carries is finite. */
export function finiteModel(model) {
  return [model.prior, model.intercept, model.timeSplitAuc, ...model.coefficients].every(Number.isFinite);
}

/** The time-split AUC's halves: the oldest 85% it fits and the newest 15% it scores. */
export function aucSplit(prs) {
  const cut = Math.floor(prs.length * AUC_TRAIN_SHARE);
  return { older: prs.slice(0, cut), newer: prs.slice(cut) };
}

/** The candidate model: tables and coefficients from the whole window, with a time-split AUC from fitting the
 *  oldest 85% and scoring the newest 15%. */
export function candidateModel(prs, now) {
  const { older, newer } = aucSplit(prs);
  const splitFit = fitWindow(older);
  const splitTables = historyTables(older);
  const timeSplitAuc = rocAuc(newer.map((pr) => score(splitFit, featureRow(pr, splitTables))), newer.map((pr) => (pr.failed ? 1 : 0)));
  const fit = fitWindow(prs);
  const tables = historyTables(prs);
  const round = (value) => Math.round(value * 1e5) / 1e5;
  return {
    version: `ci-risk-history-v1-${now.toISOString().slice(0, 10)}`,
    prior: round(tables.prior),
    smoothing: SMOOTHING,
    intercept: round(fit.intercept),
    coefficients: fit.coefficients.map(round),
    paths: tables.paths,
    branches: tables.branches,
    window: [prs[0].createdAt.slice(0, 10), prs.at(-1).createdAt.slice(0, 10)],
    pullRequests: prs.length,
    timeSplitAuc: round(timeSplitAuc),
  };
}

/** `gh api <path>` parsed as JSON. */
export function ghApiJson(path, bin = "gh") {
  return JSON.parse(execFileSync(bin, ["api", path], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
}

/** `git -C <checkout> <args>` stdout. */
export function gitOut(checkout, args) {
  return execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** Every `pull_request` run of the CI workflow created in the window, one day per query so no listing reaches
 *  GitHub's 1,000-result cap. */
export function listWindowRuns(repo, days, now, gh = ghApiJson) {
  const runs = [];
  for (let back = days; back >= 0; back -= 1) {
    const day = new Date(now.getTime() - back * DAY_MS).toISOString().slice(0, 10);
    for (let page = 1; page <= 10; page += 1) {
      const body = gh(`repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&created=${day}&per_page=100&page=${page}`);
      runs.push(...body.workflow_runs);
      if (body.workflow_runs.length < 100) break;
    }
  }
  return runs;
}

/** The diff of exactly `sha` against main, fetching the sha by name when the checkout lacks it; undefined when
 *  GitHub no longer serves it. */
export function headDiff(checkout, sha, git = gitOut) {
  try {
    git(checkout, ["cat-file", "-e", `${sha}^{commit}`]);
  } catch {
    // Not an erasure: an absent sha is fetched by name next, and a sha that cannot be fetched is counted as skipped.
    try {
      git(checkout, ["fetch", "-q", "origin", sha]);
    } catch {
      // Not an erasure: the caller counts this pull request as skipped and fits without it.
      return undefined;
    }
  }
  return git(checkout, ["diff", `origin/main...${sha}`]);
}

/** Where a path really lands: symlinks followed through every folder, including a link whose target does not
 *  exist yet. */
export function landingPath(path, depth = 0) {
  if (existsSync(path)) return realpathSync.native(path);
  const parent = dirname(path);
  if (depth < 40 && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return landingPath(resolve(parent, readlinkSync(path)), depth + 1);
  }
  return parent === path ? path : join(landingPath(parent, depth + 1), basename(path));
}

/** True when writing `out` would write `live`: the same landing path, or one file under two names (a hard link). */
export function landsOn(out, live) {
  const a = statSync(out, { throwIfNoEntry: false });
  const b = statSync(live, { throwIfNoEntry: false });
  if (a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino) return true;
  return landingPath(out) === landingPath(live);
}

/** The worktree root holding `dir`, so the live model path is the same from any subfolder; `dir` itself when git
 *  names none (not a checkout). */
export function worktreeRoot(dir, git = gitOut) {
  let top = "";
  try {
    top = String(git(dir, ["rev-parse", "--show-toplevel"]) ?? "").trim();
  } catch {
    // Not an erasure: outside a git checkout the --checkout folder is taken as given.
    top = "";
  }
  return top === "" ? dir : top;
}

/** Runs the refresh and returns the exit code: 0 written; 2 bad usage, a candidate destination on the live model,
 *  too few pull requests, a window with a one-class fit or holdout slice, or a fit that is not finite. */
export function runRefresh(argv, io = {}) {
  const value = (flag, fallback) => { const at = argv.indexOf(flag); return at === -1 ? fallback : argv[at + 1]; };
  const known = new Set(["--days", "--repo", "--out", "--write", "--checkout"]);
  const days = Number(value("--days", "90"));
  const bad = argv.find((arg, i) => arg.startsWith("--") ? !known.has(arg) : !["--days", "--repo", "--out", "--checkout"].includes(argv[i - 1]));
  const log = io.log ?? ((line) => console.log(line));
  const outArg = value("--out", "");
  if (bad !== undefined || !Number.isInteger(days) || days < 1 || outArg === undefined || outArg.startsWith("--")) {
    log(`usage: node --import tsx scripts/ci-risk-history-refresh.mjs [--days <n>] [--repo owner/name] [--out <file>] [--write] [--checkout <dir>]${bad ? ` (unexpected ${bad})` : ""}`);
    return 2;
  }
  const checkout = worktreeRoot(value("--checkout", "."), io.git);
  const out = outArg === "" ? join(checkout, CANDIDATE_MODEL_PATH) : outArg;
  const live = join(checkout, LIVE_MODEL_PATH);
  if (landsOn(out, live)) {
    log(`ci-risk-history-refresh: --out ${out} resolves to the live model ${live}; a candidate goes beside it, and only --write replaces it`);
    return 2;
  }
  const repo = value("--repo", "craigoley/remudero");
  const now = io.now ?? new Date();
  const runs = listWindowRuns(repo, days, now, io.gh);
  const prs = [];
  let skipped = 0;
  const firsts = firstDecidingRuns(runs, pullRequestResolver(repo, io.gh), repo);
  for (const pr of firsts) {
    const diff = headDiff(checkout, pr.sha, io.git);
    if (diff === undefined) skipped += 1; else prs.push(pullRequestFacts(pr, diff));
  }
  const fails = prs.filter((pr) => pr.failed).length;
  if (fails < 20 || prs.length - fails < 20) {
    log(`ci-risk-history-refresh: too few pull requests to fit (${fails} failed, ${prs.length - fails} passed, ${skipped} skipped)`);
    return 2;
  }
  const oneClass = oneClassSlice(prs);
  if (oneClass !== undefined) {
    log(`ci-risk-history-refresh: ${oneClass}; this window cannot be fitted and measured (${fails} failed, ${prs.length - fails} passed); widen --days`);
    return 2;
  }
  const model = candidateModel(prs, now);
  if (!finiteModel(model)) {
    log(`ci-risk-history-refresh: the fit did not converge to finite values (intercept ${model.intercept}, AUC ${model.timeSplitAuc}); nothing written`);
    return 2;
  }
  writeFileSync(out, `${JSON.stringify(model, null, 1)}\n`);
  log(`ci-risk-history-refresh: ${model.version} from ${model.pullRequests} pull requests ${model.window.join("..")}`
    + ` (${skipped} skipped, ${firsts.ambiguous} ambiguous fork heads dropped), time-split AUC ${model.timeSplitAuc}; candidate ${out}`);
  if (argv.includes("--write")) {
    const { window, pullRequests, timeSplitAuc, ...fields } = model;
    writeFileSync(live, `${JSON.stringify(fields, null, 1)}\n`);
    log(`ci-risk-history-refresh: wrote ${live} (${window.join("..")}, ${pullRequests} pull requests, AUC ${timeSplitAuc}); regenerate W1-T16022 criterion 1's reference scores in the same PR`);
  }
  return 0;
}

/** The live model's fields, for a reviewer comparing a candidate against it. */
export function readLiveModel(checkout = ".") {
  return JSON.parse(readFileSync(join(checkout, LIVE_MODEL_PATH), "utf8"));
}

if (isMainModule(import.meta.url)) process.exitCode = runRefresh(process.argv.slice(2), { log: (line) => console.log(line) });
