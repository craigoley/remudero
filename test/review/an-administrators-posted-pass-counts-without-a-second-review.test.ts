import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readLedgerLines } from "#src/lib/status.js";
import { readReviewEvidenceRecord, renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, drainInFlightReviews, reviewAdmissionBound, runSweep, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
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

function fixture(t: TestContext, posted: Posted = {}, overrides: Partial<SweepDeps> = {}) {
  const ledgerPath = join(ownedFixtureDir(t, "t17913").dir, "ledger.ndjson");
  const pr: OpenPrView = {
    prNumber: 42, prUrl: PR, taskId: "W1-T17913", headSha: HEAD, reviewInputDigest: DIGEST, reviewState: posted.state ?? "success",
    checksState: "green", mergeState: "clean", priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: at(5), reviewVerdictPostedAt: at(6),
  };
  let reviewers = 0;
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-test", now: () => NOW_MS, readReviewEvidenceRecord,
    postReview: () => { reviewers++; }, arm: () => assert.fail("armed before the verdict was recorded"),
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"), ...overrides,
  };
  return { pr, deps, reviewers: () => reviewers, ledger: () => readLedgerLines(ledgerPath) };
}

async function sweep(t: TestContext, posted: Posted = {}, overrides: Partial<SweepDeps> = {}) {
  const { pr, deps, reviewers, ledger } = fixture(t, posted, overrides);
  await withGhShim(routes(posted), () => runSweep([pr], deps));
  return { reviewers: reviewers(), pr, deps, rows: ledger().filter(row => row.step === "review.posted") };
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

const oneLane = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };

function unreviewedPeer(pr: OpenPrView): OpenPrView {
  const headSha = "b".repeat(40);
  return { ...pr, prNumber: 43, prUrl: PR.replace(/42$/, "43"), taskId: "W1-T17951",
    headSha, reviewInputDigest: reviewInputDigest(headSha, "The other change works."),
    reviewState: "none", reviewVerdictPostedAt: undefined };
}

async function holdOnlyReviewSlot(t: TestContext, { pr, deps }: ReturnType<typeof fixture>) {
  let finishReview!: () => void;
  const reviewer = new Promise<void>((resolve) => { finishReview = resolve; });
  const release = async () => {
    finishReview();
    assert.equal(await drainInFlightReviews({ boundMs: 1000 }), 0);
  };
  t.after(release);
  await runSweepLightPass([unreviewedPeer(pr)], { ...deps, postReview: () => reviewer }, oneLane);
  assert.deepEqual(reviewAdmissionBound(1), { bound: 0, inFlight: 1 });
  return release;
}

test("W1-T17951 criterion 1: a light pass with no free review slot records a pass an administrator posted for the exact input", async (t) => {
  const f = fixture(t);
  await holdOnlyReviewSlot(t, f);
  await withGhShim(routes({}), () => runSweepLightPass([f.pr], f.deps, oneLane));
  const ledger = f.ledger();
  const posts = ledger.filter(row => row.step === "review.posted");
  assert.deepEqual(posts.map(row => [row.state, row.head_sha, row.review_input_digest, row.review_source]), [
    ["success", HEAD, DIGEST, "github-comment"],
  ]);
  assert.equal(f.reviewers(), 0);
  assert.equal(ledger.some(row => row.step === "sweep.review_admitted" && row.pr_url === PR), false);
  assert.match(String(ledger.findLast(row => row.step === "sweep.disposed" && row.pr_url === PR)?.stand_down_reason),
    /recovered the exact-input verdict/);
});

test("a matching posted pass leaves the free slot for the next head in the same light pass", async (t) => {
  const f = fixture(t);
  const peer = unreviewedPeer(f.pr);
  const started: string[] = [];
  await withGhShim(routes({}), async (shim) => {
    await runSweepLightPass([{ ...f.pr, createdAt: at(20) }, { ...peer, createdAt: at(10) }], {
      ...f.deps, postReview: pr => { started.push(pr.prUrl); },
    }, oneLane);
    assert.equal(await drainInFlightReviews({ boundMs: 1000 }), 0);
    assert.deepEqual(started, [peer.prUrl]);
    assert.deepEqual(f.ledger().filter(row => row.step === "sweep.review_admitted").map(row => row.pr_url), [peer.prUrl]);
    assert.equal(shim.calls().filter(call => call.includes("/comments?per_page=100")).length, 1);
  });
});

test("W1-T17951 criterion 2: a light pass does not repeat a read that found no matching record until the head's status changes", async (t) => {
  const f = fixture(t);
  await holdOnlyReviewSlot(t, f);
  await withGhShim(routes({ edited: true }), async (shim) => {
    const reads = () => shim.calls().filter(call => call.includes("issues/42/comments?per_page=100")).length;
    await runSweepLightPass([f.pr], f.deps, oneLane);
    assert.equal(reads(), 1);
    await runSweepLightPass([f.pr], f.deps, oneLane);
    assert.equal(reads(), 1);
    await runSweepLightPass([{ ...f.pr, reviewVerdictPostedAt: at(3) }], f.deps, oneLane);
    assert.equal(reads(), 2);
  });
});

test("W1-T17951 criterion 3: invariant:light-pass-trusts-no-more — a light pass records nothing for a posted pass that does not match, and the head still waits for the fleet's own review", async (t) => {
  const f = fixture(t);
  const freeSlot = await holdOnlyReviewSlot(t, f);
  const otherInput = renderReviewEvidenceRecord({ ...ROW, review_input_digest: reviewInputDigest(HEAD, "edited") });
  await withGhShim(routes({ body: otherInput }), async (shim) => {
    await runSweepLightPass([f.pr], f.deps, oneLane);
    assert.equal(shim.calls().filter(call => call.includes("issues/42/comments?per_page=100")).length, 1);
    assert.equal(f.ledger().some(row => row.step === "review.posted"), false);
    assert.match(String(f.ledger().findLast(row => row.step === "sweep.disposed" && row.pr_url === PR)?.stand_down_reason),
      /not admitted this pass: semantic post-review admission bound 0/);
    assert.equal(f.reviewers(), 0);
    await freeSlot();
    await runSweepLightPass([f.pr], f.deps, oneLane);
    assert.equal(await drainInFlightReviews({ boundMs: 1000 }), 0);
    assert.equal(f.reviewers(), 1);
    assert.equal(f.ledger().some(row => row.step === "review.posted"), false);
  });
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
