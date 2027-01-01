import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { LIVE_WRITE_SENTINEL_TOKEN } from "#src/lib/live-write-guard.js";
import { drainReviewOutbox, reviewOutboxEntryPath } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T20520 criterion 1: a matching pending row deduplicates the outbox drain", async (t) => {
  const { path: ledgerPath } = writeLedger([], { scope: t });
  const sha = "a".repeat(40);
  const codeSha = "b".repeat(40);
  const prUrl = "https://github.com/acme/remudero/pull/20520";
  const inputKey = "v2:t20520";
  const taskId = "W1-T20520";
  const entryPath = reviewOutboxEntryPath(ledgerPath, prUrl, inputKey);
  mkdirSync(dirname(entryPath), { recursive: true });
  const entry = {
    version: 1, input_key: inputKey, head_sha: sha, state: "success", owner: "acme", repo: "remudero",
    task_id: taskId, pr_url: prUrl, run_id: "queued-review", evidence: "executed",
    reviewer_code_sha: codeSha, reviewer_outcome: "success", written_at: new Date().toISOString(),
  };
  writeFileSync(entryPath, JSON.stringify(entry));
  appendLedger(ledgerPath, {
    run_id: "prior-held-drain", task_id: taskId, step: "review.posted", context: "remudero-review",
    state: "pending", head_sha: sha, pr_url: prUrl, review_input_digest: inputKey, outbox_run_id: entry.run_id,
  });

  const posts: string[] = [];
  const drain = (runId: string) => drainReviewOutbox({
    owner: "acme", repo: "remudero", sha, taskId, runId, ledgerPath, prUrl, reviewInputDigest: inputKey,
    fetchLifecycle: () => ({ merged: false, closed: false }), liveStatus: { state: "pending" },
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
    judgeReviewerCode: async () => ({ status: "fresh", codeSha, originMainSha: codeSha, advance: "none" }),
    post: (status) => { posts.push(status.state); },
  });
  const postedStates = () => readLedgerLines(ledgerPath).filter((row) => row.step === "review.posted").map((row) => row.state);

  // Exercise the production fail-closed hold read. The sentinel blocks GitHub before routing the read.
  const testContext = process.env.NODE_TEST_CONTEXT;
  const ghToken = process.env.GH_TOKEN;
  const executablePath = process.env.PATH;
  process.env.GH_TOKEN = LIVE_WRITE_SENTINEL_TOKEN;
  process.env.PATH = "";
  process.env.NODE_TEST_CONTEXT = "";
  try {
    assert.equal((await drain("held-drain")).outcome, "posted");
  } finally {
    if (testContext === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = testContext;
    if (ghToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = ghToken;
    if (executablePath === undefined) delete process.env.PATH;
    else process.env.PATH = executablePath;
  }
  assert.deepEqual(posts, ["pending"]);
  assert.equal(existsSync(entryPath), false);
  assert.deepEqual(postedStates(), ["pending"]);

  writeFileSync(entryPath, JSON.stringify(entry));
  assert.equal((await drain("released-drain")).outcome, "posted");
  assert.deepEqual(posts, ["pending", "success"]);
  assert.deepEqual(postedStates(), ["pending", "success"]);
});
