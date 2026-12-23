import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readLedgerLines } from "#src/lib/status.js";
import { readReviewEvidenceRecord, renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { withGhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW_MS = Date.now();
const at = (minutesAgo: number): string => new Date(NOW_MS - minutesAgo * 60_000).toISOString();
const PR = "https://github.com/acme/remudero/pull/42";
const HEAD = "a".repeat(40);
const CODE = "c".repeat(40);
const DIGEST = reviewInputDigest(HEAD, "The change works.");
const ADMIN = { login: "operator-person", type: "User" };
const ROW = {
  pr_url: PR, head_sha: HEAD, review_input_digest: DIGEST, state: "success", reviewer_code_sha: CODE,
  capped: false, plan_only: false, partially_executed: false,
  decision_verdict: { criteria: [{ claim: "it works", proof: "unit test: it works", met: true, reason: "ran", proof_exec: "executed_pass" }] },
  unmet_criteria: [], reasons: [],
} as const;

interface Posted { body?: string; author?: typeof ADMIN; statusBy?: typeof ADMIN; state?: "success" | "failure"; edited?: boolean; permission?: GhShimRoute }

function routes({ body = renderReviewEvidenceRecord(ROW), author = ADMIN, statusBy = author, state = "success", edited = false,
  permission = { when: "/permission", stdout: '{"permission":"admin"}' } }: Posted): GhShimRoute[] {
  return [
    { when: "issues/42/comments?per_page=100", stdout: JSON.stringify([[{ id: 7, body, user: author, created_at: at(5),
      updated_at: edited ? at(4) : at(5) }]]) },
    permission,
    { when: "api graphql", stdout: JSON.stringify({ data: { repository: { nameWithOwner: "acme/remudero", object: { oid: HEAD,
      status: { context: { context: "remudero-review", state: state.toUpperCase(), createdAt: at(6), description: `Verdict [review code ${CODE}]`,
        creator: { login: statusBy.login, __typename: statusBy.type } } } } } } }) },
  ];
}

async function sweep(t: TestContext, posted: Posted = {}, overrides: Partial<SweepDeps> = {}) {
  const ledgerPath = join(ownedFixtureDir(t, "t17913").dir, "ledger.ndjson");
  const pr: OpenPrView = {
    prNumber: 42, prUrl: PR, taskId: "W1-T17913", headSha: HEAD, reviewInputDigest: DIGEST, reviewState: posted.state ?? "success",
    checksState: "green", mergeState: "clean", priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: at(5),
  };
  let reviewers = 0;
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-test", now: () => NOW_MS, readReviewEvidenceRecord,
    postReview: () => { reviewers++; }, arm: () => assert.fail("armed before the verdict was recorded"),
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"), ...overrides,
  };
  await withGhShim(routes(posted), () => runSweep([pr], deps));
  return { reviewers, pr, deps, rows: readLedgerLines(ledgerPath).filter(row => row.step === "review.posted") };
}

test("W1-T17913 criterion 1: a pass a repository administrator posted for the exact input is recorded, and the next pass arms the merge with no second review", async (t) => {
  const { reviewers, rows, pr, deps } = await sweep(t);
  assert.equal(reviewers, 0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.state, "success");
  assert.equal(rows[0]!.head_sha, HEAD);
  assert.equal(rows[0]!.review_source, "github-comment");
  let armed = 0;
  await withGhShim(routes({}), () => runSweep([{ ...pr, priorReviewAttemptsForInput: 1 }], { ...deps, arm: () => { armed++; return "armed"; } }));
  assert.equal(armed, 1);
});

test("W1-T17913 criterion 2: a posted pass is recorded while no review can be admitted", async (t) => {
  const { reviewers, rows } = await sweep(t, {}, { continueReviewAdmissions: () => false });
  assert.equal(reviewers, 0);
  assert.equal(rows.length, 1);
});

test("W1-T17913 criterion 3: invariant:unmatched-pass-is-reviewed — a pass without a matching administrator record still gets the fleet's own review", async (t) => {
  const cases: Record<string, Posted> = {
    "a writer who is not an administrator": { permission: { when: "/permission", stdout: '{"permission":"write"}' } },
    "a permission of an unknown shape": { permission: { when: "/permission", stdout: "{}" } },
    "an unreadable permission": { permission: { when: "/permission", exit: 1, stderr: "HTTP 503" } },
    "a bot that is not the fleet": { author: { login: "other-app[bot]", type: "Bot" } },
    "an administrator's failure": { state: "failure", body: renderReviewEvidenceRecord({ ...ROW, state: "failure" }) },
    "another head": { body: renderReviewEvidenceRecord({ ...ROW, head_sha: "b".repeat(40) }) },
    "another input": { body: renderReviewEvidenceRecord({ ...ROW, review_input_digest: reviewInputDigest(HEAD, "edited") }) },
    "a status somebody else posted": { statusBy: { login: "another-person", type: "User" } },
    "an edited record": { edited: true },
  };
  for (const [name, posted] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const { reviewers, rows } = await sweep(t, posted);
      assert.equal(reviewers, 1);
      assert.deepEqual(rows, []);
    });
  }
});
