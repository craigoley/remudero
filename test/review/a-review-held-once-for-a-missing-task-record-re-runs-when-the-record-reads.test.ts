// OBSERVED 2026-12-21 on console #4387: the code pull request opened with its task filing, the review refused once because the
// record did not read, and its own "dispatch_hold is unreadable" pending then read as a review in flight for 39 minutes
// after the filing merged. The refusal rows and the pending status here come from the review's own writers.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { catalogReviewPoster, publishUnreadTaskCatalogHold } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { loadedReviewerCodeSha } from "#src/lib/reviewer-health.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type SweepDeps } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TASK = "W1-T17691";
const MISSING = "head-task-metadata-unavailable";
const OWNER = "example";
const REPO = "other-remudero";
const NUMBER = 42;
const HEAD = "7".repeat(40);
const URL = `https://github.com/${OWNER}/${REPO}/pull/${NUMBER}`;
const BRANCH = `run-${TASK}-1`;
const BODY = `Remudero-Task: ${TASK}`;
const DIGEST = reviewInputDigest(HEAD, BODY);
const OTHER_TREE = "e".repeat(40);
const FIRST = `review-PR${NUMBER}-1798039907571`;
const SECOND = `review-PR${NUMBER}-1798040207571`;
const LIVE = `review-PR${NUMBER}-1798040507571`;
const FIVE_MINUTES = 5 * 60_000;
const claimBy = (run: string) => `remudero-review: review in progress (owned by run ${run})`;

type BuildDeps = NonNullable<Parameters<typeof buildOpenPrViewsAsync>[3]>;
type ReadHold = NonNullable<BuildDeps["readReviewTaskHold"]>;
const clear: ReadHold = async () => ({ outcome: "clear" });

function fixture(t: TestContext) {
  const ledgerPath = join(ownedFixtureDir(t, "review-held-once").dir, "state", "ledger.ndjson");
  mkdirSync(dirname(ledgerPath));
  let status = { id: 0, description: "" };
  const post = (description: string): void => { status = { id: status.id + 1, description }; };
  const row = (run: string, step: string, fields: Record<string, unknown> = {}): void => {
    appendLedger(ledgerPath, { run_id: run, task_id: TASK, step, lane: "review", pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST, ...fields });
  };
  /** One review run whose task record did not read: reviewCommand's rows in its order, then its real pending post. */
  const refuse = async (run: string, codeSha: string | null = loadedReviewerCodeSha()): Promise<void> => {
    const review_attempt_id = `review-PR${NUMBER}-attempt`;
    row(run, "review.reviewer.skipped", { review_attempt_id, reason: MISSING, missing: ["risk", "budget_usd"] });
    row(run, "review.replay_input", { review_attempt_id, reviewer_code_sha: codeSha });
    row(run, "review.semantic_setup_refused", { review_attempt_id, reason: MISSING, reviewer_code_sha: codeSha });
    const before = status.id;
    await publishUnreadTaskCatalogHold({
      post: catalogReviewPoster("ops", async (s) => { post(s.description ?? ""); }),
      owner: OWNER, repo: REPO, sha: HEAD, taskId: TASK, reviewKey: TASK, source: "task record at the PR head",
      reason: "missing risk, budget_usd", ledgerPath, runId: run, prUrl: URL, reviewInputDigest: DIGEST,
      fetchLifecycle: () => ({ merged: false, closed: false }), log: (step, extra) => row(run, step, extra),
      resolveSubject: async () => ({ taskId: TASK, headRefName: BRANCH, untasked: false, snapshot: { headSha: HEAD, body: BODY } }),
    });
    assert.equal(status.id, before + 1, "the refusal posted its hold");
    assert.match(status.description, new RegExp(`dispatch_hold is unreadable.*\\(owned by run ${run}\\)$`));
  };
  const claim = (run: string): void => row(run, "review.pending_posted",
    { owner_pid: process.pid, owner_started_at: new Date().toISOString() });
  const pass = async (readReviewTaskHold?: ReadHold) => {
    const postedAt = new Date().toISOString();
    const [view] = await buildOpenPrViewsAsync(OWNER, REPO, ledgerPath, {
      openPrRows: [{
        number: NUMBER, url: URL, headRefName: BRANCH, headRefOid: HEAD, body: BODY, updatedAt: postedAt, autoMergeRequest: null,
        statusCheckRollup: [{ name: "ci-gate", status: "COMPLETED", conclusion: "SUCCESS" },
          { context: "remudero-review", state: "PENDING", description: status.description, startedAt: postedAt }],
      }],
      fetchAsync: async (args) => {
        const endpoint = args[1] ?? "";
        if (endpoint.includes("/files")) return [{ filename: "src/example.ts" }];
        if (endpoint.endsWith(`/pulls/${NUMBER}`)) return { mergeable: true, mergeable_state: "clean" };
        const posted = [{ context: "remudero-review", state: "pending", created_at: postedAt, ...status }];
        if (endpoint.includes("/statuses?")) return posted;
        if (/\/status(?:\?|$)/.test(endpoint)) return { state: "pending", statuses: posted };
        return [];
      },
      requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [],
      readMainPlan: () => ({ tasks: [], byId: new Map() }), readReviewTaskHold,
    });
    assert.ok(view);
    const reviewed: number[] = [];
    const deps: SweepDeps = {
      ledgerPath, runId: "sweep-held-once", now: () => Date.now() + FIVE_MINUTES,
      arm: () => assert.fail("a pending review cannot arm"), close: () => assert.fail("unexpected close"),
      dispatchFix: () => assert.fail("unexpected fix"), escalate: () => {},
      postReview: (pr) => { reviewed.push(pr.prNumber); },
      reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
        probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
    };
    await runSweep([view], deps, DEFAULT_SWEEP_POLICY);
    const disposed = readLedgerLines(ledgerPath).findLast((line) => line.step === "sweep.disposed");
    return { reviewed, disposition: disposed?.disposition, reason: String(disposed?.reason), cause: disposed?.owner_gone_cause };
  };
  const recovered = () => readLedgerLines(ledgerPath).filter((line) => line.step === "review.task_metadata_recovered");
  return { ledgerPath, row, post, refuse, claim, pass, recovered };
}

test("W1-T17691 one refusal is retried as soon as the task record reads", async (t) => {
  // The reader is the real one: the record is looked up in the target checkout's origin/main plan.
  const checkout = gitRepo({ scope: t });
  mkdirSync(join(checkout.dir, "plan"));
  const mainHolds = (id: string): void => {
    writeFileSync(join(checkout.dir, "plan", "tasks.yaml"), `- id: ${id}
  title: task record
  repo: ${REPO}
  type: implement
  files: [src/example.ts]
  depends_on: []
  status: queued
`);
    checkout.git("add", "plan/tasks.yaml");
    checkout.git("commit", "-m", `file ${id}`);
    checkout.git("update-ref", "refs/remotes/origin/main", "HEAD");
  };
  // The daemon's own code, a healed tree (the console's row) and a fresh tree at a newer main each judge reviews.
  for (const judge of ["loaded", "healed", "fresh"] as const) {
    mainHolds("W1-T1");
    const fx = fixture(t);
    writeFileSync(join(dirname(fx.ledgerPath), "daemon-target.json"),
      JSON.stringify({ owner: OWNER, repo: REPO, checkoutRoot: checkout.dir }));
    await fx.refuse(FIRST, judge === "loaded" ? undefined : OTHER_TREE);
    if (judge === "healed") {
      appendLedger(fx.ledgerPath, { run_id: "daemon", task_id: "DAEMON", step: "review.ran_from_healed_tree", pr: String(NUMBER),
        healed_sha: OTHER_TREE, exit_code: 2 });
    }
    const unfiled = await fx.pass();
    assert.deepEqual([unfiled.disposition, unfiled.reviewed], ["wait", []], `${judge}: ${unfiled.reason}`);

    mainHolds(TASK);
    const filed = await fx.pass();
    assert.deepEqual([filed.disposition, filed.reviewed], ["post-review", [NUMBER]], `${judge}: ${filed.reason}`);
  }
});

test("W1-T17691 the retry names the record that now reads and is recorded once", async (t) => {
  const fx = fixture(t);
  await fx.refuse(FIRST);
  const first = await fx.pass(clear);
  assert.match(first.reason, /task record now reads/);
  assert.doesNotMatch(first.reason, /in flight/);
  assert.equal(first.cause, "task-record-readable");
  await fx.pass(clear);
  const rows = fx.recovered();
  assert.equal(rows.length, 1, "a repeated read records nothing new");
  assert.deepEqual([rows[0]!.pr_number, rows[0]!.head_sha, rows[0]!.review_input_digest, rows[0]!.task_id],
    [NUMBER, HEAD, DIGEST, TASK]);
});

test("W1-T17691 an unread or held record is not retried early and a refused recovery is not repeated", async (t) => {
  for (const secondCode of [loadedReviewerCodeSha(), OTHER_TREE]) {
    const fx = fixture(t);
    await fx.refuse(FIRST);
    const notClear: Record<string, ReadHold> = {
      unread: async () => ({ outcome: "unread", taskId: TASK, reason: "no record" }),
      held: async () => ({ outcome: "held", taskId: TASK }),
      throws: async () => { throw new Error("catalog connection unavailable"); },
    };
    for (const [name, read] of Object.entries(notClear)) {
      const waiting = await fx.pass(read);
      assert.deepEqual([waiting.disposition, waiting.reviewed], ["wait", []], `${name}: ${waiting.reason}`);
    }
    assert.equal(fx.recovered().length, 0);

    assert.deepEqual((await fx.pass(clear)).reviewed, [NUMBER], "the one early try");
    await fx.refuse(SECOND, secondCode);
    let reads = 0;
    const again = await fx.pass(async () => { reads++; return { outcome: "clear" }; });
    assert.deepEqual(again.reviewed, [], again.reason);
    assert.notEqual(again.disposition, "post-review");
    assert.equal(reads, 0, "a refused recovery is not read again");
    assert.equal(fx.recovered().length, 1);
  }
});

test("W1-T17691 a live review keeps its claim when the task record reads", async (t) => {
  const live: Record<string, (fx: ReturnType<typeof fixture>) => void | Promise<void>> = {
    "a claim with its row": async (fx) => { await fx.refuse(FIRST); fx.claim(LIVE); fx.post(claimBy(LIVE)); },
    "a claim from another host, with no row here": async (fx) => { await fx.refuse(FIRST); fx.post(claimBy(LIVE)); },
    "a newer claim row under a status read before it": async (fx) => { await fx.refuse(FIRST); fx.claim(LIVE); },
    "a hold another run posted": async (fx) => {
      await fx.refuse(FIRST);
      fx.post(`remudero-review: pending — held: the named task's dispatch_hold is unreadable (owned by run ${LIVE})`);
    },
    "an earlier claimant that still beats": async (fx) => {
      fx.claim(LIVE);
      await fx.refuse(FIRST);
      fx.row(LIVE, "review.heartbeat", { pr_number: NUMBER, phase: "judge", ts: new Date(Date.now() + FIVE_MINUTES).toISOString() });
    },
  };
  for (const [name, arrange] of Object.entries(live)) {
    const fx = fixture(t);
    await arrange(fx);
    const waiting = await fx.pass(clear);
    assert.deepEqual([waiting.disposition, waiting.reviewed], ["wait", []], `${name}: ${waiting.reason}`);
  }
});
