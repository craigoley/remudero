// A REVIEW'S HEAD CHECK LEAVES THE DAEMON LOOP FREE.
//
// The daemon runs reviews and fix rungs in-process. Each review and each fix rung's task-contract read first asked
// GitHub for the PR's head through the synchronous REST read, holding the loop for the whole `gh` call
// (416 waits, about 11 s an hour, on 2026-12-15). The read is now awaited; these tests prove it lets the loop turn,
// keeps its empty-head refusal, and that the review really awaits the head its host hands back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { readHeadShaRestAsync } from "#src/lib/arm-auto-merge.js";
import type { WorkerResult } from "#src/lib/worker.js";
import type { Config } from "#src/lib/config.js";

const HEAD = "1eadf5a0000000000000000000000000000000ab";
const PR_URL = "https://github.com/acme/remudero/pull/22431";

/** A REST reader that answers on a later loop turn, as the awaited `gh` child does. */
function laterReader(row: unknown, seen: string[][] = []) {
  return (args: string[]) => {
    seen.push(args);
    return new Promise<unknown>((resolve) => setImmediate(() => resolve(row)));
  };
}

test("an awaited head-sha read keeps the daemon loop turning and returns the PR's head", async () => {
  let turns = 0;
  let spinning = true;
  const spin = () => { if (!spinning) return; turns += 1; setImmediate(spin); };
  setImmediate(spin);
  const seen: string[][] = [];
  const head = await readHeadShaRestAsync(PR_URL, laterReader({ head: { sha: HEAD } }, seen));
  spinning = false;
  assert.equal(head, HEAD);
  assert.ok(turns > 0, `the loop turned while the head was read (turns: ${turns})`);
  assert.equal(seen.length, 1, "one REST read");
  assert.ok(seen[0]!.some((arg) => arg.includes("repos/acme/remudero/pulls/22431")), `the read addresses the PR over REST: ${seen[0]!.join(" ")}`);
});

test("an awaited head-sha read still refuses a PR that returns no head", async () => {
  await assert.rejects(readHeadShaRestAsync(PR_URL, laterReader({ head: {} })), /returned no head sha/);
  await assert.rejects(readHeadShaRestAsync("not-a-pr-url", laterReader({ head: { sha: HEAD } })), /cannot resolve owner\/repo\/number/);
});

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }

test("a review awaits the head its host reads, so an awaited host read names the real head", async () => {
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const host: ReviewCommandHost = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
    JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: (event) => event,
    ledgeredNonDispatchSpawn: unexpected,
    lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set<string>(),
    materializeReviewWorktree: unexpected,
    readHeadShaRest: (prUrl) => new Promise<string>((resolve) => setImmediate(() => resolve(prUrl === PR_URL ? HEAD : "wrong-pr"))),
    readMainPlanTreeSha: unexpected,
    realDeps: unexpected,
    reviewPostedDescription: (verdict) => verdict.summary,
    reviewWorkerLockId: (runId) => runId,
    reviewerClockBoundMs: () => 60_000,
    reviewSubjectGit: unexpected,
  };
  // A task whose narrative is unavailable stands the review down at once, carrying the head it read.
  const verdict = await runReview(host, {
    owner: "acme", repo: "remudero", prUrl: PR_URL,
    task: { id: "PR-22431", acceptance: [], narrativeUnavailable: true },
    report: "REPORT",
    settingsFile: "/dev/null",
    config: { claudeBin: "/bin/true", root: "/nonexistent" } as Config,
    log: (step: string, extra: Record<string, unknown> = {}) => { rows.push({ step, extra }); },
    say: () => {},
    account: (r: WorkerResult) => r,
    ledgerPath: "/nonexistent/ledger.ndjson",
    runId: "head-check-awaited",
    shadow: true,
  } as unknown as Parameters<typeof runReview>[1]);
  assert.equal(verdict.headSha, HEAD, "the verdict names the awaited head, not a pending read");
  const skipped = rows.find((row) => row.step === "review.reviewer.skipped");
  assert.equal(skipped?.extra.head_sha, HEAD, "the stand-down row names the awaited head");
});
