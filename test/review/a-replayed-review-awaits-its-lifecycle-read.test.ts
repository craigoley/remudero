import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { GhJsonUnreadableResponseError, ghReadCadenceStampPath, stampGhRead, withDaemonGhTransportFloor } from "#src/lib/github-transport.js";
import { REVIEW_CONTEXT, reviewInputDigest } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { withGhShim, type GhShimEvent, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { restoreProcessEnv } from "#test/helpers/process-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const REPO = "audit/fixture-target";
const PR = `https://github.com/${REPO}/pull/7`;
const PULL = `api repos/${REPO}/pulls/7`;
const STATUS = `api repos/${REPO}/commits/${HEAD}/status`;
const BINDING = `api repos/${REPO}/branches/main/protection/required_status_checks`;
const BODY = "## Acceptance\n- works | grep: works in src/app.ts\n";
const INPUT = reviewInputDigest(HEAD, BODY);
const OPEN = {
  number: 7, state: "open", html_url: PR, body: BODY, merged_at: null,
  head: { sha: HEAD, ref: "topic", repo: { full_name: REPO } }, base: { ref: "main" },
};
const VERDICT = {
  state: "success", headSha: HEAD, reviewerOutcome: "success", keywordOnly: false,
  criteria: [{ claim: "works", proof: "grep: works in src/app.ts", met: true, reason: "executed", proof_exec: "executed_pass" }],
  testTheater: false, summary: "recorded verdict", floorDegraded: false, capped: false, planOnly: false,
  decisionDisposition: "replayed", reviewDecisionDigest: "b".repeat(64),
} satisfies Awaited<ReturnType<NonNullable<ReviewCommandDeps["runReview"]>>>;

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "replay-lifecycle");
  const saved = { ...process.env };
  t.after(() => restoreProcessEnv(saved));
  for (const key of ["RMD_SELECTED_INSTANCE_REGISTRY", "RMD_INSTANCE_REGISTRY", "RMD_INSTANCE_REGISTRY_DIGEST",
    "RMD_INSTANCE_REGISTRY_FILE_BINDING", "REMUDERO_RUN_ID", "REMUDERO_REVIEWER_LOGIN", "REMUDERO_REVIEWER_TOKEN",
    "GH_TOKEN", "GITHUB_TOKEN"]) delete process.env[key];
  Object.assign(process.env, {
    RMD_GH_CACHE_HOME: join(root, "gh-cache"), RMD_GH_TRANSPORT_FLOOR: "advisory",
    RMD_GH_COOLDOWN_S: "0", RMD_GH_SHARED_READ_GAP_MS: "100",
  });
  mkdirSync(process.env.RMD_GH_CACHE_HOME!, { recursive: true });

  const ledger = writeLedger([{
    run_id: "original", task_id: "PR-7", step: "review.posted", pr_url: PR, head_sha: HEAD, state: "success",
    review_input_digest: INPUT, review_decision_digest: VERDICT.reviewDecisionDigest, decision_verdict: VERDICT,
  }], { dir: join(root, "state") });
  const reads: string[] = [];
  const arms: string[] = [];
  let replays = 0;
  let callsAtHeartbeat: string[] | undefined;
  let events: GhShimEvent[] = [];
  const run = async (lifecycle: Omit<GhShimRoute, "when">, options: { pinnedApp?: boolean; lostClaim?: boolean } = {}) => {
    const statusPost = `repos/${REPO}/statuses/${HEAD}`;
    const evidenceComment = `repos/${REPO}/issues/7/comments`;
    return await withGhShim([
      { when: PULL, ...lifecycle },
      { when: statusPost, stdout: "{}" },
      { when: evidenceComment, stdout: "{}" },
      { when: "", stderr: "unexpected private gh invocation", exit: 93 },
    ], async (shim) => {
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const host = {
        acceptedReviewAttemptId: () => undefined,
        liveWorkerRunIds: new Set<string>(),
        reviewWorkerLockId: (runId: string) => runId,
        realDeps: () => ({ reviewWorktree: { fetch: () => assert.fail("unexpected worktree fetch") } }),
        reviewPostedDescription: () => VERDICT.summary,
      } as unknown as ReviewCommandHost;
      try {
        return await withDaemonGhTransportFloor(() => reviewCommand(host, "7", ["--repo", REPO], {
          resolveOwnerRepo: () => ({ owner: "fallback", repo: "wrong-target" }),
          loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/false" }) as Config,
          enforceReviewSubjectCheckout: false,
          fetchView: (args) => {
            const call = args.join(" ");
            if (call === PULL) return OPEN;
            reads.push(call);
            if (call === STATUS) return { statuses: [
              { context: REVIEW_CONTEXT, state: "pending", creator: { login: "fixture-reviewer", type: "User" } },
            ] };
            assert.equal(call, BINDING);
            return { checks: [{ context: REVIEW_CONTEXT, app_id: options.pinnedApp ? 42 : null }] };
          },
          fetchHead: () => {},
          materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
          postReviewPending: async () => ({ posted: false }),
          readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
          reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
          runReview: async ({ runId, prUrl }) => {
            replays++;
            assert.equal(prUrl, PR);
            // This seam supplies the already judged verdict to the real CLI replay branch.
            if (options.lostClaim) ledger.append([{
              step: "review.pending_posted", run_id: "replacement", took_over_run_id: runId, head_sha: HEAD, pr_url: PR,
            }]);
            const stamp = ghReadCadenceStampPath()!;
            stampGhRead(stamp, "advisory\n", Date.now() + 20_000);
            assert.ok(statSync(stamp).mtimeMs > Date.now(), "the private foreign stamp leaves admission pending");
            heartbeat = setInterval(() => {
              // Observe the actual cadence wait. Earlier command awaits cannot satisfy this assertion.
              if (!existsSync(`${stamp}.lock`)) return;
              callsAtHeartbeat = shim.calls();
              clearInterval(heartbeat);
            }, 1);
            return { ...VERDICT };
          },
          arm: (prUrl) => { arms.push(prUrl); return "armed"; },
          disarm: () => assert.fail("unexpected disarm"),
        }));
      } finally {
        clearInterval(heartbeat);
        events = shim.events();
      }
    });
  };
  const calls = () => events.filter((event) => event.phase === "start").map((event) => event.args.join(" "));
  return {
    run,
    reads, arms,
    rows: () => readLedgerLines(ledger.path).slice(1),
    calls,
    assertLifecycleWait: () => {
      assert.equal(replays, 1);
      assert.deepEqual(callsAtHeartbeat, [], "a heartbeat ran inside the admission wait before any CLI child");
      assert.deepEqual(calls().filter((call) => call.startsWith("api ") && call.includes("/pulls/")), [PULL]);
      const lifecycle = events.filter((event) => event.args.join(" ") === PULL);
      assert.deepEqual(lifecycle.map((event) => event.phase), ["start", "end"]);
      assert.equal(lifecycle[0]!.id, lifecycle[1]!.id);
    },
  };
}

test("W1-T11664 criterion 1: a replay waits for one qualified lifecycle child before restoring an owned status", async (t) => {
  const f = fixture(t);
  assert.equal(await f.run({ stdout: JSON.stringify(OPEN) }), 0);
  f.assertLifecycleWait();
  assert.deepEqual(f.reads, [STATUS, BINDING]);
  const [lifecycle, post, comment] = f.calls();
  assert.equal(lifecycle, PULL);
  assert.match(post!, new RegExp(`^api -X POST repos/${REPO}/statuses/${HEAD} .*state=success`));
  assert.match(comment!, new RegExp(`^api --method POST repos/${REPO}/issues/7/comments `));
  assert.equal(f.calls().length, 3);
  assert.deepEqual(f.arms, [PR]);
  const restored = f.rows().filter((row) => row.step === "review.posted");
  assert.equal(restored.length, 1);
  assert.equal(restored[0]!.status_recovered, true);
  assert.equal(restored[0]!.state, "success");
  assert.equal(restored[0]!.pr_url, PR);
  assert.equal(restored[0]!.head_sha, HEAD);
  assert.equal(restored[0]!.review_input_digest, INPUT);
  assert.equal(restored[0]!.review_decision_digest, VERDICT.reviewDecisionDigest);
  assert.deepEqual(restored[0]!.status_publisher, { requiredAppId: null, posterLogin: "fixture-reviewer", source: "legacy" });
});

test("W1-T11664 criterion 2: terminal and unreadable replays keep their outcomes and stop publication", async (t) => {
  const assertNoEffects = (f: ReturnType<typeof fixture>, calls = [PULL]) => {
    assert.deepEqual(f.calls(), calls, "no additional child, status or comment");
    assert.deepEqual(f.arms, []);
    assert.equal(f.rows().some((row) => row.step === "review.posted"), false);
  };

  for (const state of ["closed", "merged"] as const) await t.test(state, async (caseTest) => {
    const f = fixture(caseTest);
    const row = { ...OPEN, state: "closed", merged: state === "merged" };
    assert.equal(await f.run({ stdout: JSON.stringify(row) }), 2);
    f.assertLifecycleWait();
    assertNoEffects(f);
    assert.deepEqual(f.reads, []);
    assert.match(String(f.rows().find((entry) => entry.step === "review.post_refused")?.reason), new RegExp(`PR is already ${state}`));
  });

  await t.test("denied", async (caseTest) => {
    const f = fixture(caseTest);
    await assert.rejects(f.run({ stderr: "gh: authentication denied (HTTP 403)", exit: 1 }), {
      code: 1, stderr: /authentication denied \(HTTP 403\)/,
    });
    f.assertLifecycleWait();
    assertNoEffects(f);
    assert.deepEqual(f.reads, []);
  });

  await t.test("malformed JSON", async (caseTest) => {
    const f = fixture(caseTest);
    await assert.rejects(f.run({ stdout: "not-json" }), GhJsonUnreadableResponseError);
    f.assertLifecycleWait();
    assertNoEffects(f);
    assert.deepEqual(f.reads, []);
  });

  await t.test("required publisher mismatch", async (caseTest) => {
    const f = fixture(caseTest);
    assert.equal(await f.run({ stdout: JSON.stringify(OPEN) }, { pinnedApp: true }), 2);
    f.assertLifecycleWait();
    assertNoEffects(f);
    assert.deepEqual(f.reads, [STATUS, BINDING]);
    assert.match(String(f.rows().find((row) => row.step === "review.post_refused")?.reason), /required review publisher mismatch/);
  });

  await t.test("review claim taken over", async (caseTest) => {
    const f = fixture(caseTest);
    assert.equal(await f.run({ stdout: JSON.stringify(OPEN) }, { lostClaim: true }), 2);
    assertNoEffects(f, []);
    assert.deepEqual(f.reads, []);
    const refusal = f.rows().find((row) => row.step === "review.post_refused");
    assert.equal(refusal?.reason, "claim_lost");
    assert.equal(refusal?.taken_over_by_run_id, "replacement");
  });
});
