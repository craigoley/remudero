// W1-T19817: core re-reviews old merged pull requests to score its reviewers. One task record that today's plan rules refuse made the whole
// plan of such a head unreadable, so those reviews ended without a verdict. A head that can still merge keeps the strict reading.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { reviewCommand, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { CALIBRATION_HEAD_FLAG } from "#src/lib/reviewer-calibration.js";
import { REVIEWER_SHADOW_FLAG } from "#src/lib/reviewer-health.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type Reviewed = { task: { id: string; acceptance: Array<{ claim: string }> }; spawnReviewer: boolean; calibrationCase?: boolean };
/** The verify value that lay in core's own plan for weeks: a mapping where the rules want auto or human. */
const REFUSED_VERIFY = "{ mode: auto }";
const CLAIM = "the counter counts";
const record = (id: string, verify: string): string =>
  `- id: ${id}\n  title: Fixture ${id}\n  repo: widgets\n  type: implement\n  deps: []\n  verify: ${verify}\n  risk: high\n  files: [src/${id}.ts]\n`
  + `  acceptance:\n    - claim: ${CLAIM}\n      proof: "grep: counter in src/${id}.ts"\n`;

/** The real review command over a real checkout whose pull request head holds `other` beside the reviewed task's own record. */
async function review(t: TestContext, over: { other: string; merged: boolean; own?: string }) {
  const root = ownedFixtureDir(t, "t19817").dir;
  mkdirSync(join(root, "repos"));
  const subject = gitRepo({ scope: t, kind: "t19817-subject" }).addWorktree(join(root, "repos", "widgets"), "run-W1-T1-1");
  const put = (path: string, text: string): void => { mkdirSync(dirname(join(subject.dir, path)), { recursive: true }); writeFileSync(join(subject.dir, path), text); };
  put("plan/tasks.yaml", "[]\n");
  put("plan/tasks.d/W1-T1.yaml", over.own ?? record("W1-T1", "auto"));
  put("plan/tasks.d/W1-T2.yaml", over.other);
  subject.git("add", "-A");
  subject.git("commit", "-qm", "the plan of the head");
  subject.addRemote("origin", "https://github.com/acme/widgets.git");
  const head = subject.git("rev-parse", "HEAD").trim();
  const unexpected = (): never => { throw new Error("unexpected review fixture dependency"); };
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: (value: unknown) => typeof value === "string" ? value : undefined, attributeWorkerStreamEvent: (event: unknown) => event,
    ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected, liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected,
    readHeadShaRest: unexpected, readMainPlanTreeSha: unexpected, realDeps: () => ({ reviewWorktree: { fetch: () => {} } }),
    reviewPostedDescription: unexpected, reviewWorkerLockId: (runId: string) => runId, reviewerClockBoundMs: () => 60_000,
    reviewSubjectGit: (_dir: string, argv: string[]) => subject.git(...argv),
  } as unknown as ReviewCommandHost;
  let reviewed: Reviewed | undefined;
  const code = await reviewCommand(host, "8", ["--repo", "acme/widgets", REVIEWER_SHADOW_FLAG, "--execution-mode", "semantic", ...(over.merged ? [CALIBRATION_HEAD_FLAG, head] : [])], {
    enforceReviewSubjectCheckout: true, resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }),
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    fetchView: () => ({ number: 8, html_url: "https://github.com/acme/widgets/pull/8", state: over.merged ? "closed" : "open",
      merged_at: over.merged ? "2026-11-01T00:00:00Z" : null, body: "The report.\n\nRemudero-Task: W1-T1\n", head: { sha: head, ref: "run-W1-T1-1" } }),
    fetchHead: () => {}, postReviewPending: unexpected, contributorAdmission: unexpected,
    materialize: () => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } }),
    runReview: async (args: Reviewed) => { reviewed = args; return { state: "failure", headSha: head, reviewerOutcome: "success", criteria: [] }; },
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: head, originMainSha: head, advance: "none" }),
  } as never);
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row);
  return { code, reviewed, rows };
}

/** What a review that took no task from its head leaves behind: no reviewer, no verdict, and the reason on its rows. */
function assertRefused(run: Awaited<ReturnType<typeof review>>): void {
  assert.deepEqual([run.code, run.reviewed], [2, undefined]);
  assert.ok(run.rows.some((row) => row.step === "shadow.review.semantic_setup_refused" && row.reason === "head-task-metadata-unavailable"));
}

test("a known-answer review of a merged head reads its task although another record in that plan is refused today", async (t) => {
  const { code, reviewed, rows } = await review(t, { other: record("W1-T2", REFUSED_VERIFY), merged: true });
  assert.ok(reviewed, JSON.stringify(rows.slice(-3)));
  assert.deepEqual([code, reviewed.task.id, reviewed.task.acceptance.map((c) => c.claim), reviewed.spawnReviewer, reviewed.calibrationCase],
    [0, "W1-T1", [CLAIM], true, true]);
});

test("a review of a head that can still merge refuses a plan that holds a refused record", async (t) => {
  assertRefused(await review(t, { other: record("W1-T2", REFUSED_VERIFY), merged: false }));
  const control = await review(t, { other: record("W1-T2", "auto"), merged: false });
  assert.equal(control.reviewed?.task.id, "W1-T1", "the same head is reviewed once the other record is valid, so the record is what refused it");
});

test("a known-answer review whose own task record is refused still judges nothing", async (t) => {
  assertRefused(await review(t, { own: record("W1-T1", REFUSED_VERIFY), other: record("W1-T2", "auto"), merged: true }));
});
