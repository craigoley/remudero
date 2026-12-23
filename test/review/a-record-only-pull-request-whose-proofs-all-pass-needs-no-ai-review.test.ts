/**
 * W1-T18397: a pull request that only adds records passes on its proofs, without an AI review. Craig, 2026-12-23.
 * The two driven tests run the real runReview and COUNT the reviewer calls. The second is the first one's control: the
 * same diff, with one proof the host cannot run, still gets the reviewer.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { requiredSemanticRefusal, RECORD_NOTES_REVIEWER_OUTCOME } from "#src/lib/required-semantic-review.js";
import { postReviewStatusGuarded, recordNotesOnlyDiff, reviewerOutcome, semanticJudgementRefusal, type ReviewVerdict } from "#src/lib/review.js";
import { classifyReviewerHealthRow } from "#src/lib/reviewer-health.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { CLAUDE_BIN_ENV_OVERRIDE, spawnWorker } from "#src/lib/worker.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const PR_URL = "https://github.com/acme/remudero/pull/1";
/** A record that is on main, so its proof runs for real in this checkout. */
const RECORD = "docs/research/deploy-seam-env-census.md";

const edit = (path: string): string => [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`,
  `+++ b/${path}`, "@@ -1,1 +1,1 @@", "-one", "+two"].join("\n");
const added = (path: string): string => [`diff --git a/${path} b/${path}`, "new file mode 100644", "index 0000000..2222222",
  "--- /dev/null", `+++ b/${path}`, "@@ -0,0 +1,1 @@", "+two"].join("\n");
const removed = (path: string): string => [`diff --git a/${path} b/${path}`, "deleted file mode 100644", "index 1111111..0000000",
  `--- a/${path}`, "+++ /dev/null", "@@ -1,1 +0,0 @@", "-one"].join("\n");
const renamed = (from: string, to: string): string => [`diff --git a/${from} b/${to}`, "similarity index 100%", `rename from ${from}`,
  `rename to ${to}`].join("\n");
const RECORD_DIFF = [added(RECORD), edit("docs/docs-index.json")].join("\n");

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const host: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: unexpected,
  attributeWorkerStreamEvent: (event) => event,
  ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? spawnWorker,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: () => HEAD,
  readMainPlanTreeSha: unexpected,
  realDeps: unexpected,
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: () => 60_000,
  reviewSubjectGit: unexpected,
};

/** One real review of `diff` at this checkout's head, with the reviewer's calls counted. */
async function drive(acceptance: Array<{ claim: string; proof: string }>, diff = RECORD_DIFF) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}record-notes-`));
  const saved = { bin: process.env[CLAUDE_BIN_ENV_OVERRIDE], token: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  const restore = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    writeFileSync(join(root, "settings.json"),
      JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token-never-sent";
    writeFileSync(join(root, "claude"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(root, "claude"), 0o755);
    process.env[CLAUDE_BIN_ENV_OVERRIDE] = join(root, "claude");
    const ledgerPath = join(root, "ledger.ndjson");
    appendLedger(ledgerPath, { run_id: "fixture", task_id: "W1-T18397", step: "fixture" });
    let reviewers = 0;
    const rows: Array<Record<string, unknown>> = [];
    const reviewerQueryFn = (() => {
      reviewers += 1;
      return (async function* () {
        yield { type: "result", subtype: "success", is_error: false, session_id: "s", total_cost_usd: 0.01, num_turns: 1,
          result: acceptance.map((_, i) => `REVIEW_VERDICT ${i + 1}: PASS`).join("\n") };
      })();
    }) as unknown as Parameters<typeof runReview>[1]["reviewerQueryFn"];
    const pull = { number: 1, html_url: PR_URL, updated_at: "t", body: "", state: "open", merged: false, head: { ref: "b", sha: HEAD } };
    const verdict = await withGhShim([
      { when: "/statuses?", stdout: "[[]]" },
      { when: "/commits/", stdout: '{"statuses":[]}' },
      { when: "/pulls/", stdout: JSON.stringify(pull) },
      { when: "headRefOid", stdout: JSON.stringify({ headRefOid: HEAD }) },
      { when: "pr view", stdout: '{"state":"OPEN"}' },
      { when: "pr diff", stdout: diff },
      { when: "api ", stdout: "{}" },
    ], () => runReview(host, {
      owner: "acme", repo: "remudero", prUrl: PR_URL, task: { id: "W1-T18397", acceptance }, report: "The census lists its method.",
      settingsFile: join(root, "settings.json"), config: { claudeBin: "/bin/true", root } as never,
      log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
      say: () => {}, account: (r: never) => r, spawnReviewer: true, requireSemanticReview: true,
      reviewerSpawnWorker: ((args: Parameters<typeof spawnWorker>[0]) => spawnWorker({
        ...args, keychain: { platform: "linux", readCredentialFile: () => "{}" } })) as typeof spawnWorker,
      reviewerQueryFn, arm: () => "skipped", disarm: () => {},
      reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 },
      headCheckoutDir: REPO_ROOT, ledgerPath, runId: "REVIEW-RECORD-NOTES-1",
    } as never));
    // W1-T4620 samples 5% of reviews for a shadow judge on the same seam: count the primary reviewer only.
    const shadows = rows.filter((row) => row.step === "shadow_judge.paired" || row.step === "shadow_judge.unavailable").length;
    return { verdict, reviewers: reviewers - shadows, skipped: rows.filter((row) => row.step === "review.reviewer.skipped") };
  } finally {
    restore(CLAUDE_BIN_ENV_OVERRIDE, saved.bin);
    restore("CLAUDE_CODE_OAUTH_TOKEN", saved.token);
    rmSync(root, { recursive: true, force: true });
  }
}

const RUNS = { claim: "the census records its method", proof: `grep: ## Method in ${RECORD}` };

test("W1-T18397: a record-only pull request whose proofs all pass is judged without a reviewer", async () => {
  const r = await drive([RUNS]);
  assert.equal(r.verdict.criteria[0]?.proof_exec, "executed_pass", "the proof must really run, or this shows nothing");
  assert.equal(r.reviewers, 0);
  assert.equal(r.verdict.state, "success", r.verdict.summary);
  assert.equal(r.verdict.verdictWithheld, undefined);
  assert.equal(r.verdict.reviewerOutcome, RECORD_NOTES_REVIEWER_OUTCOME);
  assert.deepEqual(r.skipped.map((row) => row.reason), ["record-notes"]);
});

test("W1-T18397: a record-only pull request with a proof that did not run still gets the reviewer", async () => {
  const prose = await drive([RUNS, { claim: "the census is clear", proof: "the census lists its method" }]);
  assert.notEqual(prose.verdict.criteria[1]?.proof_exec, "executed_pass");
  assert.equal(prose.reviewers, 1);
  assert.equal(prose.verdict.reviewerOutcome, "success");
  assert.deepEqual(prose.skipped, []);
  const withGuide = await drive([RUNS], [RECORD_DIFF, edit("docs/operator-guide.md")].join("\n"));
  assert.equal(withGuide.reviewers, 1, "the same passing proof beside a guide keeps the reviewer");
});

test("W1-T18397: only added or edited records count, never a guide, a rule, code, a removal or a rename", () => {
  for (const dir of ["docs/archive", "docs/audits", "docs/findings", "docs/forensics", "docs/recon", "docs/research", "reports"]) {
    assert.equal(recordNotesOnlyDiff(added(`${dir}/x.md`)), true, dir);
    assert.equal(recordNotesOnlyDiff(edit(`${dir}/deep/x.md`)), true, dir);
    assert.equal(recordNotesOnlyDiff(removed(`${dir}/x.md`)), false, `${dir} removal`);
  }
  for (const path of ["docs/operator-guide.md", "docs/review-gate.md", "docs/adr/x.md", "docs/researchx/x.md", "doctrine/a/b.md",
    "CLAUDE.md", "AGENTS.md", "MASTER-PLAN.md", "LEARNINGS.md", "DECISIONS.md", "plan/notes/x.md", "plan/policy.yaml",
    "src/lib/review.ts", "docs/research/run.mjs", "docs/research/data.json", "docs/research/../../src/x.md", "test/docs/research/x.md"]) {
    assert.equal(recordNotesOnlyDiff(edit(path)), false, path);
    assert.equal(recordNotesOnlyDiff([added(RECORD), edit(path)].join("\n")), false, `a record beside ${path}`);
  }
  assert.equal(recordNotesOnlyDiff(renamed("docs/research/a.md", "docs/research/b.md")), false);
  assert.equal(recordNotesOnlyDiff(renamed("src/lib/a.ts", "docs/research/a.md")), false);
  assert.equal(recordNotesOnlyDiff(edit("docs/docs-index.json")), false, "the index alone is not a record");
  assert.equal(recordNotesOnlyDiff(""), false);
});

test("W1-T18397: the recorded reason certifies the pass and no other missing review does", () => {
  assert.equal(reviewerOutcome({ attempted: false, recordNotesSkip: true }), RECORD_NOTES_REVIEWER_OUTCOME);
  const required = (outcome: string) =>
    requiredSemanticRefusal({ required: true, planOnly: false, outcome, criteriaCount: 1, verdicts: undefined });
  assert.equal(semanticJudgementRefusal({ planOnly: false, reviewerOutcome: RECORD_NOTES_REVIEWER_OUTCOME }), undefined);
  assert.equal(required(RECORD_NOTES_REVIEWER_OUTCOME), undefined);
  for (const outcome of ["not_attempted", "not_attempted_plan_only", "not_attempted_deterministic_mode", "not_attempted_record", "spawn_error"]) {
    assert.ok(semanticJudgementRefusal({ planOnly: false, reviewerOutcome: outcome }), outcome);
    assert.ok(required(outcome), outcome);
  }
});

test("W1-T18397: the recorded reason certifies the pass and no other missing review does, also when a deterministic review follows it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18397-stands-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const verdict: ReviewVerdict = { state: "success", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the record ships", proof: `grep: ships in ${RECORD}`, met: true, floorMet: true, reason: "proof passed", proof_exec: "executed_pass" }],
    summary: "remudero-review: PASS — 1/1 criteria met" };
  const followUp = async (standing: string): Promise<{ posts: string[]; state: string | undefined }> => {
    const ledgerPath = join(mkdtempSync(join(dir, "state-")), "ledger.ndjson");
    appendLedger(ledgerPath, { run_id: "prior", task_id: "W1-T1", step: "review.posted", state: "success", head_sha: HEAD, pr_url: PR_URL,
      reviewer_outcome: standing } as Parameters<typeof appendLedger>[1]);
    const posts: string[] = [];
    const result = await postReviewStatusGuarded({ owner: "acme", repo: "remudero", sha: HEAD, state: "success", verdict, description: verdict.summary,
      taskId: "W1-T1", evidence: "executed", ledgerPath, runId: "t18397", prUrl: PR_URL, reviewInputDigest: "v2:t18397",
      fetchLifecycle: () => ({ merged: false, closed: false }), readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      fetchCurrentStatusEntry: () => ({ state: "success" }), post: (status) => { posts.push(status.state); },
      semanticJudgement: { planOnly: false, reviewerOutcome: "not_attempted_deterministic_mode" } });
    return { posts, state: result.effectiveState };
  };
  assert.deepEqual(await followUp(RECORD_NOTES_REVIEWER_OUTCOME), { posts: [], state: "success" }, "the records-only pass stands");
  assert.deepEqual(await followUp("not_attempted_plan_only"), { posts: ["pending"], state: "pending" }, "control: another missing review does not");
});

test("W1-T18397: a pass without a reviewer is not a reviewer judgement", () => {
  const row = { ts: "2026-12-23T12:00:00.000Z", host: "core", step: "review.posted", state: "success", plan_only: false,
    pr_url: PR_URL, task_id: "W1-T1", head_sha: HEAD, run_id: "r", reviewer_code_sha: HEAD, reviewer_outcome: "success" };
  assert.ok(classifyReviewerHealthRow(row), "control: a judged pass is counted");
  assert.equal(classifyReviewerHealthRow({ ...row, reviewer_outcome: RECORD_NOTES_REVIEWER_OUTCOME }), undefined);
});
