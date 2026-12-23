/**
 * W1-T18427: a review run whose process died gives its claim up at any age.
 *
 * OBSERVED 2026-12-23 on a product pull request: a run claimed the head at 14:28Z, last beat at 14:50Z and died with its
 * daemon. The sweep called its owner proven dead on every pass, but each new review stood down on that claim. The lock
 * asked whether the owner was dead only while the claim was under 42 minutes old. Past that the last heartbeat alone
 * decided, and it stayed fresh for the product's measured silence bound of 106 minutes.
 *
 * Owner liveness is the real reading of real process ids here; only the clock and GitHub are fixtures.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { test, type TestContext } from "node:test";
import {
  postReviewPending, reviewInputDigest, REVIEW_CONTEXT, REVIEW_ENGINE_REVISION, REVIEW_HEARTBEAT_STEP, REVIEW_LOCK_TTL_MS,
} from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const PR_NUMBER = 4474;
const PR_URL = `https://github.com/acme/product/pull/${PR_NUMBER}`;
const HEAD = "1d57da8ea0f19c9575fb8cf2d731a66841e5b1c0";
const TASK = "W1-T16296";
const BODY = `Remudero-Task: ${TASK}`;
const CLAIM_RUN = `review-PR${PR_NUMBER}-1798036103544`;
const NEXT_RUN = `review-PR${PR_NUMBER}-1798039140849`;
/** Older than the lock's 42 minutes, younger than the product's silence bound. */
const OLD = 50;

interface Owner { pid?: number; startedAt?: string; host?: string }

/** A process id that ran on this machine and has exited. */
function exitedPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(child.status, 0, "fixture assumption: the owner process ran and exited");
  return child.pid;
}

/** An owner that is this very process. Its start is stamped now, because a recorded start older than the process reads as a
 *  reused process id. The claim's own age comes from its row's `ts`. */
const liveOwner = (): Owner => ({ pid: process.pid, startedAt: new Date().toISOString(), host: hostname() });
const deadOwner = (): Owner => ({ pid: exitedPid(), startedAt: new Date().toISOString(), host: hostname() });

function claimRow(runId: string, headSha: string, prUrl: string, minutes: number, owner: Owner): Record<string, unknown> {
  return {
    ts: ago(minutes), host: owner.host, run_id: runId, task_id: TASK, step: "review.pending_posted", head_sha: headSha,
    ...(owner.pid === undefined ? {} : { owner_pid: owner.pid }),
    ...(owner.startedAt === undefined ? {} : { owner_started_at: owner.startedAt }),
    pr_url: prUrl, review_input_digest: reviewInputDigest(headSha, BODY), review_engine_revision: REVIEW_ENGINE_REVISION,
  };
}

const beatRow = (runId: string, headSha: string, minutes: number, phase: string): Record<string, unknown> =>
  ({ ts: ago(minutes), host: hostname(), run_id: runId, task_id: TASK, step: REVIEW_HEARTBEAT_STEP, head_sha: headSha, phase });

/** Twelve finished reviews that beat every two minutes: their gaps give the measured silence bound, five minutes. */
function finishedReviews(): Record<string, unknown>[] {
  return Array.from({ length: 12 }, (_, r) => {
    const runId = `review-PR${200 + r}-${1796900000000 + r}`;
    const head = `${String(r).padStart(2, "0")}${"e".repeat(38)}`;
    const start = 400 - r * 25;
    return [
      ...["claimed", "classified", "proof", "judge"].map((phase, i) => beatRow(runId, head, start - i * 2, phase)),
      { ts: ago(start - 8), run_id: runId, task_id: TASK, step: "review.posted", context: REVIEW_CONTEXT, state: "success",
        evidence: "executed", head_sha: head, pr_url: `https://github.com/acme/product/pull/${200 + r}` },
    ];
  }).flat();
}

/** One new review's claim attempt on a head that `owner` claimed `claimMinutes` ago and last beat `beatMinutes` ago.
 *  `seen: "status"` leaves the claim's input out of the ledger, so only GitHub's pending status names the claim. */
async function claimAgainst(t: TestContext, owner: Owner | undefined, opts: { claimMinutes: number; beatMinutes: number; seen: "ledger" | "status" }) {
  const claim = owner === undefined ? [] : [claimRow(CLAIM_RUN, HEAD, PR_URL, opts.claimMinutes, owner)];
  if (opts.seen === "status") for (const row of claim) row.review_input_digest = reviewInputDigest(HEAD, "an earlier body");
  const { path: ledgerPath } = writeLedger([...finishedReviews(), ...claim,
    beatRow(CLAIM_RUN, HEAD, opts.beatMinutes, "proof")], { scope: t });
  const posts: string[] = [];
  const result = await postReviewPending({
    owner: "acme", repo: "product", sha: HEAD, taskId: TASK, runId: NEXT_RUN, ledgerPath, prUrl: PR_URL,
    reviewInputDigest: reviewInputDigest(HEAD, BODY), reviewEngineRevision: REVIEW_ENGINE_REVISION,
    clock: { now: () => NOW } as never,
    fetchLifecycle: () => ({ merged: false, closed: false }),
    fetchStatus: () => ({ statuses: [{ context: REVIEW_CONTEXT, state: "pending", created_at: ago(opts.claimMinutes),
      description: `remudero-review: review in progress (owned by run ${CLAIM_RUN})` }] }),
    post: (status: { description?: string }) => { posts.push(status.description ?? ""); },
  });
  const taken = readLedgerLines(ledgerPath).findLast((row) => row.step === "review.pending_posted" && row.run_id === NEXT_RUN);
  return { result, posts, taken };
}

const SEEN = ["ledger", "status"] as const;

test("W1-T18427 criterion 1: a claim older than the lock whose owner is dead is taken over although its last heartbeat is recent", async (t) => {
  assert.ok(OLD * 60_000 > REVIEW_LOCK_TTL_MS, "fixture assumption: the claim is older than the lock");
  for (const seen of SEEN) {
    for (const claimMinutes of [20, OLD, 300]) {
      const r = await claimAgainst(t, deadOwner(), { claimMinutes, beatMinutes: 1, seen });
      assert.equal(r.result.posted, true, `${seen}, ${claimMinutes} min: ${r.result.reason}`);
      assert.equal(r.posts.at(-1), `pending (owned by run ${NEXT_RUN}) — took over run ${CLAIM_RUN}: owner proven dead`);
      assert.equal(r.taken?.took_over_run_id, CLAIM_RUN, "the new claim names the run it took over");
    }
  }
});

test("W1-T18427 criterion 2: invariant:live-claim-waits — a live owner whose reviewer still beats keeps its claim at any age", async (t) => {
  for (const seen of SEEN) {
    for (const claimMinutes of [20, OLD, 300]) {
      const r = await claimAgainst(t, liveOwner(), { claimMinutes, beatMinutes: 1, seen });
      assert.equal(r.result.posted, false, `${seen}, ${claimMinutes} min`);
      assert.equal(r.result.heldByRun, CLAIM_RUN);
      assert.deepEqual(r.posts, [], "no second review starts beside a live one");
    }
  }
});

test("W1-T18427 criterion 3: invariant:unread-owner-is-not-dead — an owner this machine cannot check keeps its claim until its heartbeat falls silent", async (t) => {
  const owners: Array<[string, Owner | undefined]> = [
    ["a row that names no process", { host: hostname() }],
    ["a row with an unreadable start", { pid: exitedPid(), startedAt: "not a time", host: hostname() }],
    ["a review on another machine, whose process id means nothing here", { pid: exitedPid(), startedAt: new Date().toISOString(), host: "Operators-Mac-mini.local" }],
    ["a claim only GitHub shows", undefined],
  ];
  for (const [name, owner] of owners) {
    for (const seen of SEEN) {
      const held = await claimAgainst(t, owner, { claimMinutes: OLD, beatMinutes: 1, seen });
      assert.equal(held.result.posted, false, `${name}, ${seen}: unknown is not dead`);
      assert.equal(held.result.heldByRun, CLAIM_RUN);
      assert.deepEqual(held.posts, []);
      const silent = await claimAgainst(t, owner, { claimMinutes: OLD, beatMinutes: 15, seen });
      assert.equal(silent.result.posted, true, `${name}, ${seen}: past the silence bound the claim is free: ${silent.result.reason}`);
      assert.match(silent.posts.at(-1) ?? "", new RegExp(`took over run ${CLAIM_RUN}: heartbeat silent 15m`));
    }
  }
});
