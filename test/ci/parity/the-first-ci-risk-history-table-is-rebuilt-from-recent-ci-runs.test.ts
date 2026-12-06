import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { CI_RISK_MODEL } from "#src/lib/ci-risk-model.js";
import { scoreCiRisk } from "#src/lib/ci-risk.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// scripts/** sits outside tsconfig's include, so the real module is loaded through a runtime import.
type Run = { head_branch: string; head_sha: string; created_at: string; status: string; conclusion: string | null;
  pull_requests?: { number: number; base?: { repo: { url: string } } }[]; head_repository?: { full_name: string } };
type Pull = { number: number; created_at: string; head: { ref: string; sha: string; repo: { full_name: string } | null } };
type RunOptions = { repo?: string; pulls?: Pull[] };
type FileLine = { path: string; added: number; deleted: number };
type Pr = { branch: string; sha: string; createdAt: string; failed: boolean; files: FileLine[]; prNumber?: number };
type Tables = { prior: number; paths: Record<string, number[]>; branches: Record<string, number[]> };
interface RefreshModule {
  firstDecidingRuns(runs: Run[], options?: RunOptions): (Omit<Pr, "files"> & { prNumber: number })[];
  runPullRequestNumbers(run: Run, options?: RunOptions): number[];
  unmatchedRuns(runs: Run[], options?: RunOptions): Run[];
  listPullRequests(repo: string, since: string, gh?: (path: string) => unknown): Pull[];
  pullRequestFacts(pr: Omit<Pr, "files">, diff: string): Pr;
  historyTables(prs: Pr[]): Tables;
  featureRow(pr: Pr, tables: Tables): number[];
  fitL2Logistic(x: number[][], y: number[], c?: number): { coefficients: number[]; intercept: number };
  rocAuc(scores: number[], y: number[]): number;
  fitWindow(prs: Pr[]): { coefficients: number[]; intercept: number };
  candidateModel(prs: Pr[], now: Date): Record<string, unknown>;
  ghApiJson(path: string, bin?: string): unknown;
  gitOut(checkout: string, args: string[]): string;
  headDiff(checkout: string, sha: string, git?: (checkout: string, args: string[]) => string): string | undefined;
  runRefresh(argv: string[], io?: { gh?: (path: string) => unknown; git?: (checkout: string, args: string[]) => string; now?: Date; log?: (line: string) => void }): number;
  readLiveModel(checkout?: string): Record<string, unknown>;
  CANDIDATE_MODEL_PATH: string;
  LIVE_MODEL_PATH: string;
}
const load = async () => await import(pathToFileURL(join(REPO_ROOT, "scripts", "ci-risk-history-refresh.mjs")).href) as RefreshModule;

const diffOf = (files: FileLine[]) => files.map(({ path, added, deleted }) => [
  `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,${deleted} +1,${added} @@`,
  ...Array.from({ length: deleted }, (_, i) => `-old ${i}`), ...Array.from({ length: added }, (_, i) => `+new ${i}`),
].join("\n")).join("\n");
const branchNumbers = new Map<string, number>();
let nextPrNumber = 1;
const run = (branch: string, minute: number, conclusion: string | null, status = "completed", prNumber?: number): Run => {
  if (prNumber === undefined && !branchNumbers.has(branch)) branchNumbers.set(branch, nextPrNumber++);
  return { head_branch: branch, head_sha: `${branch}-${minute}`, created_at: `2026-12-05T00:${String(minute).padStart(2, "0")}:00Z`, status, conclusion,
    pull_requests: [{ number: prNumber ?? branchNumbers.get(branch)! }] };
};

test("W1-T16041 criterion 1: the history table counts each pull request's first non-cancelled CI run per path key and branch word", async () => {
  const m = await load();
  // The first run that passed or failed labels the PR; cancelled, timed-out and running runs are passed over.
  const firsts = m.firstDecidingRuns([run("run-a", 3, "success"), run("run-a", 1, "cancelled"), run("run-a", 2, "failure"),
    run("codex-b", 4, "timed_out"), run("codex-b", 5, "success"), run("plan-c", 6, null, "in_progress"), run("plan-d", 7, "cancelled")]);
  assert.deepEqual(firsts, [
    { prNumber: 1, branch: "run-a", sha: "run-a-2", createdAt: "2026-12-05T00:02:00Z", failed: true },
    { prNumber: 2, branch: "codex-b", sha: "codex-b-5", createdAt: "2026-12-05T00:05:00Z", failed: false },
  ]);

  // Five forks can all use patch-1; they remain five PRs and contribute five failures to the shared key.
  const forkRuns = Array.from({ length: 5 }, (_, i) => run("patch-1", 10 + i, "failure", "completed", 100 + i));
  const forkPrs = m.firstDecidingRuns(forkRuns).map((pr) => m.pullRequestFacts(pr, diffOf([{ path: "src/shared/a.ts", added: 1, deleted: 0 }])));
  assert.equal(forkPrs.length, 5);
  assert.deepEqual(m.historyTables(forkPrs).paths, { "src/shared": [5, 5] });
  assert.deepEqual(m.historyTables(forkPrs).branches, { patch: [5, 5] });

  // GitHub leaves pull_requests EMPTY on a fork's runs. Five forks each open a PR from the default patch-1 branch:
  // they stay five PRs, each labelled by its own first deciding run (ann's cancelled and bob's timed-out runs are
  // passed over, later reruns ignored), so the shared path and branch rows read [1, 5] rather than collapsing.
  const forkPulls: Pull[] = ["ann", "bob", "cy", "di", "ed"].map((owner, i) => ({ number: 200 + i, created_at: `2026-12-05T01:0${i}:00Z`,
    head: { ref: "patch-1", sha: `${owner}-tip`, repo: { full_name: `${owner}/remudero` } } }));
  const forkRun = (owner: string, minute: number, conclusion: string): Run => ({ head_branch: "patch-1", head_sha: `${owner}-${minute}`,
    created_at: `2026-12-05T01:${minute}:00Z`, status: "completed", conclusion, pull_requests: [], head_repository: { full_name: `${owner}/remudero` } });
  const realForkRuns = [forkRun("ann", 10, "cancelled"), forkRun("ann", 11, "failure"), forkRun("bob", 12, "timed_out"),
    forkRun("bob", 13, "success"), forkRun("cy", 14, "success"), forkRun("di", 15, "success"), forkRun("ed", 16, "success"),
    forkRun("ann", 30, "success"), forkRun("bob", 31, "failure")];
  const forkFirsts = m.firstDecidingRuns(realForkRuns, { repo: "craigoley/remudero", pulls: forkPulls });
  assert.deepEqual(forkFirsts.map((pr) => [pr.prNumber, pr.sha, pr.failed]),
    [[200, "ann-11", true], [201, "bob-13", false], [202, "cy-14", false], [203, "di-15", false], [204, "ed-16", false]]);
  const patchPrs = forkFirsts.map((pr) => m.pullRequestFacts(pr, diffOf([{ path: "src/shared/a.ts", added: 1, deleted: 0 }])));
  assert.deepEqual(m.historyTables(patchPrs).paths, { "src/shared": [1, 5] });
  assert.deepEqual(m.historyTables(patchPrs).branches, { patch: [1, 5] });

  // The same fork reusing patch-1 for a later PR, a run listing only a fork's own PR, and an exact head sha.
  const reopened: Pull = { number: 205, created_at: "2026-12-05T01:20:00Z", head: { ref: "patch-1", sha: "ann-later", repo: { full_name: "ann/remudero" } } };
  const options = { repo: "craigoley/remudero", pulls: [...forkPulls, reopened] };
  assert.deepEqual(m.runPullRequestNumbers(forkRun("ann", 11, "failure"), options), [200]);
  assert.deepEqual(m.runPullRequestNumbers(forkRun("ann", 30, "success"), options), [205], "a later PR from the same fork branch is its own PR");
  assert.deepEqual(m.runPullRequestNumbers({ ...forkRun("cy", 40, "success"),
    pull_requests: [{ number: 9, base: { repo: { url: "https://api.github.com/repos/cy/remudero" } } }] }, options), [202], "a fork's own PR number is not this repository's");
  assert.deepEqual(m.runPullRequestNumbers({ ...forkRun("zed", 40, "success"), head_sha: "ann-later" }, options), [205], "an exact head sha matches");
  assert.equal(m.unmatchedRuns([forkRun("zed", 41, "failure"), forkRun("zed", 42, "cancelled")], options).length, 1);

  // The refresh lists the repository's PRs when a fork run needs one, and labels the five forks as above.
  const forkLog: string[] = [];
  const asked: string[] = [];
  const forkGh = (path: string) => { asked.push(path); return path.includes("/pulls?") ? forkPulls
    : { workflow_runs: path.includes("created=2026-12-05&per_page=100&page=1") ? realForkRuns : [] }; };
  assert.equal(m.runRefresh(["--days", "1", "--repo", "craigoley/remudero"],
    { gh: forkGh, git: () => "", now: new Date("2026-12-05T12:00:00Z"), log: (line) => forkLog.push(line) }), 2);
  assert.match(forkLog[0]!, /too few pull requests to fit \(1 failed, 4 passed, 0 skipped\)/);
  assert.equal(asked.at(-1), "repos/craigoley/remudero/pulls?state=all&sort=created&direction=desc&per_page=100&page=1");
  const pages: string[] = [];
  const listed = m.listPullRequests("o/r", "2026-11-01T00:00:00Z", (path) => { pages.push(path);
    return pages.length === 1 ? Array.from({ length: 100 }, (_, i) => ({ number: i, created_at: "2026-12-01T00:00:00Z" }))
      : [{ number: 100, created_at: "2026-10-01T00:00:00Z" }]; });
  assert.deepEqual([listed.length, pages.length], [101, 2], "a full page asks for the next one");

  // Six run- pull requests touch src/lib (two fail, one touching it twice counts once); four docs ones pass.
  const prs: Pr[] = [
    ...Array.from({ length: 6 }, (_, i) => m.pullRequestFacts({ branch: `run-W1-T${i}-1`, sha: `s${i}`, createdAt: `2026-12-0${i + 1}`, failed: i < 2 },
      diffOf([{ path: "src/lib/a.ts", added: 2, deleted: 1 }, { path: "src/lib/b.ts", added: 1, deleted: 0 }]))),
    ...Array.from({ length: 4 }, (_, i) => m.pullRequestFacts({ branch: `docs/x${i}`, sha: `d${i}`, createdAt: `2026-12-1${i}`, failed: false },
      diffOf([{ path: "docs/guide.md", added: 1, deleted: 1 }]))),
  ];
  const tables = m.historyTables(prs);
  assert.deepEqual(tables.paths, { "src/lib": [2, 6] }, "docs/guide.md has four pull requests, under the floor of five");
  assert.deepEqual(tables.branches, { run: [2, 6] });
  assert.equal(tables.prior, 0.2);

  // Against the live table, the script's inputs equal the ones the daemon scores with.
  const live = { prior: CI_RISK_MODEL.prior, paths: CI_RISK_MODEL.paths as Record<string, number[]>, branches: CI_RISK_MODEL.branches as Record<string, number[]> };
  const diff = diffOf([{ path: "src/lib/review.ts", added: 40, deleted: 12 }, { path: "test/review/x.test.ts", added: 9, deleted: 0 }]);
  const row = m.featureRow(m.pullRequestFacts({ branch: "run-W1-T1-1", sha: "x", createdAt: "t", failed: false }, diff), live);
  const daemon = scoreCiRisk(diff, "run-W1-T1-1").features;
  assert.deepEqual(row, [Math.log1p(daemon.addedLines), Math.log1p(daemon.deletedLines), Math.log1p(daemon.files),
    daemon.maxPathRate, daemon.meanPathRate, daemon.branchRate, daemon.testShare]);
  assert.deepEqual(m.featureRow(m.pullRequestFacts({ branch: "zzz", sha: "x", createdAt: "t", failed: false }, ""), live).slice(3, 6),
    [CI_RISK_MODEL.prior, CI_RISK_MODEL.prior, CI_RISK_MODEL.prior], "an empty diff and an unknown branch read the prior");
});

test("W1-T16041 criterion 2: the fitter matches the reference L2 logistic fit on a fixed synthetic set", async () => {
  const m = await load();
  const x = Array.from({ length: 60 }, (_, i) => Array.from({ length: 7 }, (_, j) => ((i * (j + 3) * 7919) % 101) / 100));
  const y = Array.from({ length: 60 }, (_, i) => ((i * 13) % 7 < 3 ? 1 : 0));
  // scikit-learn 1.9.1 LogisticRegression(C=1.0, tol=1e-12, max_iter=100000) on the same set.
  const reference = [-0.16974621412949958, -0.08561787620267201, -0.13885252192556882, -0.680682985491633, 0.16380075391665383,
    0.002479292348908563, -0.09501346294355627];
  const fit = m.fitL2Logistic(x, y);
  fit.coefficients.forEach((c, i) => assert.ok(Math.abs(c - reference[i]!) < 1e-4, `coefficient ${i}: ${c} vs ${reference[i]}`));
  assert.ok(Math.abs(fit.intercept - 0.15784828181405045) < 1e-4);
  // The labels move the fit: an intercept-only fitter would not match after a shuffle either.
  const shuffled = m.fitL2Logistic(x, y.map((_, i) => y[(i * 7) % 60]!));
  assert.ok(shuffled.coefficients.some((c, i) => Math.abs(c - fit.coefficients[i]!) > 1e-2));
  assert.equal(m.rocAuc([0.1, 0.9, 0.5, 0.5], [0, 1, 1, 0]), 0.875);
  assert.throws(() => m.fitL2Logistic([[0], [1]], [0, 0]), /requires both failed and passed/, "one class has no finite intercept");

  // The window fit, from RAW per-run rows handed over newest first: 100 pull requests an hour apart, each with a
  // cancelled run before its deciding one. Even heads are run- branches on src/lib; odd heads are docs branches
  // whose path moves from docs/ to src/cli at the 70% split, so the oldest-70% tables differ from the window's.
  const rawPrs = (failed: (i: number) => boolean) => {
    const at = (i: number, s: number) => new Date(Date.UTC(2026, 10, 1) + i * 3_600_000 + s * 60_000).toISOString();
    const runs: Run[] = Array.from({ length: 100 }, (_, i) => [0, 1].map((s) => ({ head_branch: i % 2 === 0 ? `run-W1-T${i}-1` : `docs/p${i}`,
      head_sha: `h${i}-${s}`, created_at: at(i, s), status: "completed", conclusion: s === 0 ? "cancelled" : failed(i) ? "failure" : "success",
      pull_requests: [{ number: i + 1 }] }))).flat().reverse();
    return m.firstDecidingRuns(runs).map((pr) => {
      const i = pr.prNumber - 1;
      const path = i % 2 === 0 ? "src/lib/a.ts" : i < 70 ? "docs/a.md" : "src/cli/b.ts";
      return m.pullRequestFacts(pr, diffOf([{ path, added: 1 + (i % 5), deleted: i % 4 }]));
    });
  };
  const valid = rawPrs((i) => i % 3 === 0);
  assert.deepEqual(valid.slice(0, 2).map((pr) => pr.sha), ["h0-1", "h1-1"], "each pull request is labelled by its deciding run");
  const tables70 = m.historyTables(valid.slice(0, 70));
  assert.equal(tables70.paths["src/cli"], undefined);
  assert.deepEqual(m.historyTables(valid).paths["src/cli"], [5, 15]);
  const newest = valid.slice(70);
  const expected = m.fitL2Logistic(newest.map((pr) => m.featureRow(pr, tables70)), newest.map((pr) => Number(pr.failed)));
  assert.deepEqual(m.fitWindow([...valid].reverse()), expected, "the newest 30% by time is fitted on the oldest 70%'s tables");
  const leaked = m.fitL2Logistic(newest.map((pr) => m.featureRow(pr, m.historyTables(valid))), newest.map((pr) => Number(pr.failed)));
  assert.notDeepEqual(expected.coefficients, leaked.coefficients, "the split moves the fit");
  const now = new Date("2026-12-31T00:00:00Z");
  assert.deepEqual(m.candidateModel([...valid].reverse(), now), m.candidateModel(valid, now));

  // After a fix, CI stops failing: 24 failures among 100 clear the window's minimum, all in the oldest 70%. The fit
  // slice is refused, as is one holding 3 failures, short of the per-class minimum of five.
  const fixedLate = rawPrs((i) => i < 70 && i % 3 === 0);
  assert.equal(fixedLate.filter((pr) => pr.failed).length, 24);
  assert.throws(() => m.fitWindow(fixedLate), /newest 30% fit slice needs at least 5 failed and 5 passed pull requests \(0 failed, 30 passed\)/);
  assert.throws(() => m.fitWindow(rawPrs((i) => i < 80 && i % 3 === 0)), /fit slice needs at least 5 failed .* \(3 failed, 27 passed\)/);
  assert.throws(() => m.candidateModel(fixedLate, now), /newest 15% holdout requires both failed and passed/);
});

test("W1-T16041 criterion 3: the refresh writes a dated candidate and leaves the live model file alone without --write", async (t) => {
  const m = await load();
  const root = ownedFixtureDir(t, "ci-risk-refresh").dir;
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  const livePath = join(root, m.LIVE_MODEL_PATH);
  writeFileSync(livePath, "{\"version\":\"live\"}\n");
  // 120 pull requests over two days: run- heads touching src/lib fail one time in three, docs heads always pass.
  const runs: Run[] = Array.from({ length: 120 }, (_, i) => ({ head_branch: i % 2 === 0 ? `run-W1-T${i}-1` : `docs/p${i}`,
    head_sha: `sha${i}`, created_at: `2026-12-0${i < 60 ? 4 : 5}T${String(Math.floor((i % 60) / 6)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`,
    status: "completed", conclusion: i % 2 === 0 && i % 3 === 0 ? "failure" : "success", pull_requests: [{ number: i + 1 }] }));
  const asked: string[] = [];
  const gh = (path: string) => { asked.push(path); return { workflow_runs: runs.filter((r) => path.includes(`created=${r.created_at.slice(0, 10)}`)) }; };
  const git = (_checkout: string, args: string[]) => {
    if (args[0] !== "diff") return "";
    const i = Number(args[1]!.split("sha")[1]);
    return i % 2 === 0 ? diffOf([{ path: "src/lib/x.ts", added: 1 + (i % 7), deleted: 1 }]) : diffOf([{ path: "docs/g.md", added: 1, deleted: 0 }]);
  };
  const lines: string[] = [];
  const now = new Date("2026-12-05T12:00:00Z");
  assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--repo", "o/r"], { gh, git, now, log: (line) => lines.push(line) }), 0);
  assert.deepEqual(asked, ["2026-12-04", "2026-12-05"].map((day) => `repos/o/r/actions/workflows/ci.yml/runs?event=pull_request&created=${day}&per_page=100&page=1`));
  const candidate = JSON.parse(readFileSync(join(root, m.CANDIDATE_MODEL_PATH), "utf8"));
  assert.equal(candidate.version, "ci-risk-history-v1-2026-12-05");
  assert.deepEqual(candidate.window, ["2026-12-04", "2026-12-05"]);
  assert.equal(candidate.pullRequests, 120);
  assert.equal(typeof candidate.timeSplitAuc, "number");
  assert.equal(candidate.coefficients.length, 7);
  assert.deepEqual(Object.keys(candidate.branches), ["docs", "run"]);
  assert.equal(readFileSync(livePath, "utf8"), "{\"version\":\"live\"}\n", "the live model is untouched without --write");
  assert.match(lines[0]!, /from 120 pull requests 2026-12-04\.\.2026-12-05 \(0 skipped\), time-split AUC/);

  // --write replaces the live file with the model fields only.
  assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--repo", "o/r", "--write"], { gh, git, now, log: () => {} }), 0);
  const written = m.readLiveModel(root);
  assert.deepEqual(Object.keys(written), ["version", "prior", "smoothing", "intercept", "coefficients", "paths", "branches"]);

  // --out cannot alias the live model, even without --write or through an absolute path.
  writeFileSync(livePath, "{\"version\":\"live\"}\n");
  const rejected: string[] = [];
  assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--repo", "o/r", "--out", livePath], { gh, git, now, log: (line) => rejected.push(line) }), 2);
  assert.match(rejected[0]!, /candidate output must not resolve to the live model/);
  assert.equal(readFileSync(livePath, "utf8"), "{\"version\":\"live\"}\n", "an output alias cannot replace the live model");
  for (const [name, makeAlias] of [["symlink", symlinkSync], ["hard link", linkSync]] as const) {
    const alias = join(root, `${name.replace(" ", "-")}-live.json`);
    makeAlias(livePath, alias);
    const aliasLog: string[] = [];
    assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--repo", "o/r", "--out", alias],
      { gh, git, now, log: (line) => aliasLog.push(line) }), 2, `${name} destination is refused`);
    assert.match(aliasLog[0]!, /candidate output must not resolve to the live model/);
    assert.equal(readFileSync(livePath, "utf8"), "{\"version\":\"live\"}\n");
  }

  // `--out src/lib/ci-risk-model.json` and no --write, run from a directory holding a live model, whether the checkout
  // is that directory or another one: refused, and that live model is unchanged.
  const cwdRoot = ownedFixtureDir(t, "ci-risk-refresh-cwd").dir;
  mkdirSync(join(cwdRoot, "src", "lib"), { recursive: true });
  const cwdLive = join(cwdRoot, m.LIVE_MODEL_PATH);
  writeFileSync(cwdLive, "{\"version\":\"cwd-live\"}\n");
  const startedIn = process.cwd();
  try {
    process.chdir(cwdRoot);
    for (const checkout of [["--checkout", root], []]) {
      const refused: string[] = [];
      assert.equal(m.runRefresh(["--days", "1", "--repo", "o/r", ...checkout, "--out", m.LIVE_MODEL_PATH],
        { gh, git, now, log: (line) => refused.push(line) }), 2, `relative --out with ${checkout.join(" ") || "the default checkout"} is refused`);
      assert.match(refused[0]!, /candidate output must not resolve to the live model/);
      assert.equal(readFileSync(cwdLive, "utf8"), "{\"version\":\"cwd-live\"}\n", "a relative --out cannot replace the live model");
    }
  } finally {
    process.chdir(startedIn);
  }
  // Nor can it name the live model this script's own repository serves, whichever checkout it reads.
  const repoLive = join(REPO_ROOT, m.LIVE_MODEL_PATH);
  const repoLiveBefore = readFileSync(repoLive);
  let repoLiveAfter = repoLiveBefore;
  let repoStatus = -1;
  try {
    repoStatus = m.runRefresh(["--days", "1", "--checkout", root, "--repo", "o/r", "--out", repoLive], { gh, git, now, log: () => {} });
    repoLiveAfter = readFileSync(repoLive);
  } finally {
    if (!readFileSync(repoLive).equals(repoLiveBefore)) writeFileSync(repoLive, repoLiveBefore);
  }
  assert.equal(repoStatus, 2);
  assert.ok(repoLiveAfter.equals(repoLiveBefore), "the repository's live model is unchanged without --write");

  // A sufficiently large window still cannot publish a null AUC when its newest 15% is all passes.
  const noHoldoutFailures = runs.map((r, i) => ({ ...r, conclusion: i >= 102 ? "success" : i >= 80 && i < 92 ? "failure" : i >= 15 && i < 41 ? "failure" : "success" }));
  const holdoutLogs: string[] = [];
  const holdoutOut = join(root, "holdout.json");
  const holdoutGh = (path: string) => ({ workflow_runs: noHoldoutFailures.filter((r) => path.includes(`created=${r.created_at.slice(0, 10)}`)) });
  assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--repo", "o/r", "--out", holdoutOut],
    { gh: holdoutGh, git, now, log: (line) => holdoutLogs.push(line) }), 2);
  assert.match(holdoutLogs[0]!, /newest 15% holdout requires both failed and passed pull requests to report AUC/);
  assert.equal(existsSync(holdoutOut), false, "a holdout without both classes writes no candidate");

  // Too few failures, bad arguments: nothing is written.
  const quiet: string[] = [];
  const out = join(root, "none.json");
  assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--out", out], { gh: () => ({ workflow_runs: [] }), git, now, log: (l) => quiet.push(l) }), 2);
  assert.match(quiet[0]!, /too few pull requests to fit \(0 failed, 0 passed, 0 skipped\)/);
  assert.equal(existsSync(out), false);
  assert.equal(m.runRefresh(["--bogus"], { log: () => {} }), 2);
  assert.equal(m.runRefresh(["--days", "0"], { log: () => {} }), 2);
});

test("W1-T16041 the real git reader diffs exactly the run's head and skips a sha GitHub no longer serves", async (t) => {
  const m = await load();
  const fixture = gitRepo({ scope: t, kind: "ci-risk-refresh-git" });
  const repo = fixture.dir;
  const git = (...args: string[]) => fixture.git(...args);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  fixture.addRemote("origin", join(repo, "missing-remote"));
  git("checkout", "-qb", "feature");
  writeFileSync(join(repo, "b.txt"), "b\n");
  git("add", "."); git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  assert.match(m.headDiff(repo, head) ?? "", /^diff --git a\/b\.txt b\/b\.txt/);
  assert.equal(m.headDiff(repo, "0".repeat(40)), undefined, "an unfetchable sha is skipped");
  assert.match(m.gitOut(repo, ["rev-parse", "HEAD"]), new RegExp(head));
  assert.throws(() => m.ghApiJson("rate_limit", join(repo, "no-such-binary")), /ENOENT/);
});
