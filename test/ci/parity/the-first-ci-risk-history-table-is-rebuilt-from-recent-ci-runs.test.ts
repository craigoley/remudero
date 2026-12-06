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
  head_repository?: { full_name: string } | null; pull_requests?: { number: number; head?: { ref: string } }[] };
type FileLine = { path: string; added: number; deleted: number };
type Pr = { branch: string; sha: string; createdAt: string; failed: boolean; files: FileLine[] };
type Tables = { prior: number; paths: Record<string, number[]>; branches: Record<string, number[]> };
type Resolve = (source: string, branch: string, createdAt: string) => number | symbol | undefined;
interface RefreshModule {
  AMBIGUOUS: symbol;
  firstDecidingRuns(runs: Run[], resolve?: Resolve, repo?: string): Omit<Pr, "files">[] & { ambiguous: number };
  pullRequestResolver(repo: string, gh?: (path: string) => unknown): Resolve;
  oneClassSlice(prs: Pr[]): string | undefined;
  finiteModel(model: { prior: number; intercept: number; timeSplitAuc: number; coefficients: number[] }): boolean;
  worktreeRoot(dir: string, git?: (checkout: string, args: string[]) => string): string;
  pullRequestFacts(pr: Omit<Pr, "files">, diff: string): Pr;
  historyTables(prs: Pr[]): Tables;
  featureRow(pr: Pr, tables: Tables): number[];
  fitL2Logistic(x: number[][], y: number[], c?: number): { coefficients: number[]; intercept: number };
  fitWindow(prs: Pr[]): { coefficients: number[]; intercept: number };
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
  assert.deepEqual([...firsts], [
    { branch: "run-a", sha: "run-a-2", createdAt: "2026-12-05T00:02:00Z", failed: true },
    { branch: "codex-b", sha: "codex-b-5", createdAt: "2026-12-05T00:05:00Z", failed: false },
  ]);

  // A pull request is its source repository and head branch, not the branch name alone: two forks' patch-1 heads
  // are two pull requests, a fork reusing patch-1 for a second pull request resolves to that second number, and a
  // number GitHub attached to the run splits a reused branch of this repository.
  const fork = (owner: string, minute: number, conclusion: string): Run =>
    ({ ...run("patch-1", minute, conclusion), head_repository: { full_name: `${owner}/remudero` }, pull_requests: [] });
  const own = (minute: number, conclusion: string, number: number): Run =>
    ({ ...run("feature", minute, conclusion), head_repository: { full_name: "o/r" }, pull_requests: [{ number, head: { ref: "feature" } }] });
  const resolved: string[] = [];
  const resolve = (source: string, branch: string, createdAt: string) => {
    resolved.push(`${source} ${branch}`);
    return source === "alice/remudero" ? (createdAt < "2026-12-05T00:11:00Z" ? 3 : 4) : undefined;
  };
  assert.deepEqual(m.firstDecidingRuns([fork("alice", 10, "failure"), fork("bob", 11, "success"), fork("alice", 12, "success"),
    fork("alice", 13, "failure"), own(14, "failure", 7), own(15, "success", 9), own(16, "failure", 7)], resolve, "o/r").map((pr) => pr.sha), [
    "patch-1-10", "patch-1-11", "patch-1-12", "feature-14", "feature-15",
  ]);
  assert.deepEqual([...new Set(resolved)], ["alice/remudero patch-1", "bob/remudero patch-1"], "only fork runs without an attached number are resolved");
  assert.equal(m.firstDecidingRuns([fork("alice", 10, "failure"), fork("bob", 11, "success")]).length, 2,
    "unresolved forks still split by source repository");
  const pullsAsked: string[] = [];
  const resolver = m.pullRequestResolver("o/r", (path) => {
    pullsAsked.push(path);
    return [{ number: 3, created_at: "2026-12-05T00:09:00Z", closed_at: "2026-12-05T00:11:00Z" }, { number: 4, created_at: "2026-12-05T00:11:30Z", closed_at: null }];
  });
  assert.deepEqual([resolver("alice/remudero", "patch-1", "2026-12-05T00:10:00Z"), resolver("alice/remudero", "patch-1", "2026-12-05T00:12:00Z"),
    resolver("alice/remudero", "patch-1", "2026-12-05T00:08:00Z")], [3, 4, undefined]);
  assert.deepEqual(pullsAsked, ["repos/o/r/pulls?state=all&head=alice:patch-1&per_page=100"], "one listing per source and branch");

  // One fork head open against two bases at once: GitHub names neither pull request on the run, so the run is
  // ambiguous, and every run of that head is dropped and counted rather than credited to the wrong pull request.
  // A pull request closed before a run is no longer open on it.
  const twoBases = m.pullRequestResolver("o/r", (path) => !path.includes("head=carol:") ? [] : [{ number: 5, created_at: "2026-12-05T00:01:00Z", closed_at: null },
    { number: 6, created_at: "2026-12-05T00:02:00Z", closed_at: null }, { number: 2, created_at: "2026-12-04T00:00:00Z", closed_at: "2026-12-04T01:00:00Z" }]);
  assert.equal(twoBases("carol/remudero", "patch-1", "2026-12-05T00:01:30Z"), 5);
  assert.equal(twoBases("carol/remudero", "patch-1", "2026-12-05T00:03:00Z"), m.AMBIGUOUS);
  assert.equal(twoBases("carol/remudero", "patch-1", "2026-12-04T02:00:00Z"), undefined, "a closed pull request is not open on a later run");
  const carol = (minute: number, conclusion: string): Run =>
    ({ ...run("patch-1", minute, conclusion), head_repository: { full_name: "carol/remudero" }, pull_requests: [] });
  const dropped = m.firstDecidingRuns([{ ...carol(1, "failure"), created_at: "2026-12-05T00:01:30Z" }, carol(3, "success"),
    fork("bob", 4, "success")], twoBases, "o/r");
  assert.deepEqual(dropped.map((pr) => pr.sha), ["patch-1-4"], "the ambiguous head's runs are all dropped; bob's head stays");
  assert.equal(dropped.ambiguous, 1);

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

  // fitWindow builds its tables from the oldest 70% only and fits the newest 30%. The path and branch failure
  // rates flip across the split, so a fit whose tables also counted the newest 30% lands elsewhere.
  const prs: Pr[] = Array.from({ length: 100 }, (_, i) => {
    const run = i % 2 === 0;
    const newer = i >= 70;
    const failed = run ? (newer ? i % 5 !== 0 : i % 10 === 0) : (newer ? i % 10 === 1 : i % 5 === 1);
    return m.pullRequestFacts({ branch: run ? `run-W1-T${i}-1` : `docs/p${i}`, sha: `s${i}`, createdAt: `2026-12-05T${String(i).padStart(4, "0")}`, failed },
      diffOf([{ path: run ? "src/lib/x.ts" : "docs/g.md", added: 1 + (i % 7), deleted: i % 3 }]));
  });
  const older = m.historyTables(prs.slice(0, 70));
  const whole = m.historyTables(prs);
  assert.notDeepEqual(older.branches, whole.branches, "the fixture's branch rates differ across the split");
  assert.notDeepEqual(older.paths, whole.paths, "the fixture's path rates differ across the split");
  const newest = prs.slice(70);
  const labels = newest.map((pr) => (pr.failed ? 1 : 0));
  const expected = m.fitL2Logistic(newest.map((pr) => m.featureRow(pr, older)), labels);
  const leaked = m.fitL2Logistic(newest.map((pr) => m.featureRow(pr, whole)), labels);
  const windowed = m.fitWindow(prs);
  windowed.coefficients.forEach((c, i) => assert.ok(Math.abs(c - expected.coefficients[i]!) < 1e-9, `coefficient ${i}: ${c} vs ${expected.coefficients[i]}`));
  assert.ok(Math.abs(windowed.intercept - expected.intercept) < 1e-9);
  assert.ok(leaked.coefficients.some((c, i) => Math.abs(c - windowed.coefficients[i]!) > 1e-3), "a fit on whole-window tables differs");

  // Every slice a fit or the AUC uses must hold both classes. After an outage (every run failing) and a recovery,
  // the newest 15% holds both, but the newest 30% of the oldest 85% (the time-split fit's slice) holds only failures.
  assert.equal(m.oneClassSlice(prs), undefined);
  const outage = prs.map((pr, i) => ({ ...pr, failed: i < 50 ? i % 3 === 0 : i < 85 ? true : i % 2 === 0 }));
  assert.match(m.oneClassSlice(outage) ?? "", /^the newest 30% of the oldest 85% the time-split fit uses \(26 pull requests\) holds only failures$/);
  assert.match(m.oneClassSlice(prs.map((pr, i) => ({ ...pr, failed: i < 70 ? i % 2 === 0 : false }))) ?? "", /^the newest 30% the model is fitted on .* holds only passes$/);
  assert.match(m.oneClassSlice(prs.map((pr, i) => ({ ...pr, failed: i < 85 ? i % 2 === 0 : true }))) ?? "", /^the newest 15% the time-split AUC scores \(15 pull requests\) holds only failures$/);
  const finite = { prior: 0.2, intercept: 0.1, timeSplitAuc: 0.7, coefficients: [1, 2] };
  assert.equal(m.finiteModel(finite), true);
  assert.equal(m.finiteModel({ ...finite, intercept: Number.NaN }), false);
  assert.equal(m.finiteModel({ ...finite, coefficients: [1, Number.POSITIVE_INFINITY] }), false);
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
  assert.match(lines[0]!, /from 120 pull requests 2026-12-04\.\.2026-12-05 \(0 skipped, 0 ambiguous fork heads dropped\), time-split AUC/);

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
  assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--out"], { log: () => {} }), 2, "--out needs a value");

  // Every fork's head is named patch-1: the refresh still sees 120 pull requests, resolving each through the pulls API.
  const forkAsked: string[] = [];
  const forkRuns = runs.map((r, i) => ({ ...r, head_branch: "patch-1", head_repository: { full_name: `u${i}/remudero` }, pull_requests: [] }));
  const forkGh = (path: string) => {
    forkAsked.push(path);
    return path.includes("/pulls?") ? [] : { workflow_runs: forkRuns.filter((r) => path.includes(`created=${r.created_at.slice(0, 10)}`)) };
  };
  const forkOut = join(root, "forks.json");
  assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--repo", "o/r", "--out", forkOut], { gh: forkGh, git, now, log: () => {} }), 0);
  assert.equal(JSON.parse(readFileSync(forkOut, "utf8")).pullRequests, 120);
  assert.ok(forkAsked.includes("repos/o/r/pulls?state=all&head=u0:patch-1&per_page=100"));

  // A candidate destination that lands on the live model is refused before anything is listed or written, with or
  // without --write: a symlink, a hard link, a symlinked folder, a dotted spelling, and a link to a live file not yet there.
  const liveBefore = readFileSync(livePath, "utf8");
  symlinkSync(livePath, join(root, "soft.json"));
  linkSync(livePath, join(root, "hard.json"));
  symlinkSync(join(root, "src", "lib"), join(root, "libdir"));
  const fresh = join(root, "fresh");
  mkdirSync(join(fresh, "src", "lib"), { recursive: true });
  symlinkSync(join(fresh, m.LIVE_MODEL_PATH), join(fresh, "dangling.json"));
  for (const [checkout, out] of [[root, join(root, "soft.json")], [root, join(root, "hard.json")], [root, join(root, "libdir", "ci-risk-model.json")],
    [root, `${root}/src/lib/../lib/ci-risk-model.json`], [fresh, join(fresh, "dangling.json")]] as const) {
    for (const extra of [[], ["--write"]]) {
      const refused: string[] = [];
      const listed: string[] = [];
      assert.equal(m.runRefresh(["--days", "1", "--checkout", checkout, "--repo", "o/r", "--out", out, ...extra],
        { gh: (path) => { listed.push(path); return gh(path); }, git, now, log: (l) => refused.push(l) }), 2, `${out} ${extra.join(" ")}`);
      assert.match(refused[0]!, /--out .* resolves to the live model/);
      assert.deepEqual(listed, [], "refused before any listing");
    }
  }
  // From a subfolder of the checkout, the live model is still the worktree root's: git names the root, so a
  // destination climbing out of scripts/ onto the live file is refused too.
  mkdirSync(join(root, "scripts"));
  const rootGit = (checkout: string, args: string[]) => (args[0] === "rev-parse" ? `${root}\n` : git(checkout, args));
  const climbed: string[] = [];
  assert.equal(m.runRefresh(["--days", "1", "--checkout", join(root, "scripts"), "--repo", "o/r", "--out", `${join(root, "scripts")}/../src/lib/ci-risk-model.json`],
    { gh, git: rootGit, now, log: (l) => climbed.push(l) }), 2);
  assert.match(climbed[0]!, /resolves to the live model/);
  assert.equal(readFileSync(livePath, "utf8"), liveBefore, "the live model is untouched by every refused destination");
  assert.equal(existsSync(join(fresh, m.LIVE_MODEL_PATH)), false, "no live model is created through a dangling link");

  // Enough of each class overall, but the newest 15% only passed: no AUC is possible, so nothing is written.
  // (oneClassSlice's other slices are pinned in criterion 2.)
  const late = runs.map((r, i) => ({ ...r, conclusion: i < 100 && i % 4 === 0 ? "failure" : "success" }));
  const lateOut = join(root, "late.json");
  const lateLines: string[] = [];
  assert.equal(m.runRefresh(["--days", "1", "--checkout", root, "--repo", "o/r", "--out", lateOut],
    { gh: (path) => ({ workflow_runs: late.filter((r) => path.includes(`created=${r.created_at.slice(0, 10)}`)) }), git, now, log: (l) => lateLines.push(l) }), 2);
  assert.match(lateLines[0]!, /the newest 15% the time-split AUC scores \(18 pull requests\) holds only passes; this window cannot be fitted and measured \(25 failed, 95 passed\)/);
  assert.equal(existsSync(lateOut), false);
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
  // The real worktree-root reader names the checkout from a subfolder, and takes a folder outside any checkout as given.
  mkdirSync(join(repo, "scripts"));
  assert.equal(m.worktreeRoot(join(repo, "scripts")), git("rev-parse", "--show-toplevel"));
  const outside = ownedFixtureDir(t, "ci-risk-refresh-outside").dir;
  assert.equal(m.worktreeRoot(outside, () => { throw new Error("not a git repository"); }), outside);
});
