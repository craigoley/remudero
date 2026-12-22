import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readLedgerLines } from "#src/lib/status.js";
import { readReviewEvidenceRecord, renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
import { withGhShim, type GhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW_MS = Date.now();
const at = (minutesAgo: number): string => new Date(NOW_MS - minutesAgo * 60_000).toISOString();
const PR = "https://github.com/acme/remudero/pull/42";
const HEAD = "a".repeat(40);
const CODE = "c".repeat(40);
const DIGEST = reviewInputDigest(HEAD, "The change works.");
const ADMIN = { login: "operator-person", type: "User" };
const ONE_LANE = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 };
const NO_ROOM = /^not admitted this pass: semantic post-review admission bound 0/;
const ROW = {
  pr_url: PR, head_sha: HEAD, review_input_digest: DIGEST, state: "success", reviewer_code_sha: CODE,
  capped: false, plan_only: false, partially_executed: false,
  decision_verdict: { criteria: [{ claim: "it works", proof: "unit test: it works", met: true, reason: "ran", proof_exec: "executed_pass" }] },
  unmet_criteria: [], reasons: [],
} as const;
const pull = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: 42, prUrl: PR, taskId: "W1-T17950", headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "success",
  checksState: "green", mergeState: "clean", priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0,
  autoMergeArmed: false, lastActivityAt: at(5), ...over,
});

interface Posted { body?: string; author?: { login: string; type: string }; statusBy?: string; state?: string; edited?: boolean; permission?: string; statusShape?: unknown; oid?: string; delaySeconds?: number }

/** Answers the real evidence reader's three GitHub reads from the shared `gh` shim. */
function answers(posted: Posted = {}): GhShimRoute[] {
  const { body = renderReviewEvidenceRecord(ROW), author = ADMIN, edited = false } = posted;
  return [
    { when: "issues/42/comments", delaySeconds: posted.delaySeconds, stdout: JSON.stringify([[{ id: 7, body, user: author, created_at: at(5),
      updated_at: edited ? at(4) : at(5) }]]) },
    { when: "/comments", stdout: "[[]]" },
    { when: "/permission", stdout: JSON.stringify({ permission: posted.permission ?? "admin" }) },
    { when: "api graphql", stdout: JSON.stringify(posted.statusShape ?? { data: { repository: { nameWithOwner: "acme/remudero",
      object: { oid: posted.oid ?? HEAD, status: { context: { context: "remudero-review", state: "SUCCESS", createdAt: at(6),
        description: `Verdict [review code ${CODE}]`, creator: { login: posted.statusBy ?? author.login, __typename: author.type } } } } } } }) },
  ];
}
const commentReads = (shim: GhShim): number => shim.calls().filter((call) => call.includes("issues/42/comments")).length;

function fixture(t: TestContext, reader: SweepDeps["readReviewEvidenceRecord"] = readReviewEvidenceRecord) {
  const ledgerPath = join(ownedFixtureDir(t, "t17950").dir, "ledger.ndjson");
  const reviewed: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "light-test", now: () => NOW_MS, readReviewEvidenceRecord: reader,
    postReview: (pr) => { reviewed.push(pr.prNumber); }, arm: () => "armed", close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
  };
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step && (row.pr_url === PR || row.pr_number === 42));
  return { deps, reviewed, rows };
}

const rejections = (rows: ReturnType<typeof fixture>["rows"]) =>
  rows("sweep.review_evidence_recovery_failed").filter((row) => row.outcome === "rejected");

/** Runs `body` while another pull request's review holds the only review lane. */
async function withNoRoom(t: TestContext, body: () => Promise<void>): Promise<void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const { deps } = fixture(t);
  const holder = runSweepLightPass([pull({ prNumber: 9, prUrl: "https://github.com/acme/remudero/pull/9", taskId: "W1-T9",
    headSha: "9".repeat(40), reviewInputDigest: undefined, reviewState: "none" })],
  { ...deps, postReview: async () => { started(); await gate; } }, ONE_LANE);
  await running;
  try { await body(); } finally { release(); await holder; }
}

test("W1-T17950 criterion 1: a light pass with no free review slot records a matching administrator pass and starts no reviewer", async (t) => {
  const { deps, reviewed, rows } = fixture(t);
  await withGhShim(answers(), () => withNoRoom(t, async () => { await runSweepLightPass([pull()], deps, ONE_LANE); }));
  assert.deepEqual(reviewed, []);
  const posted = rows("review.posted");
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.state, "success");
  assert.equal(posted[0]!.review_source, "github-comment");
  const disposed = readLedgerLines(deps.ledgerPath).filter((row) => row.step === "sweep.disposed" && row.pr_number === 42);
  assert.ok(disposed.length > 0);
  for (const row of disposed) assert.doesNotMatch(String(row.stand_down_reason), NO_ROOM);
});

test("W1-T17950 criterion 2: an adopted pass takes no review slot from the next pull request in the queue", async (t) => {
  const { deps, reviewed, rows } = fixture(t);
  const next = pull({ prNumber: 43, prUrl: "https://github.com/acme/remudero/pull/43", taskId: "W1-T43", headSha: "b".repeat(40),
    reviewInputDigest: reviewInputDigest("b".repeat(40), "Another change."), lastActivityAt: at(1) });
  // Both wait for the same kind of review, and #42 has waited longer, so an unread pass would give it the one slot.
  await withGhShim(answers(), () => runSweepLightPass([pull(), next], deps, ONE_LANE));
  assert.deepEqual(reviewed, [43]);
  assert.equal(rows("review.posted").length, 1);
  const queued = readLedgerLines(deps.ledgerPath).filter((row) => row.step === "sweep.disposed" && row.pr_number === 43);
  assert.ok(queued.length > 0);
  for (const row of queued) assert.doesNotMatch(String(row.stand_down_reason), /^not admitted this pass/);
});

test("W1-T17950 criterion 3: a posted pass that is not accepted is recorded with its reason once per head and is not read again until the pull request changes", async (t) => {
  const { deps, rows } = fixture(t);
  await withGhShim(answers({ edited: true }), (shim) => withNoRoom(t, async () => {
    await runSweepLightPass([pull()], deps, ONE_LANE);
    await runSweepLightPass([pull()], deps, ONE_LANE);
    assert.equal(commentReads(shim), 1);
    await runSweepLightPass([pull({ lastActivityAt: at(0) })], deps, ONE_LANE);
    assert.equal(commentReads(shim), 2);
  }));
  assert.deepEqual(rejections(rows).map((row) => [row.head_sha, row.reason]),
    [[HEAD, "the record was edited after it was posted"]]);
});

test("W1-T17950 criterion 4: two overlapping light passes record one posted pass once", async (t) => {
  let reads = 0;
  const { deps, reviewed, rows } = fixture(t, (pr, _read, onReject) => { reads++; return readReviewEvidenceRecord(pr, undefined, onReject); });
  // The slow comment read keeps both passes between their first ledger read and their write.
  await withGhShim(answers({ delaySeconds: 1 }), () => withNoRoom(t, async () => {
    await Promise.all([runSweepLightPass([pull()], deps, ONE_LANE), runSweepLightPass([pull()], deps, ONE_LANE)]);
  }));
  assert.equal(reads, 2);
  assert.deepEqual(reviewed, []);
  assert.equal(rows("review.posted").length, 1);
});

test("W1-T17950 criterion 5: invariant:unmatched-pass-waits-for-the-fleet — a posted pass that does not match still waits for the fleet's own review", async (t) => {
  const cases: Record<string, [Posted, string]> = {
    "not an administrator": [{ permission: "write" }, "the record is not a success posted by a repository administrator"],
    "another head": [{ body: renderReviewEvidenceRecord({ ...ROW, head_sha: "b".repeat(40) }) }, "the record names another head"],
    "another pull request": [{ body: renderReviewEvidenceRecord({ ...ROW, pr_url: `${PR}0` }) }, "the record names another pull request"],
    "another input": [{ body: renderReviewEvidenceRecord({ ...ROW, review_input_digest: reviewInputDigest(HEAD, "edited") }) },
      "the record judged another review input"],
    "another state": [{ body: renderReviewEvidenceRecord({ ...ROW, state: "failure" }) }, "the record's state differs from the review status"],
    "a damaged record": [{ body: renderReviewEvidenceRecord(ROW).replace("it works", "it worked") },
      "the record does not parse or its checksum differs"],
    "an unreadable status": [{ statusShape: {} }, "the review status could not be read"],
    "a status for another commit": [{ oid: "b".repeat(40) }, "the review status is for another commit"],
    "a status somebody else posted": [{ statusBy: "another-person" },
      "the review status has another state, poster or reviewer code, or is newer than the record"],
  };
  for (const [name, [posted, reason]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const { deps, reviewed, rows } = fixture(t);
      await withGhShim(answers(posted), () => withNoRoom(t, async () => { await runSweepLightPass([pull()], deps, ONE_LANE); }));
      assert.deepEqual(rows("review.posted"), []);
      assert.deepEqual(rejections(rows).map((row) => row.reason), [reason]);
      const disposed = readLedgerLines(deps.ledgerPath).filter((row) => row.step === "sweep.disposed" && row.pr_number === 42);
      assert.match(String(disposed.at(-1)?.stand_down_reason), NO_ROOM);
      await withGhShim(answers(posted), () => runSweepLightPass([pull()], deps, ONE_LANE));
      assert.deepEqual(reviewed, [42]);
    });
  }
});

test("W1-T17950 criterion 6: a failed evidence read adopts nothing and is tried again on the next light pass", async (t) => {
  let reads = 0;
  const { deps, rows } = fixture(t, async () => { reads++; throw new Error("HTTP 503"); });
  await withNoRoom(t, async () => {
    await runSweepLightPass([pull()], deps, ONE_LANE);
    await runSweepLightPass([pull()], deps, ONE_LANE);
  });
  assert.equal(reads, 2);
  assert.deepEqual([rows("review.posted"), rejections(rows)], [[], []]);
});
