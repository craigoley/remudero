import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { catalogReviewPoster, reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { postReviewStatusGuarded, reviewInputDigest } from "#src/lib/review.js";
import { REVIEWER_DURATION_TAIL } from "#src/lib/reviewer-duration-tail.js";
import { DEFAULT_SWEEP_POLICY, REVIEWER_START_FAILED_OUTCOME, deriveDisposition } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T17193, the #22628 shape: a reviewer ran past its duration bound and its run replaced its own claim with "no review
// running". The task is private, so the status poster rewrote that into a hold, which names no claim. The sweep could not
// tell whose status it was and waited 30 minutes, though the run had ended.
const NOW = Date.parse("2026-12-17T03:40:00.000Z");
const minutesAgo = (m: number): string => new Date(NOW - m * 60_000).toISOString();
const PR_NUMBER = 22628;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const BODY = "Remudero-Task: W1-T900193";
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const CLAIM = (run: string): string => `remudero-review: review in progress (owned by run ${run})`;

const host = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} },
  materializeReviewWorktree: () => { throw new Error("forbidden real materialization"); },
  realDeps: () => { throw new Error("forbidden default worker graph"); },
  reviewPostedDescription: () => "fixture",
  liveWorkerRunIds: new Set<string>(), reviewWorkerLockId: (id: string) => `fixture-${id}`,
} as unknown as ReviewCommandHost;

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17193-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  return root;
}

/** The pending a real review command posts over its own claim when its reviewer ends with `reason` and no verdict. */
async function endedReview(t: TestContext, reason: string, outcome: string): Promise<{ run: string; description: string }> {
  const root = tempRoot(t);
  const posted: Array<{ run: string; description: string }> = [];
  const deps: ReviewCommandDeps = {
    fetchView: () => ({ headRefOid: HEAD, headRefName: "codex/t17193", number: PR_NUMBER, url: PR_URL,
      body: "## Acceptance\n- it works | grep: review in src/lib/review.ts\n" }),
    fetchHead: () => {},
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    postReviewPending: (async () => ({ posted: true })) as never,
    materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
    runReview: (async (args: { log: (step: string, extra?: Record<string, unknown>) => void }) => {
      args.log("review.semantic_incomplete", { reason, head_sha: HEAD, pr_url: PR_URL, reviewer_outcome: outcome });
      return { state: "failure", criteria: [], cannotEvaluate: true, testTheater: false, summary: reason, floorDegraded: true,
        capped: true, keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: outcome, verdictWithheld: reason };
    }) as never,
    postStatus: (async (post: Parameters<typeof postReviewStatusGuarded>[0]) => {
      posted.push({ run: post.runId, description: post.description! });
      return { posted: true };
    }) as never,
  };
  await reviewCommand(host, "codex/t17193", ["--repo", "craigoley/remudero"], deps);
  assert.equal(posted.length, 1, "the ended run replaced its claim once");
  return posted[0]!;
}

/** What GitHub shows once the catalog's status poster has written `description`. */
async function shown(catalog: "public" | "ops", description: string): Promise<string> {
  let text = "";
  await catalogReviewPoster(catalog, async (status) => { text = status.description!; })(
    { owner: "craigoley", repo: "remudero", sha: HEAD, state: "pending", description });
  return text;
}

/** The disposition the next pass gives the head, read by the real view producer from GitHub's status and the claim row. */
async function nextPass(t: TestContext, run: string, live: string, opts: { owner: "dead" | "active"; checks: "green" | "pending" }) {
  const ledgerPath = join(tempRoot(t), "state", "ledger.ndjson");
  appendLedger(ledgerPath, { run_id: run, task_id: "W1-T900193", step: "review.pending_posted", ts: minutesAgo(12), head_sha: HEAD,
    pr_url: PR_URL, review_input_digest: reviewInputDigest(HEAD, BODY), host: hostname(), owner_pid: 41, owner_started_at: minutesAgo(12) });
  const row = { number: PR_NUMBER, html_url: PR_URL, head: { ref: "run-W1-T900193-1797470000000", sha: HEAD }, updated_at: minutesAgo(20),
    created_at: minutesAgo(40), body: BODY, auto_merge: null, state: "open" };
  const statuses = [{ context: "remudero-review", state: "pending", id: 9002, description: live, created_at: minutesAgo(2) },
    { context: "remudero-review", state: "pending", id: 9001, description: CLAIM(run), created_at: minutesAgo(12) }];
  const check = opts.checks === "green"
    ? { name: "ci-gate", status: "completed", conclusion: "success", started_at: minutesAgo(20), completed_at: minutesAgo(5) }
    : { name: "ci-gate", status: "in_progress", started_at: minutesAgo(20) };
  const [view] = await buildOpenPrViewsAsync("craigoley", "remudero", ledgerPath, {
    requiredContexts: () => ["ci-gate"], assessPendingOwner: () => opts.owner,
    fetchAsync: async (args: string[]) => {
      const path = args.at(-1)!;
      if (path.includes("state=open")) return [row];
      if (path.includes("/statuses")) return statuses;
      if (path.includes("check-runs")) return { check_runs: [check] };
      if (path.includes("/status")) return { statuses: [statuses[0]] };
      if (path.endsWith(`/pulls/${PR_NUMBER}`)) return { ...row, mergeable: true, mergeable_state: "blocked" };
      return [];
    },
  });
  assert.equal(view!.checksState, opts.checks, "fixture assumption: the producer read the checks");
  assert.equal(view!.reviewState, "pending", "fixture assumption: the producer read the pending review");
  return deriveDisposition(view!, DEFAULT_SWEEP_POLICY, NOW);
}

const ENDINGS = [[REVIEWER_DURATION_TAIL, REVIEWER_DURATION_TAIL],
  [`required-semantic-${REVIEWER_START_FAILED_OUTCOME}`, REVIEWER_START_FAILED_OUTCOME]] as const;

test("W1-T17193 criterion 1: a private task's review that ended with no verdict is run again on the next pass", async (t) => {
  for (const [reason, outcome] of ENDINGS) {
    const ended = await endedReview(t, reason, outcome);
    const live = await shown("ops", ended.description);
    for (const checks of ["green", "pending"] as const) {
      const next = await nextPass(t, ended.run, live, { owner: "dead", checks });
      assert.equal(next.disposition, "post-review", `${reason}, checks ${checks}: ${next.reason}`);
      assert.match(next.reason, /remudero-review owner proven dead/);
    }
  }
});

test("W1-T17193 criterion 2: the public status never says why a private task's review ended, and other holds keep their text", async (t) => {
  for (const [reason, outcome] of ENDINGS) {
    const ended = await endedReview(t, reason, outcome);
    assert.ok(ended.description.includes(reason), "positive control: the run named its reason");
    assert.equal(await shown("public", ended.description), ended.description, "a public task still shows the reason");
    assert.equal(await shown("ops", ended.description), `pending (owned by run ${ended.run}) — no review running; re-review due`);
  }
  const hold = "remudero-review: pending — detailed evidence retained on host (owned by run review-PR1-2)";
  for (const text of ["remudero-review: cannot-evaluate — a private cause (owned by run review-PR1-2)", "a private cause (owned by run review-PR1-2)",
    "pending (owned by run review-PR1-2) — a private cause",
    "pending (owned by run review-PR1-2) — a private cause, no review running",
    "a private cause; pending (owned by run review-PR1-2) — no review running: quoted"]) {
    assert.equal(await shown("ops", text), hold, text);
  }
});

test("W1-T17193 criterion 3: a pending review whose run is alive still waits", async (t) => {
  const ended = await endedReview(t, REVIEWER_DURATION_TAIL, REVIEWER_DURATION_TAIL);
  const over = await shown("ops", ended.description);
  for (const checks of ["green", "pending"] as const) {
    assert.equal((await nextPass(t, ended.run, CLAIM(ended.run), { owner: "active", checks })).disposition, "wait", `checks ${checks}`);
    // W1-T18025: the live owner process is the daemon, which outlives its reviews, so it does not make an ended run alive.
    // Its green head goes back to the review lane; a head whose checks still run waits for them.
    assert.equal((await nextPass(t, ended.run, over, { owner: "active", checks })).disposition, checks === "green" ? "post-review" : "wait",
      `${over}, checks ${checks}`);
  }
});
