import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CI_RISK_MODEL } from "#src/lib/ci-risk-model.js";
import { CI_RISK_SCORED_STEP, ciRiskScoredRow, scoreCiRisk } from "#src/lib/ci-risk.js";
import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function diffOf(files: Array<{ path: string; added: number; deleted: number }>): string {
  return files.map(({ path, added, deleted }) => [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,${deleted} +1,${added} @@`,
    ...Array.from({ length: deleted }, (_, i) => `-old ${i}`), ...Array.from({ length: added }, (_, i) => `+new ${i}`),
  ].join("\n")).join("\n");
}
const CODE_DIFF = diffOf([{ path: "src/lib/review.ts", added: 40, deleted: 12 }, { path: "test/review/x.test.ts", added: 9, deleted: 0 }]);
const DOCS_DIFF = diffOf([{ path: "docs/triage.md", added: 3, deleted: 1 }]);
const NEW_DIFF = diffOf([{ path: "nowhere/new.ts", added: 3, deleted: 1 }]);

test("W1-T16022 criterion 1: the first-CI risk score equals the offline reference model and an unknown path or branch reads the prior", () => {
  // Reference values computed by the offline fitting script from the same table and coefficients.
  assert.ok(Math.abs(scoreCiRisk(CODE_DIFF, "run-W1-T1-1").score - 0.184623605658075) < 1e-9);
  assert.ok(Math.abs(scoreCiRisk(DOCS_DIFF, "docs/x").score - 0.06204669181579032) < 1e-9);
  const unknown = scoreCiRisk(NEW_DIFF, "zzz-x");
  assert.ok(Math.abs(unknown.score - 0.09568861873150399) < 1e-9);
  assert.deepEqual(unknown.unknownPaths, ["nowhere/new.ts"]);
  assert.equal(unknown.unknownBranch, true);
  assert.equal(unknown.features.maxPathRate, CI_RISK_MODEL.prior);
  assert.equal(unknown.features.branchRate, CI_RISK_MODEL.prior);
  const absent = scoreCiRisk(CODE_DIFF, undefined);
  assert.equal(absent.unknownBranch, true);
  assert.equal(absent.features.branchRate, CI_RISK_MODEL.prior);
  const known = scoreCiRisk(CODE_DIFF, "run-W1-T1-1");
  assert.deepEqual(known.unknownPaths, []);
  assert.equal(known.unknownBranch, false);
  assert.deepEqual({ ...known.features, maxPathRate: 0, meanPathRate: 0, branchRate: 0 },
    { addedLines: 49, deletedLines: 12, files: 2, maxPathRate: 0, meanPathRate: 0, branchRate: 0, testShare: 0.5 });
  const empty = scoreCiRisk("", "run-x");
  assert.equal(empty.features.files, 0);
  assert.equal(empty.features.maxPathRate, CI_RISK_MODEL.prior);
  assert.ok(empty.score > 0 && empty.score < 1);
});

const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const reviewHost: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: unexpected,
  ledgeredNonDispatchSpawn: unexpected,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: () => HEAD,
  readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: unexpected } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: () => 60_000,
  reviewSubjectGit: unexpected,
};

test("W1-T16022 criterion 2: a review records one ci_risk.scored row for the head it fetched, and no source file but its writer reads the step", async (t) => {
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "/commits/", stdout: '{"statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify({ number: 7, html_url: "https://github.com/acme/remudero/pull/7", updated_at: "t", body: "", head: { ref: "b", sha: HEAD } }) },
    { when: "headRefOid", stdout: JSON.stringify({ headRefOid: HEAD }) },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "pr diff", stdout: CODE_DIFF },
    { when: "api ", stdout: "{}" },
  ]);
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; rmSync(shim.dir, { recursive: true, force: true }); });
  const root = ownedFixtureDir(t, "ci-risk-review").dir;
  writeFileSync(join(root, "settings.json"), "{}");
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const prUrl = "https://github.com/acme/remudero/pull/7";
  await runReview(reviewHost, {
    owner: "acme", repo: "remudero", prUrl, headRefName: "run-W1-T1-1",
    task: { id: "W1-T16022", title: "fixture review", acceptance: [{ claim: "the risk module exists", proof: "grep: W1-T16022 in src/lib/ci-risk.ts" }] },
    report: "fixture report", reviewInputBody: "body", settingsFile: join(root, "settings.json"),
    config: { claudeBin: "/bin/true", root } as never,
    log: (step: string, extra: Record<string, unknown> = {}) => { rows.push({ step, extra }); },
    say: () => {}, account: (r: never) => r, spawnReviewer: false, disarm: () => {},
    headCheckoutDir: REPO_ROOT, ledgerPath: join(root, "ledger.ndjson"), runId: "W1-T16022-REVIEW",
  } as never);
  const scored = rows.filter((row) => row.step === CI_RISK_SCORED_STEP);
  assert.equal(scored.length, 1, "one score row per review of a head");
  assert.deepEqual(scored[0]!.extra, ciRiskScoredRow({ prUrl, headSha: HEAD, diff: CODE_DIFF, headRefName: "run-W1-T1-1" }));
  assert.equal(scored[0]!.extra.head_sha, HEAD);
  assert.equal(scored[0]!.extra.model, CI_RISK_MODEL.version);
  // Advisory only: the step and its scorer are named by the module, its writer and the step registry, and nothing else.
  const readers = execFileSync("git", ["grep", "-l", "-e", "CI_RISK_SCORED_STEP", "-e", "ci_risk.scored", "-e", "ciRiskScoredRow", "-e", "scoreCiRisk", "--", "src"],
    { cwd: REPO_ROOT, encoding: "utf8" }).trim().split("\n").sort();
  assert.deepEqual(readers, ["src/cli/commands/review.ts", "src/lib/ci-risk.ts", "src/lib/ledger-steps.ts"]);
});
