import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { postReviewStatusGuarded, REVIEW_CONTEXT } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { reviewStateFromRollup } from "#src/lib/tick-read-worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ghJsonAsync } from "#src/lib/github-transport.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const RUN = "review-PR19928-1798557911467";
const HEAD = "a".repeat(40), CODE = "b".repeat(40), MAIN = "c".repeat(40);
const PR = "https://github.com/acme/scratch/pull/19928";
const claim = { context: REVIEW_CONTEXT, state: "pending", description: `remudero-review: review in progress (owned by run ${RUN})` };

type Scenario = {
  freshness?: "unreadable";
  live?: typeof claim;
  earlier?: typeof claim[];
  historyUnreadable?: boolean;
  postFails?: boolean;
  takenOver?: boolean;
  fetchPublisher?: boolean;
};

async function refuse(t: TestContext, scenario: Scenario = {}) {
  const ledgerPath = join(ownedFixtureDir(t, "t19928").dir, "ledger.ndjson");
  const live = scenario.live ?? claim;
  const shim = ghShim([
    { when: `/commits/${HEAD}/statuses?`, stdout: scenario.historyUnreadable ? '{}' : JSON.stringify([[live, claim, ...(scenario.earlier ?? [])]]) },
    { when: `/commits/${HEAD}/status`, stdout: JSON.stringify({ statuses: [live] }) },
    { when: `statuses/${HEAD}`, stdout: "{}", ...(scenario.postFails ? { stderr: "HTTP 422", exit: 1 } : {}) },
  ], { kind: "t19928-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const result = await postReviewStatusGuarded({
    owner: "acme", repo: "scratch", sha: HEAD, taskId: "W1-T19928", runId: RUN, prUrl: PR,
    state: "failure", evidence: "executed", reviewInputDigest: "v2:t19928", ledgerPath,
    reviewerCodeFreshness: scenario.freshness === "unreadable" ? { status: "unreadable", reason: "origin/main unreadable" }
      : { status: "stale", codeSha: CODE, originMainSha: MAIN, changedPaths: ["src/lib/review.ts"] },
    finishedReview: { admission: "direct", reviewerMs: 60_000 },
    claimLost: async () => scenario.takenOver ? "new-review" : undefined,
    fetchLifecycle: () => ({ merged: false, closed: false }),
    retireOnSubjectChange: {},
    ...(scenario.fetchPublisher ? { fetchPublisher: (args: string[], onRateLimit?: unknown) => {
      assert.equal(onRateLimit, undefined, "release options must not become a rate-limit callback");
      return ghJsonAsync(args, undefined, undefined, { fresh: true });
    } } : {}),
    post: () => assert.fail("a stale terminal verdict must stay unpublished"),
  });
  const posts = shim.calls().filter(call => call.includes(`statuses/${HEAD}`));
  const rows = readLedgerLines(ledgerPath);
  return { result, posts, rows, ledgerPath, refusal: rows.find(row => row.step === "review.post_refused") };
}

test("W1-T19928: fix-lane-blocked-past-slo-review-failed-reviewer-code-sha-is-materially-behind-origin-mai clears without a person", async (t) => {
  const f = await refuse(t);
  assert.equal(f.result.posted, false, "the stale failure is withheld");
  assert.match(f.result.reason!, /materially behind origin\/main/);
  assert.equal(f.refusal?.claim_released, true);
  assert.equal(f.refusal?.reviewer_code_sha, CODE);
  assert.equal(f.refusal?.origin_main_sha, MAIN);
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0]!, /state=error/);
  assert.match(f.posts[0]!, /no verdict — reviewer code bbbbbbbbbbbb is materially behind origin\/main/);
  assert.ok(f.rows.some(row => row.step === "review.refused_after_finished_review"));
  const releasedState = /state=(\w+)/.exec(f.posts[0]!)![1]!;
  const reviewState = reviewStateFromRollup([{ context: REVIEW_CONTEXT, state: releasedState }]);
  assert.equal(reviewState, "none", "the production status reader makes the released head reviewable");
  const pr: OpenPrView = { prNumber: 19928, prUrl: PR, taskId: "W1-T19928", headSha: HEAD,
    reviewInputDigest: "v2:t19928", reviewState, checksState: "green", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: new Date().toISOString() };
  const reviews: string[] = [];
  await withLiveWritesAllowed(() => runSweep([pr], {
    ledgerPath: f.ledgerPath, runId: "sweep-t19928", postReview: view => { reviews.push(view.headSha); },
    arm: () => assert.fail("no verdict can arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("a withheld verdict needs no code repair"), escalate: () => assert.fail("no operator needed"),
    reviewerCodeRecovery: { loadedCodeSha: MAIN, isLoadedCodeAtOrAfter: () => true },
  }, DEFAULT_SWEEP_POLICY));
  assert.deepEqual(reviews, [HEAD], "the fresh fleet retries the released head automatically");
  await t.test("the publisher fetcher receives its own argument contract", async st => {
    const injected = await refuse(st, { fetchPublisher: true });
    assert.equal(injected.refusal?.claim_released, true);
    assert.equal(injected.posts.length, 1);
  });
});

test("W1-T19928: fix-lane-blocked-past-slo-review-failed-reviewer-code-sha-is-materially-behind-origin-mai leaves other blockers held", async (t) => {
  const control = await refuse(t);
  assert.equal(control.refusal?.claim_released, true, "positive control: stale code releases its own claim");
  const scenarios: Scenario[] = [
    { freshness: "unreadable" },
    { live: { ...claim, description: "remudero-review: review in progress (owned by run new-review)" } },
    { live: { ...claim, description: "remudero-review: pending — dispatch hold" } },
    { earlier: [{ ...claim, state: "failure", description: "remudero-review: FAIL — unmet criterion" }] },
    { earlier: [{ ...claim, state: "success", description: "remudero-review: PASS" }] },
    { historyUnreadable: true },
    { takenOver: true },
  ];
  for (const scenario of scenarios) await t.test(JSON.stringify(scenario), async st => {
    const f = await refuse(st, scenario);
    assert.equal(f.result.posted, false);
    assert.equal(f.posts.length, 0, "other blockers keep their status");
    assert.notEqual(f.refusal?.claim_released, true);
  });
  await t.test("a rejected release remains held with its reason", async st => {
    const f = await refuse(st, { postFails: true });
    assert.equal(f.refusal?.claim_released, false);
    assert.match(String(f.refusal?.claim_kept), /HTTP 422/);
    assert.equal(f.posts.length, 1);
  });
});
