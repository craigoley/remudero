import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildSweepEffects } from "#src/run-task.js";
import type { Config } from "#src/lib/config.js";
import { configureEscalationTriage, type IssueGateway, type OpenIssue } from "#src/lib/escalate.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runEscalationReconcile, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { buildEscalationReconcileCandidates } from "#src/lib/tick-read-worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const OWNER = "acme";
const REPO = "site";
const PR = 346;
const URL = `https://github.com/${OWNER}/${REPO}/pull/${PR}`;
const HEAD = "a".repeat(40);
const DIGEST = `v2:${"b".repeat(64)}`;
const MARKER = "sweep.owner_merge_wait.escalated";
const PLAN = { tasks: [], byId: new Map() };

function fixture(t: TestContext, recording = true) {
  const { dir } = ownedFixtureDir(t, "owner-merge-wait");
  const ledgerPath = join(dir, "ledger.ndjson");
  const opened: Array<OpenIssue & { body: string; labels: string[] }> = [];
  const closed: string[] = [];
  let listings = 0;
  let failCreate = false;
  const issues: IssueGateway = {
    create(title, body, labels) {
      if (failCreate) throw new Error("issue create unavailable");
      const number = 100 + opened.length;
      const url = `https://github.com/ops/private/issues/${number}`;
      opened.push({ number, url, title, body, labels });
      return url;
    },
    listOpen(label) { listings++; return opened.filter(issue => !closed.includes(issue.url) && issue.labels.includes(label)); },
    closeWithComment(url) { closed.push(url); },
  };
  configureEscalationTriage(undefined);
  const pr: OpenPrView = {
    prNumber: PR, prUrl: URL, headRefName: "field-trials/daily-field-note", headSha: HEAD,
    reviewInputDigest: DIGEST, reviewState: "success", checksState: "green", mergeState: "clean",
    mergeable: true, mergeableState: "clean", autoMergeArmed: false, unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date().toISOString(),
  };
  function post(view = pr, state: "success" | "failure" = "success") {
    const verdict = judgeReview([{ claim: "published", proof: "grep: published in note.md" }], {
      diff: "diff --git a/note.md b/note.md\n+published\n", report: "published", headCheckoutDir: dir,
      execProof: () => state === "success" ? "pass" : "fail",
    });
    appendLedger(ledgerPath, { run_id: "review", task_id: `PR-${PR}`, step: "review.posted", state,
      pr_url: URL, head_sha: view.headSha, review_input_digest: view.reviewInputDigest, decision_verdict: verdict,
      reviewer_code_sha: "c".repeat(40), reviewer_outcome: state, capped: false, plan_only: false });
  }
  const effects = buildSweepEffects({
    owner: OWNER, repo: REPO, repoRoot: dir, localRepoName: REPO, config: { root: dir } as Config,
    ledgerPath, runId: "owner-wait-sweep", plan: PLAN, log: () => {}, issuesImpl: recording ? issues : undefined,
    reviewerCodeFreshnessImpl: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
  });
  const actions: string[] = [];
  const run = async (views = [pr], enabled = true, dryRun = false) => {
    actions.length = 0;
    await withLiveWritesAllowed(() => runSweep(views, {
      ownerMergeWait: enabled ? (effects as Partial<SweepDeps>).ownerMergeWait : undefined, ledgerPath, runId: "owner-wait-sweep", dryRun,
      arm: () => { actions.push("arm"); }, close: () => { actions.push("close"); },
      dispatchFix: () => { actions.push("fix"); }, escalate: () => { actions.push("escalate"); },
      postReview: () => { actions.push("review"); }, reviewerCodeAdvance: undefined,
    }, DEFAULT_SWEEP_POLICY));
    return readLedgerLines(ledgerPath).filter(row => row.step === "sweep.disposed").slice(-views.length)
      .map(row => ({ disposition: row.disposition, blocker: row.blocker, reason: row.reason }));
  };
  return { pr, post, run, actions, ledgerPath, issues, opened, closed,
    rows: () => readLedgerLines(ledgerPath), markers: () => readLedgerLines(ledgerPath).filter(row => row.step === MARKER),
    listings: () => listings, failCreate: (value: boolean) => { failCreate = value; } };
}

test("W1-T16846 criterion 1: a reviewed owner-merge wait opens one manual needs-human item", async t => {
  const f = fixture(t);
  f.post();
  const [disposed] = await f.run();
  assert.equal(disposed?.disposition, "wait");
  assert.equal(disposed?.blocker, "operator-hold");
  assert.equal(f.opened.length, 1);
  const issue = f.opened[0]!;
  assert.ok(issue.labels.includes("needs-human"));
  assert.match(issue.body, /\*\*Class:\*\* MANUAL/);
  assert.match(issue.body, /\*\*Task:\*\* PR-346/);
  assert.ok(issue.body.includes(URL));
  assert.ok(issue.body.includes(HEAD));
  assert.deepEqual(f.markers().map(row => [row.pr_url, row.head_sha, row.issue_url, row.delivered]),
    [[URL, HEAD, issue.url, true]]);
  assert.deepEqual(f.actions, []);
});

test("W1-T16846 criterion 2: repeated passes and ledger rotation retain per-head delivery dedup", async t => {
  const f = fixture(t);
  f.post();
  await f.run();
  const listings = f.listings();
  assert.ok(listings > 0, "the first delivery consulted the issue corpus");
  await f.run();
  await f.run();
  assert.equal(f.listings(), listings);
  assert.equal(f.opened.length, 1);
  assert.equal(f.markers().length, 1);
  appendLedger(f.ledgerPath, { run_id: "noise", task_id: "SWEEP", step: "fixture.padding", detail: "x".repeat(120_000) });
  assert.equal(rotateLedger(f.ledgerPath, { ceilingBytes: 100_000, smoothingWindowMs: 0 }).rotated, true);
  assert.equal(f.markers().length, 1);
  await f.run();
  assert.equal(f.opened.length, 1);
  assert.equal(f.listings(), listings);
});

test("the owner-wait effect's default gateway shells out to the routed issue repository", async t => {
  const prior = process.env.RMD_ESCALATION_REPOSITORY;
  process.env.RMD_ESCALATION_REPOSITORY = "ops/private";
  try {
    await withGhShim([
      { when: "issue create", stdout: "https://github.com/ops/private/issues/123" },
      { when: "/issues?", stdout: "[]" },
    ], async gh => {
      const f = fixture(t, false);
      f.post();
      await f.run();
      assert.deepEqual(f.markers().map(row => [row.issue_url, row.delivered]),
        [["https://github.com/ops/private/issues/123", true]]);
      const creates = gh.calls().filter(call => call.startsWith("issue create"));
      assert.equal(creates.length, 1);
      assert.ok(creates[0]!.includes("--repo ops/private"));
      assert.ok(creates[0]!.includes(URL));
    });
  } finally {
    if (prior === undefined) delete process.env.RMD_ESCALATION_REPOSITORY;
    else process.env.RMD_ESCALATION_REPOSITORY = prior;
  }
});

test("W1-T16846 criterion 3: a newly reviewed head opens a new issue and supersedes the old head", async t => {
  const f = fixture(t);
  f.post();
  await f.run();
  const next = { ...f.pr, headSha: "d".repeat(40), reviewInputDigest: `v2:${"e".repeat(64)}` };
  await f.run([{ ...next, reviewState: "none" }]);
  assert.equal(f.opened.length, 1);
  f.post(next);
  await f.run([next]);
  assert.equal(f.opened.length, 2);
  assert.ok(f.opened[1]!.body.includes(next.headSha));
  assert.deepEqual(f.closed, [f.opened[0]!.url]);
  const superseded = f.rows().filter(row => row.step === "escalation.superseded");
  assert.deepEqual(superseded.map(row => [row.superseded_issue_url, row.new_issue_url, row.delivered]),
    [[f.opened[0]!.url, f.opened[1]!.url, true]]);
});

test("W1-T16846 criterion 4: production reconcile candidates leave open PRs live and close merged or closed PRs", async t => {
  for (const terminal of ["MERGED", "CLOSED"]) {
    await t.test(terminal, async sub => {
      const f = fixture(sub);
      f.post();
      await f.run();
      assert.equal(f.opened.length, 1);
      const reconcile = async (state: string) => {
        const candidates = buildEscalationReconcileCandidates(OWNER, REPO, PLAN, f.ledgerPath, () => {}, {
          issues: f.issues, evidenceRootFor: () => undefined,
          github: { prByRef: (number: number) => ({ number, url: URL, state }),
            prByTrailer: () => undefined, mergedNewestFirst: () => [] } as never,
        });
        return withLiveWritesAllowed(() => runEscalationReconcile(candidates, {
          ledgerPath: f.ledgerPath, runId: "reconcile", closeIssue: (url, comment) => f.issues.closeWithComment!(url, comment),
        }));
      };
      assert.equal((await reconcile("OPEN")).results[0]?.outcome, "left-live");
      assert.deepEqual(f.closed, []);
      assert.equal((await reconcile(terminal)).closed, 1);
      assert.deepEqual(f.closed, [f.opened[0]!.url]);
      assert.equal((await reconcile(terminal)).closed, 0);
    });
  }
});

test("W1-T16846 criterion 5: only the owner merge wait escalates and failed delivery retries without changing dispositions", async t => {
  const cases: Partial<OpenPrView>[] = [
    { reviewState: "pending" }, { reviewState: "failure" }, { reviewState: "none" },
    { checksState: "red" }, { checksState: "pending" }, { checksState: "none" },
    { mergeState: "dirty", mergeable: false, mergeableState: "dirty" },
    { headRefName: "daily-field-note" }, { headRefName: "run-unfiled-1790000000000", taskId: "unfiled" },
    { headSha: "f".repeat(40) }, { reviewInputDigest: `v2:${"f".repeat(64)}` },
    { reviewInputDigest: undefined },
  ];
  for (const over of cases) {
    const f = fixture(t);
    f.post();
    const view = { ...f.pr, ...over };
    const control = fixture(t);
    control.post();
    const before = await control.run([view], false);
    const actions = [...control.actions];
    assert.deepEqual(await f.run([view]), before, JSON.stringify(over));
    assert.deepEqual(f.actions, actions);
    assert.equal(f.opened.length, 0);
    assert.deepEqual(f.markers(), []);
    assert.equal(f.listings(), 0);
  }
  const f = fixture(t);
  f.post();
  const before = await f.run([f.pr], false);
  assert.deepEqual(f.markers(), []);
  await f.run([f.pr], true, true);
  assert.deepEqual(f.markers(), []);
  f.failCreate(true);
  const following = { ...f.pr, prNumber: PR + 1, prUrl: `${URL}1`, reviewState: "none" as const };
  const disposed = await f.run([f.pr, following]);
  assert.deepEqual(disposed[0], before[0]);
  assert.equal(disposed.length, 2, "the pass continued after the create failure");
  assert.ok(f.actions.includes("review"));
  assert.deepEqual(f.markers().map(row => row.delivered), [false]);
  f.failCreate(false);
  assert.deepEqual(await f.run(), before);
  assert.deepEqual(f.markers().map(row => row.delivered), [false, true]);
  assert.equal(f.opened.length, 1);
  assert.deepEqual(f.actions, []);
});
