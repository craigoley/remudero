// W1-T15988: GitHub times out on one tree write that holds a whole backlog, so the mirror lands it in bounded commits.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  mirrorReviewReasons, pendingReviews, REVIEW_REASONS_BATCH_HEADS, REVIEW_REASONS_BRANCH, REVIEW_REASONS_MIRROR_FAILED_STEP, REVIEW_REASONS_MIRRORED_STEP,
  reviewReasonsPath, type ReviewReasonsMirrorPorts,
} from "#src/lib/review-reasons-mirror.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";

type Row = Record<string, unknown>;

const BACKLOG = 2 * REVIEW_REASONS_BATCH_HEADS + 50;
const head = (n: number): string => n.toString(16).padStart(40, "0");
const at = (n: number): string => fixedClock(Date.parse("2026-12-01T00:00:00Z") + n * 60_000).iso();
const posted = (n: number, attempt = `a${n}`, minute = n): Row => ({
  step: "review.posted", ts: at(minute), pr_url: `https://github.com/acme/remudero/pull/${n + 1}`, head_sha: head(n), state: "failure", review_attempt_id: attempt,
  decision_verdict: { criteria: [{ claim: "it works", met: false, proof_exec: "executed_fail", reason: `reason ${attempt}` }] },
});

/** A mirror over an in-memory GitHub; `refuseTree` fails the numbered tree write once, as a timed-out write does. */
function backlog(rows: Row[], refuseTree?: number) {
  const gh = fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: REVIEW_REASONS_BRANCH });
  const logged: Row[] = [];
  const trees: string[][] = [];
  const ports: ReviewReasonsMirrorPorts = {
    readRows: () => [...rows, ...logged], readWholeReviews: async () => rows, destination: () => ({ owner: "acme", repo: "remudero-ops" }), clock: fixedClock(Date.parse("2026-12-05T10:00:00Z")),
    log: (row) => logged.push({ ...row, ts: String(row.at) }),
    api: async (args, body) => {
      if (args.some((a) => a.endsWith("/git/trees"))) {
        trees.push((body as { tree: Array<{ path: string }> }).tree.map((e) => e.path));
        if (trees.length === refuseTree) throw new Error("Sorry, your request timed out. It's likely that your input was too large");
      }
      return gh.api(args, body);
    },
  };
  const mirrored = (): string[] => logged.filter((r) => r.step === REVIEW_REASONS_MIRRORED_STEP).map((r) => String(r.review_key));
  return { gh, logged, trees, ports, mirrored };
}

test("review reasons mirror batches criterion 1: a backlog larger than one batch lands as several bounded commits, newest first", async (t) => {
  await t.test("each batch is one commit on the last, and every review in it is marked mirrored", async () => {
    const m = backlog(Array.from({ length: BACKLOG }, (_, n) => posted(n)));
    const done = await mirrorReviewReasons(m.ports);
    assert.deepEqual([done.state, "reviews" in done && done.reviews, "files" in done && done.files], ["mirrored", BACKLOG, BACKLOG]);
    assert.deepEqual(m.trees.map((paths) => paths.length), [REVIEW_REASONS_BATCH_HEADS, REVIEW_REASONS_BATCH_HEADS, 50]);
    assert.equal(m.trees[0]![0], reviewReasonsPath(BACKLOG, head(BACKLOG - 1)), "the newest review is in the first commit");
    assert.equal(m.trees[2]!.at(-1), reviewReasonsPath(1, head(0)), "the oldest review is in the last one");
    assert.equal(m.mirrored().length, BACKLOG);
    assert.equal(new Set(m.logged.map((r) => r.commit)).size, 3, "each review names the commit that carried it");
    for (const n of [0, 60, BACKLOG - 1]) assert.match(m.gh.file(reviewReasonsPath(n + 1, head(n)))!, new RegExp(`reason a${n}\\n`));
    assert.equal(m.gh.calls.filter((c) => c.args.length === 2 && c.args[1] === "repos/acme/remudero-ops").length, 3, "privacy is read before every commit");
    assert.deepEqual(await mirrorReviewReasons(m.ports), { state: "idle" });
  });

  await t.test("a batch that fails ends the pass with one row, and what landed before it stays mirrored", async () => {
    const m = backlog(Array.from({ length: BACKLOG }, (_, n) => posted(n)), 2);
    const left = BACKLOG - REVIEW_REASONS_BATCH_HEADS;
    const cut = await mirrorReviewReasons(m.ports);
    assert.deepEqual([cut.state, "pending" in cut && cut.pending], ["failed", left]);
    assert.equal(m.trees.length, 2, "no batch is tried after the one that failed");
    assert.equal(m.logged.filter((r) => r.step === REVIEW_REASONS_MIRROR_FAILED_STEP).length, 1);
    assert.equal(m.mirrored().length, REVIEW_REASONS_BATCH_HEADS);
    const next = await mirrorReviewReasons(m.ports);
    assert.deepEqual([next.state, "reviews" in next && next.reviews], ["mirrored", left]);
    assert.equal(new Set(m.mirrored()).size, BACKLOG, "every review is mirrored once");
    assert.deepEqual(pendingReviews(m.ports.readRows()), []);
  });

  await t.test("two reviews of one head stay together, so its file is written once with both", async () => {
    const rows = Array.from({ length: REVIEW_REASONS_BATCH_HEADS + 1 }, (_, n) => posted(n));
    const m = backlog([...rows, posted(0, "again", REVIEW_REASONS_BATCH_HEADS + 5)]);
    assert.equal((await mirrorReviewReasons(m.ports)).state, "mirrored");
    const path = reviewReasonsPath(1, head(0));
    assert.equal(m.trees[0]![0], path, "its newest review puts the head first");
    assert.equal(m.trees.flat().filter((p) => p === path).length, 1);
    assert.match(m.gh.file(path)!, /## Round 1[\s\S]*reason a0\n[\s\S]*## Round 2[\s\S]*reason again\n/);
  });
});
