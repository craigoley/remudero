import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { armAutoMergeDetailedAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { configPath, type Config } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { OWN_FILES_HOLD_MIN_LAPS } from "#src/lib/own-files-hold.js";
import { readReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TASK = "W1-T17279";
const HEAD = "a".repeat(40);
const CODE = "b".repeat(40);
const PR = "https://github.com/acme/remudero/pull/42";
const HOLDER = "https://github.com/acme/remudero/pull/41";
const FILE = "src/example.ts";
const PASS = { step: "review.posted", pr_url: PR, task_id: TASK, head_sha: HEAD, state: "success", capped: false };
const MINUTE = 60_000;
const modes = ["arm", "enqueue", "direct merge"] as const;

function mergeEffects(ledgerPath: string, mode: typeof modes[number], headSha = HEAD, requireSweepLedger = true) {
  const writes: string[] = [];
  const messages: string[] = [];
  const deps: ArmDeps<true> = {
    requireSweepLedger: requireSweepLedger ? true : undefined,
    ledgerLines: () => readLedgerLines(ledgerPath),
    headSha: () => headSha,
    readMergeFacts: () => ({ behindBy: 0, mergeable: "MERGEABLE", mergeableState: "clean" }),
    readOwnFiles: () => ({ prFiles: [FILE] }),
    mergeQueue: () => mode === "enqueue",
    armAuto: () => {
      writes.push("arm");
      if (mode !== "arm") throw new Error("Pull request is in clean status");
    },
    enqueue: () => { writes.push("enqueue"); },
    mergeDirect: () => { writes.push("direct merge"); },
    disableAuto: () => assert.fail("unexpected disarm"),
    say: (message) => { messages.push(message); },
  };
  return { deps, writes, messages };
}

test("a ledger with no sweep row withholds the arm, the enqueue and the direct merge, and says the fleet will merge it", async (t) => {
  const ledger = writeLedger([PASS, { step: "sweep.pass" }], { scope: t });
  for (const mode of modes) {
    const { deps, writes, messages } = mergeEffects(ledger.path, mode);
    const result = await armAutoMergeDetailedAsync(PR, TASK, deps);
    assert.deepEqual(writes, [], mode);
    assert.equal(result.outcome, "direct-merge-preflight-refused", mode);
    assert.equal(result.directMergePreflight?.remedy, "retry-later", mode);
    assert.equal(result.directMergePreflight?.reason, "fleet_ledger_missing", mode);
    assert.match(messages.join("\n"), /no sweep row in the local fleet ledger.*verdict is posted.*fleet will merge it/);
  }
});

async function publishReview(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "review-without-sweep");
  const checkout = gitRepo({ scope: t, seedCommit: false });
  writeFileSync(join(checkout.dir, "a.ts"), "new\n");
  checkout.git("add", "a.ts");
  checkout.git("commit", "-qm", "add fixture value");
  const head = checkout.git("rev-parse", "HEAD");
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const priorHome = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
  });
  const config = { root, claudeBin: "/bin/true" } as Config;
  const settings = configPath();
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(settings, JSON.stringify(config));
  const ledger = writeLedger([], { dir: dirname(ledgerPathFor(config)) });
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
    readHeadShaRest: () => head,
    reviewerClockBoundMs: () => 120_000,
    reviewPostedDescription: () => "Fixture verdict",
  } as unknown as ReviewCommandHost;
  const report = "a.ts contains the new value.";
  const pull = { state: "open", merged: false, body: report, head: { sha: head } };
  return withGhShim([
    { when: "pulls/42/files", stdout: JSON.stringify([{ filename: FILE }]) },
    { when: "pulls/42", stdout: JSON.stringify(pull) },
    { when: "/statuses?", stdout: "[[]]" },
    { when: "/status", stdout: '{"statuses":[]}' },
    { when: "pr diff", stdout: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n" },
  ], async (gh) => {
    const verdict = await withLiveWritesAllowed(() => runReview(host, {
      owner: "acme", repo: "remudero", prUrl: PR,
      task: { id: TASK, acceptance: [{ claim: "a.ts contains the new value", proof: "grep: new in a.ts" }] },
      report, settingsFile: settings, config, headCheckoutDir: checkout.dir,
      ledgerPath: ledger.path, runId: "review-test",
      log: (step, row) => ledger.append([{ ts: new Date().toISOString(), task_id: TASK, run_id: "review-test", ...row, step }]),
      say: () => {}, account: (result) => result, disarm: () => "not-armed",
      reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 1, contextBudget: 120_000 },
      reviewerSpawnWorker: async () => ({
        sessionId: "judge", costUsd: 0, numTurns: 1, text: "REVIEW_VERDICT 1: PASS (a.ts contains the new value)",
        blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, exit: { kind: "exit", code: 0 },
        permissionDenials: [], childEnvKeys: [], model: "sonnet", provider: "codex", servedModel: "fixture", effort: "medium",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, usage: {}, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
      }),
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
    }));
    return { head, verdict, calls: gh.calls(), rows: readLedgerLines(ledger.path) };
  });
}

test("the withheld merge leaves the passed verdict in place for the fleet's own pass", async (t) => {
  const { head, verdict, calls, rows } = await publishReview(t);
  assert.equal(verdict.state, "success", verdict.summary);
  assert.equal(verdict.verdictWithheld, undefined);
  const posted = rows.find(row => row.step === "review.posted");
  assert.ok(posted, JSON.stringify(rows.filter(row => row.step === "review.post_refused" || row.step === "review.post_failed")));
  assert.equal(posted.head_sha, head);
  assert.equal(posted.state, "success");
  const statusWrites = calls.filter(call => call.includes(`/statuses/${head}`));
  assert.match(statusWrites.at(-1) ?? "", /context=remudero-review.*state=success|state=success.*context=remudero-review/);
  assert.ok(!calls.some(call => call.startsWith("pr merge ") || call.includes("pulls/42/merge")));
  const deferred = rows.find(row => row.step === "automerge.direct_merge_preflight_refused");
  assert.equal(deferred?.reason, "fleet_ledger_missing");
  assert.equal(deferred?.remedy, "retry-later");

  const commentIndex = calls.findIndex(call => call.includes("POST repos/acme/remudero/issues/42/comments"));
  assert.ok(commentIndex >= 0);
  const body = calls.slice(commentIndex, commentIndex + 3).join("\n").split("body=")[1]!;
  const at = String(posted.ts);
  const fleet = writeLedger([{ ts: at, step: "sweep.summary" }], { scope: t });
  const pr: OpenPrView = {
    prNumber: 42, prUrl: PR, taskId: TASK, headSha: head, reviewInputDigest: String(posted.review_input_digest),
    reviewState: "success", checksState: "green", mergeState: "clean", priorReviewAttemptsForInput: 0,
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: at,
  };
  const { deps: armDeps, writes } = mergeEffects(fleet.path, "arm", head, false);
  let reviews = 0;
  const deps: SweepDeps = {
    ledgerPath: fleet.path, runId: "sweep-test", readReviewEvidenceRecord,
    postReview: () => { reviews++; },
    arm: (candidate) => armAutoMergeDetailedAsync(candidate.prUrl, candidate.taskId, armDeps).then(result => result.outcome),
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"),
  };
  const status = { context: "remudero-review", state: "SUCCESS", createdAt: at,
    description: `Fixture verdict [review code ${CODE}]`, creator: { login: "remudero-fleet", __typename: "Bot" } };
  const comments = [[{ id: 42, body, user: { login: "remudero-fleet[bot]", type: "Bot" }, created_at: at, updated_at: at }]];
  await withGhShim([
    { when: "issues/42/comments?per_page=100", stdout: JSON.stringify(comments) },
    { when: "api graphql", stdout: JSON.stringify({ data: { repository: { nameWithOwner: "acme/remudero",
      object: { oid: head, status: { context: status } } } } }) },
  ], () => runSweep([pr], deps));
  const recovered = readLedgerLines(fleet.path).filter(row => row.step === "review.posted");
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.review_source, "github-comment");
  assert.equal(recovered[0]?.head_sha, head);
  assert.equal(recovered[0]?.state, "success");
  await runSweep([{ ...pr, priorReviewAttemptsForInput: recovered.length }], deps);
  assert.deepEqual(writes, ["arm"]);
  assert.equal(reviews, 0);
});

test("a ledger that holds a sweep row arms and merges as before, and still waits for a live own-file hold", async (t) => {
  const now = Date.now();
  const at = (minutes: number) => new Date(now - minutes * MINUTE).toISOString();
  for (const step of ["sweep.summary", "sweep.disposed"]) {
    const ledger = writeLedger([PASS], { scope: t });
    const startup = mergeEffects(ledger.path, "arm");
    assert.equal((await armAutoMergeDetailedAsync(PR, TASK, startup.deps)).directMergePreflight?.reason, "fleet_ledger_missing");
    ledger.append([{ step, ts: at(60 * 24 * 14), pr_number: 99 }]);
    for (const mode of modes) {
      const { deps, writes } = mergeEffects(ledger.path, mode);
      const result = await armAutoMergeDetailedAsync(PR, TASK, deps);
      assert.equal(result.outcome, mode === "direct merge" ? "direct-merged" : "armed", step);
      assert.deepEqual(writes, mode === "arm" ? [mode] : ["arm", mode], step);
    }

    const laps = Array.from({ length: OWN_FILES_HOLD_MIN_LAPS }, (_, index) => {
      const pr_url = `https://github.com/acme/remudero/pull/${100 + index}`;
      const before = 60 + index * 30;
      return [
        { step: "automerge.direct_merge_updated", pr_url, ts: at(before), prior_head_sha: HEAD, reason: "main_changed_own_files" },
        { step: "automerge.armed", pr_url, ts: at(before - 20) },
      ];
    }).flat();
    ledger.append([...laps, { step: "automerge.direct_merge_updated", pr_url: HOLDER, ts: at(1),
      prior_head_sha: HEAD, reason: "main_changed_own_files", own_files_cause: "overlap", own_files: [FILE] },
      { step: "review.posted", pr_url: HOLDER, ts: at(0), head_sha: CODE, state: "success", capped: false }]);
    for (const mode of modes) {
      const { deps, writes } = mergeEffects(ledger.path, mode);
      const held = await armAutoMergeDetailedAsync(PR, TASK, deps);
      assert.equal(held.directMergePreflight?.reason, "own_files_held", mode);
      assert.equal(held.directMergePreflight?.ownFilesHeldBy, HOLDER, mode);
      assert.deepEqual(held.directMergePreflight?.ownFilesHeldFiles, [FILE], mode);
      assert.deepEqual(writes, [], mode);
    }
  }
});
