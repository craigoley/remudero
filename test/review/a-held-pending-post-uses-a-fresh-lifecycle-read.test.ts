/**
 * W1-T15602 — a held pending post uses a fresh lifecycle read. The async lifecycle read a review makes before it
 * publishes a held task's pending status asks for revalidation, so a broker that caches a single-PR read cannot hand
 * the subject-freshness guard a pre-edit body digest and have the pending post refused as stale.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  fetchPrLifecycleAsync, postReviewStatusGuarded, reviewInputDigest, taskHoldReading, type ReviewVerdict,
} from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SHA = "15602000c0de000000000000000000000000000ab";
const NUMBER = 15602;
const PR_URL = `https://github.com/acme/remudero/pull/${NUMBER}`;
const TASK = "W1-T15601";
const STALE_BODY = `Remudero-Task: ${TASK}\n\nbefore the edit\n`;
const EDITED_BODY = `Remudero-Task: ${TASK}\n\nafter the edit\n`;
const PASS: ReviewVerdict = { state: "success", criteria: [{ claim: "the change ships", proof: "grep: ships in src/x.ts",
  met: true, floorMet: true, reason: "proof executed and PASSED", proof_exec: "executed_pass" }] as ReviewVerdict["criteria"],
testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, summary: "remudero-review: PASS" };

const row = (body: string) => ({ number: NUMBER, state: "open", merged_at: null, body, head: { sha: SHA }, base: { ref: "main" } });

/** A read that answers like a caching broker: the pre-edit row, unless the caller asks for revalidation. */
function cachingBroker(asked: Array<{ fresh?: true } | undefined>) {
  return async (_args: string[], options?: { fresh: true }): Promise<unknown> => {
    asked.push(options);
    return row(options?.fresh === true ? EDITED_BODY : STALE_BODY);
  };
}

async function heldPost(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15602-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const asked: Array<{ fresh?: true } | undefined> = [];
  const posts: Array<{ state: string; description?: string }> = [];
  const broker = cachingBroker(asked);
  const result = await postReviewStatusGuarded({
    owner: "acme", repo: "remudero", sha: SHA, state: "success", verdict: PASS, description: PASS.summary,
    taskId: TASK, evidence: "executed", ledgerPath, runId: "t15602", prUrl: PR_URL,
    reviewInputDigest: reviewInputDigest(SHA, EDITED_BODY),
    fetchLifecycle: () => fetchPrLifecycleAsync(PR_URL, broker),
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
    fetchCurrentStatusEntry: () => undefined,
    post: (status) => { posts.push({ state: status.state, description: status.description }); },
    semanticJudgement: { planOnly: false, reviewerOutcome: "success" },
    taskHold: taskHoldReading(TASK, { dispatch_hold: true }),
  });
  return { result, posts, asked, rows: readLedgerLines(ledgerPath) };
}

test("W1-T15602 criterion 1: a held pending post uses the fresh PR body and is published", async (t) => {
  const { result, posts, asked, rows } = await heldPost(t);
  assert.deepEqual(asked, [{ fresh: true }], "THE CLAIM: the lifecycle read explicitly asked for revalidation");
  assert.deepEqual(posts.map((p) => p.state), ["pending"], `the held pending status is published: ${JSON.stringify(rows)}`);
  assert.match(posts[0]!.description ?? "", /held: W1-T15601 carries dispatch_hold/);
  assert.equal(result.effectiveState, "pending");
  assert.equal(rows.filter((r) => r.step === "review.post_refused").length, 0, "no stale-subject refusal was ledgered");
});

test("W1-T15602 criterion 1: the lifecycle read observes the edited body's digest, not the cached one", async () => {
  const asked: Array<{ fresh?: true } | undefined> = [];
  const lifecycle = await fetchPrLifecycleAsync(PR_URL, cachingBroker(asked));
  assert.equal(lifecycle.reviewInputDigest, reviewInputDigest(SHA, EDITED_BODY));
  assert.notEqual(lifecycle.reviewInputDigest, reviewInputDigest(SHA, STALE_BODY));
  assert.equal(lifecycle.reviewInputHeadSha, SHA);
});
