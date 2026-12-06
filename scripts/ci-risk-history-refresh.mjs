// scripts/ci-risk-history-refresh.mjs — W1-T16041 (rationale: this task's own plan shard).
//
// Rebuilds the W1-T16022 first-CI risk table (src/lib/ci-risk-model.json) from recent public CI history and writes
// a CANDIDATE beside it. Landing a candidate is a separate reviewed PR: without --write the live file is never
// touched, and nothing runs this on a schedule.
//
//   node --import tsx scripts/ci-risk-history-refresh.mjs [--days 90] [--repo owner/name] [--out <file>] [--write]
//
// Label and diff follow the fitting set exactly: a pull request is identified by its number in this source
// repository's `pull_request` workflow runs; its label is its first run that ended success or failure (cancelled,
// skipped and timed-out runs are passed over), and its diff is `git diff origin/main...<run head sha>`.
//
// FALSIFIER: test/ci/parity/the-first-ci-risk-history-table-is-rebuilt-from-recent-ci-runs.test.ts.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ciRiskBranchKey, ciRiskPathKey } from "../src/lib/ci-risk.ts";
import { changedFileLines } from "../src/lib/review-triage.ts";
import { isMainModule } from "./lib/argv.mjs";

export const LIVE_MODEL_PATH = join("src", "lib", "ci-risk-model.json");
export const CANDIDATE_MODEL_PATH = join("src", "lib", "ci-risk-model.candidate.json");
/** A table row needs this many pull requests; a rarer key reads the prior, as in W1-T16022. */
export const MIN_PULL_REQUESTS = 5;
const SMOOTHING = 5;
const DAY_MS = 86_400_000;

/** One pull request per GitHub PR number: its first run that passed or failed, from `pull_request` runs. */
export function firstDecidingRuns(runs) {
  const byPullRequest = new Map();
  for (const run of runs) {
    if (run.status !== "completed" || (run.conclusion !== "success" && run.conclusion !== "failure")) continue;
    for (const pr of run.pull_requests ?? []) {
      const held = byPullRequest.get(pr.number);
      if (held === undefined || run.created_at < held.run.created_at) byPullRequest.set(pr.number, { run, prNumber: pr.number });
    }
  }
  return [...byPullRequest.values()]
    .map(({ run, prNumber }) => ({ prNumber, branch: run.head_branch, sha: run.head_sha, createdAt: run.created_at, failed: run.conclusion === "failure" }))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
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
  if (y.length === 0 || !y.includes(0) || !y.includes(1)) {
    throw new Error("L2 logistic fit requires both failed and passed pull requests");
  }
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
  if (!rest.some((pr) => pr.failed) || !rest.some((pr) => !pr.failed)) {
    throw new Error("newest 30% fit slice requires both failed and passed pull requests");
  }
  return fitL2Logistic(rest.map((pr) => featureRow(pr, tables)), rest.map((pr) => (pr.failed ? 1 : 0)));
}

const score = (fit, row) => 1 / (1 + Math.exp(-row.reduce((sum, v, i) => sum + v * fit.coefficients[i], fit.intercept)));

/** The candidate model: tables and coefficients from the whole window, with a time-split AUC from fitting the
 *  oldest 85% and scoring the newest 15%. */
export function candidateModel(prs, now) {
  const cut = Math.floor(prs.length * 0.85);
  const older = prs.slice(0, cut);
  const newer = prs.slice(cut);
  if (!newer.some((pr) => pr.failed) || !newer.some((pr) => !pr.failed)) {
    throw new Error("newest 15% holdout requires both failed and passed pull requests to report AUC");
  }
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

const canonicalDestination = (path) => {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return join(existsSync(parent) ? realpathSync(parent) : resolve(parent), basename(absolute));
};
const aliasesSameFile = (left, right) => canonicalDestination(left) === canonicalDestination(right)
  || (existsSync(left) && existsSync(right) && statSync(left).dev === statSync(right).dev && statSync(left).ino === statSync(right).ino);

/** Runs the refresh and returns the exit code: 0 written, 2 bad usage or insufficient history. */
export function runRefresh(argv, io = {}) {
  const value = (flag, fallback) => { const at = argv.indexOf(flag); return at === -1 ? fallback : argv[at + 1]; };
  const known = new Set(["--days", "--repo", "--out", "--write", "--checkout"]);
  const days = Number(value("--days", "90"));
  const bad = argv.find((arg, i) => arg.startsWith("--") ? !known.has(arg) : !["--days", "--repo", "--out", "--checkout"].includes(argv[i - 1]));
  const log = io.log ?? ((line) => console.log(line));
  if (bad !== undefined || !Number.isInteger(days) || days < 1) {
    log(`usage: node --import tsx scripts/ci-risk-history-refresh.mjs [--days <n>] [--repo owner/name] [--out <file>] [--write] [--checkout <dir>]${bad ? ` (unexpected ${bad})` : ""}`);
    return 2;
  }
  const checkout = value("--checkout", ".");
  const now = io.now ?? new Date();
  const runs = listWindowRuns(value("--repo", "craigoley/remudero"), days, now, io.gh);
  const prs = [];
  let skipped = 0;
  for (const pr of firstDecidingRuns(runs)) {
    const diff = headDiff(checkout, pr.sha, io.git);
    if (diff === undefined) skipped += 1; else prs.push(pullRequestFacts(pr, diff));
  }
  const fails = prs.filter((pr) => pr.failed).length;
  if (fails < 20 || prs.length - fails < 20) {
    log(`ci-risk-history-refresh: too few pull requests to fit (${fails} failed, ${prs.length - fails} passed, ${skipped} skipped)`);
    return 2;
  }
  const out = value("--out", join(checkout, CANDIDATE_MODEL_PATH));
  const live = join(checkout, LIVE_MODEL_PATH);
  if (aliasesSameFile(out, live)) {
    log(`ci-risk-history-refresh: candidate output must not resolve to the live model (${live})`);
    return 2;
  }
  let model;
  try {
    model = candidateModel(prs, now);
  } catch (error) {
    log(`ci-risk-history-refresh: cannot build candidate: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  writeFileSync(out, `${JSON.stringify(model, null, 1)}\n`);
  log(`ci-risk-history-refresh: ${model.version} from ${model.pullRequests} pull requests ${model.window.join("..")}`
    + ` (${skipped} skipped), time-split AUC ${model.timeSplitAuc}; candidate ${out}`);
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
