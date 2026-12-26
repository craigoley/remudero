/**
 * W1-T19230: `review.refused_after_finished_review` stopped recurring — an operator review takes its own start reading, so a
 * main that moves during the reviewer's minutes no longer withholds a finished review — and the row is still written when a
 * finished review really is refused for stale reviewer code.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { postReviewStatusGuarded } from "#src/lib/review.js";
import type { ReviewerCodeFreshness } from "#src/lib/self-sync.js";
import { readLedgerLines } from "#src/lib/status.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { reviewCommand } from "#test/helpers/run-task-test.js";

const OLD = "a".repeat(40);
const MAIN = "b".repeat(40);
const NEXT_MAIN = "d".repeat(40);
const HEAD = "c".repeat(40);
const PR_URL = "https://github.com/acme/remudero/pull/7";
const FRESH: ReviewerCodeFreshness = { status: "fresh", codeSha: MAIN, originMainSha: MAIN, advance: "none" };
const staleAt = (originMainSha: string): ReviewerCodeFreshness => ({ status: "stale", codeSha: OLD, originMainSha, changedPaths: ["src/lib/review.ts"] });

/** `rmd review` as an operator runs it (no start reading handed, no `--judge-at-own-start`); main moves after the first read. */
async function operatorReview(start: () => ReviewerCodeFreshness = () => FRESH) {
  const root = makeTempDir("t19230-operator");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const seen = { reviewed: 0, readsAtReview: -1, publication: undefined as ReviewerCodeFreshness | undefined, admission: undefined as unknown };
  let reads = 0;
  const originalLog = console.log;
  console.log = () => {};
  try {
    const code = await reviewCommand("6011", ["--repo", "acme/remudero"], {
      fetchView: () => ({ number: 6011, html_url: "https://github.com/acme/remudero/pull/6011", head: { ref: "fixture", sha: head },
        updated_at: new Date(0).toISOString(), body: "## Acceptance\n- the fixture holds | manual fixture" }),
      loadConfig: () => ({ root, claudeBin: "/bin/true" }) as Config,
      fetchHead: () => {},
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "not needed" } }),
      postReviewPending: async () => ({ posted: false }),
      reviewerCodeFreshness: () => { reads++; return reads === 1 ? start() : staleAt(NEXT_MAIN); },
      runReview: async (args) => {
        seen.reviewed++;
        seen.readsAtReview = reads;
        seen.admission = args.admission;
        seen.publication = await args.reviewerCodeFreshness?.();
        return { state: "success", criteria: [], testTheater: false, summary: "fixture", floorDegraded: false, capped: false,
          keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "success" };
      },
    });
    return { code, ...seen };
  } finally {
    console.log = originalLog;
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T19230: review.refused_after_finished_review no longer recurs", async () => {
  const run = await operatorReview();
  assert.equal(run.admission, "operator");
  assert.equal(run.readsAtReview, 1, "the operator review read the reviewer code's freshness before its reviewer started");
  assert.equal(run.publication?.status, "fresh", "a main that moves during the review does not withhold its verdict");
});

test("W1-T19230: an operator review stale at its own start ends before its reviewer", async () => {
  const run = await operatorReview(() => staleAt(MAIN));
  assert.equal(run.code, 2);
  assert.equal(run.reviewed, 0, "no reviewer runs to be refused after it finishes");
});

test("W1-T19230: the symptom is still recorded when its failure occurs", async () => {
  const root = makeTempDir("t19230-refused");
  try {
    const ledgerPath = join(root, "ledger.ndjson");
    const result = await postReviewStatusGuarded({
      owner: "acme", repo: "remudero", sha: HEAD, state: "success", taskId: "PR-7", evidence: "no_evidence", ledgerPath, runId: "run-1",
      prUrl: PR_URL, reviewerCodeFreshness: staleAt(MAIN), fetchLifecycle: () => ({ merged: false, closed: false }),
      readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }), post: () => assert.fail("a refused verdict is not posted"),
      finishedReview: { admission: "operator", reviewerMs: 390_000 },
    });
    assert.equal(result.posted, false);
    const rows = readLedgerLines(ledgerPath).filter((row) => row.step === "review.refused_after_finished_review");
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.pr_url, rows[0]!.admission, rows[0]!.reviewer_ms], [PR_URL, "operator", 390_000]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
