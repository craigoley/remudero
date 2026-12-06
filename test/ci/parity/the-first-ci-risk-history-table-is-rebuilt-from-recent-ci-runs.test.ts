import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { CI_RISK_MODEL } from "#src/lib/ci-risk-model.js";
import { scoreCiRisk } from "#src/lib/ci-risk.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// scripts/** sits outside tsconfig's include, so the real module is loaded through a runtime import.
type Run = { head_branch: string; head_sha: string; created_at: string; status: string; conclusion: string | null };
type FileLine = { path: string; added: number; deleted: number };
type Pr = { branch: string; sha: string; createdAt: string; failed: boolean; files: FileLine[] };
type Tables = { prior: number; paths: Record<string, number[]>; branches: Record<string, number[]> };
interface RefreshModule {
  firstDecidingRuns(runs: Run[]): Omit<Pr, "files">[];
  pullRequestFacts(pr: Omit<Pr, "files">, diff: string): Pr;
  historyTables(prs: Pr[]): Tables;
  featureRow(pr: Pr, tables: Tables): number[];
  fitL2Logistic(x: number[][], y: number[], c?: number): { coefficients: number[]; intercept: number };
  rocAuc(scores: number[], y: number[]): number;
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
const run = (branch: string, minute: number, conclusion: string | null, status = "completed"): Run =>
  ({ head_branch: branch, head_sha: `${branch}-${minute}`, created_at: `2026-12-05T00:${String(minute).padStart(2, "0")}:00Z`, status, conclusion });

test("W1-T16041 criterion 1: the history table counts each pull request's first non-cancelled CI run per path key and branch word", async () => {
  const m = await load();
  // The first run that passed or failed labels the branch; cancelled, timed-out and running runs are passed over.
  const firsts = m.firstDecidingRuns([run("run-a", 3, "success"), run("run-a", 1, "cancelled"), run("run-a", 2, "failure"),
    run("codex-b", 4, "timed_out"), run("codex-b", 5, "success"), run("plan-c", 6, null, "in_progress"), run("plan-d", 7, "cancelled")]);
  assert.deepEqual(firsts, [
    { branch: "run-a", sha: "run-a-2", createdAt: "2026-12-05T00:02:00Z", failed: true },
    { branch: "codex-b", sha: "codex-b-5", createdAt: "2026-12-05T00:05:00Z", failed: false },
  ]);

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
    status: "completed", conclusion: i % 2 === 0 && i % 3 === 0 ? "failure" : "success" }));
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
