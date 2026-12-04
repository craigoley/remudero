// W1-T15992: Craig's 2026-12-03 ruling (R2). A review's polish findings reach the author as notes and never fail the
// review. A verified REVIEW_FINDING on a changed line, of low or medium severity, posts as an inline comment in one
// non-blocking COMMENT review where the task's reasons may be published; an ops-catalog task's notes never leave its
// private review.finding rows. Delivery runs after the post, and its failure is one row.
import assert from "node:assert/strict";
import { test } from "node:test";

import { defaultReviewNotePorts, deliverReviewNotesAfterPost, REVIEW_NOTES_DELIVERED_STEP, REVIEW_NOTES_FAILED_STEP } from "#src/cli/commands/review.js";
import type { ReviewFinding } from "#src/lib/review-findings.js";
import {
  inlineNoteBody, inlineNoteMarker, liveInlineNotePorts, postInlineNotes, reviewNoteFindings, type InlineNotePorts,
  type StandingReviewComment,
} from "#src/lib/review-inline-notes.js";

const HEAD = "a".repeat(40);

function finding(o: Partial<ReviewFinding> & { key: string; path?: string; line?: number }): ReviewFinding {
  const { key, path = "src/changed.ts", line = 3, ...rest } = o;
  return {
    id: `id-${key}-${line}`, lineageKey: key, criterion: 1, category: "naming", severity: "low",
    mechanism: "the flag name hides that it is a boolean", remedy: "rename changed to isChanged",
    anchor: { path, line, kind: "changed", status: "verified", evidenceDigest: "d" }, ...rest,
  } as ReviewFinding;
}

/** In-memory note ports: the review comments standing on the PR, and every review posted. A posted comment stands at
 *  the line it was posted on; `shift` moves every standing comment, as GitHub does when lines are added above it. */
function notePorts(standing: StandingReviewComment[] = []) {
  const posted: Array<Parameters<InlineNotePorts["postReview"]>[0]> = [];
  const ports: InlineNotePorts = {
    existingComments: async () => standing.map((c) => ({ ...c })),
    postReview: async (review) => {
      posted.push(review);
      standing.push(...review.comments.map((c) => ({ body: c.body, path: c.path, line: c.line })));
    },
  };
  const shift = (by: number) => { for (const c of standing) if (c.line !== null) c.line += by; };
  return { ports, posted, standing, shift };
}

test("W1-T15992 criterion 1: each verified changed-line low or medium finding posts once as an inline comment in one non-blocking COMMENT review", async (t) => {
  await t.test("only verified, changed-line, low or medium findings on judged criteria are notes", () => {
    const keep = [finding({ key: "low" }), finding({ key: "medium", severity: "medium" })];
    const all = [...keep, finding({ key: "high", severity: "high" }),
      finding({ key: "unsupported", anchor: { path: "src/changed.ts", line: 3, kind: "changed", status: "unsupported", evidenceDigest: "d" } }),
      finding({ key: "dependency", anchor: { path: "src/other.ts", line: 9, kind: "dependency", status: "verified", evidenceDigest: "d" } }),
      finding({ key: "holdout", criterion: 2 })];
    assert.deepEqual(reviewNoteFindings(all, (n) => n === 2).map((f) => f.lineageKey), ["low", "medium"]);
  });

  await t.test("one COMMENT review at the head carries one inline comment per note, each with its marker and fix", async () => {
    const gh = notePorts();
    const result = await postInlineNotes(HEAD, [finding({ key: "k1" }), finding({ key: "k2", remedy: null, path: "src/b.ts", line: 7 })], gh.ports);
    assert.deepEqual(result, { posted: ["k1", "k2"], already: [] });
    assert.equal(gh.posted.length, 1, "one review for the round");
    const [review] = gh.posted;
    assert.equal(review!.commitSha, HEAD);
    assert.match(review!.body, /2 non-blocking suggestions .* They do not change the verdict\./);
    assert.deepEqual(review!.comments.map((c) => [c.path, c.line, c.side]), [["src/changed.ts", 3, "RIGHT"], ["src/b.ts", 7, "RIGHT"]]);
    assert.equal(review!.comments[0]!.body, `${inlineNoteMarker("k1")}\n**Review note (not blocking, naming):** the flag name hides ` +
      "that it is a boolean\n\nSuggested fix: rename changed to isChanged");
    assert.equal(review!.comments[0]!.body, inlineNoteBody(finding({ key: "k1" })));
    assert.doesNotMatch(review!.comments[1]!.body, /Suggested fix/, "a note without a remedy names none");
  });

  await t.test("notes on identical lines share a lineage key and still post apart; a repeat in one round posts once", async () => {
    const gh = notePorts();
    const at = (line: number) => finding({ key: "same", path: "test/x.test.ts", line });
    assert.deepEqual(await postInlineNotes(HEAD, [at(117), at(125), at(125)], gh.ports), { posted: ["same", "same"], already: ["same"] });
    assert.deepEqual(gh.posted[0]!.comments.map((c) => c.line), [117, 125]);
  });

  await t.test("a later round matches a standing note at the line GitHub now tracks it at, so shifted lines never repost or swap", async () => {
    const gh = notePorts();
    const at = (line: number) => finding({ key: "same", path: "test/x.test.ts", line });
    await postInlineNotes(HEAD, [at(117), at(125)], gh.ports);
    gh.shift(10);
    // The fix round added ten lines above both, and the reviewer now also flags a new identical line above them.
    assert.deepEqual(await postInlineNotes(HEAD, [at(100), at(127), at(135)], gh.ports), { posted: ["same"], already: ["same", "same"] });
    assert.deepEqual(gh.posted.map((r) => r.comments.map((c) => c.line)), [[117, 125], [100]], "only the new line posts");
    assert.deepEqual(await postInlineNotes(HEAD, [], gh.ports), { posted: [], already: [] });
    assert.equal(gh.posted.length, 2, "nothing new posts nothing");
  });

  await t.test("a note whose standing comment is outdated (its code changed) or on another file posts again", async () => {
    const gh = notePorts([{ body: inlineNoteBody(finding({ key: "k1" })), path: "src/changed.ts", line: null },
      { body: inlineNoteBody(finding({ key: "k2" })), path: "src/other.ts", line: 3 }]);
    assert.deepEqual(await postInlineNotes(HEAD, [finding({ key: "k1" }), finding({ key: "k2" })], gh.ports), { posted: ["k1", "k2"], already: [] });
  });

  await t.test("the live calls page the review comments with their file and line and submit the review body as JSON", async () => {
    const calls: Array<{ args: string[]; body?: unknown }> = [];
    const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ body: `c${from + i}`, path: "p", line: from + i }));
    const ports = liveInlineNotePorts("acme", "remudero", 41, async (args, body) => {
      calls.push({ args, body });
      if (args.includes("--method")) return {};
      return args[1]!.endsWith("page=1") ? page(100, 0) : [...page(1, 100), { body: "outdated", path: "p", line: null }, { path: "p" }];
    });
    const comments = await ports.existingComments();
    assert.equal(comments.length, 102, "a row without a body is skipped");
    assert.deepEqual(comments.at(0), { body: "c0", path: "p", line: 0 });
    assert.deepEqual(comments.at(-1), { body: "outdated", path: "p", line: null });
    assert.deepEqual(calls.map((c) => c.args[1]), ["repos/acme/remudero/pulls/41/comments?per_page=100&page=1",
      "repos/acme/remudero/pulls/41/comments?per_page=100&page=2"]);
    await ports.postReview({ commitSha: HEAD, body: "b", comments: [{ path: "p", line: 1, side: "RIGHT", body: "n" }] });
    assert.deepEqual(calls.at(-1), { args: ["api", "--method", "POST", "repos/acme/remudero/pulls/41/reviews", "--input", "-"],
      body: { commit_id: HEAD, body: "b", event: "COMMENT", comments: [{ path: "p", line: 1, side: "RIGHT", body: "n" }] } });
    const pathless = liveInlineNotePorts("acme", "remudero", 41, async () => [{ body: "b", path: 7, line: "9" }]);
    assert.deepEqual(await pathless.existingComments(), [{ body: "b", path: null, line: null }]);
    const broken = liveInlineNotePorts("acme", "remudero", 41, async () => ({ message: "Not Found" }));
    await assert.rejects(broken.existingComments(), /unreadable/);
  });
});

test("W1-T15992 criterion 2: an ops-catalog task's notes are never posted or filed; they stay in its private review.finding rows", async () => {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => { rows.push([step, extra]); };
  let calls = 0;
  const counting: InlineNotePorts = { existingComments: async () => { calls++; return []; }, postReview: async () => { calls++; } };
  await deliverReviewNotesAfterPost({ catalog: "ops", owner: "acme", repo: "remudero", prNumber: 41, headSha: HEAD,
    notes: [finding({ key: "k1" }), finding({ key: "k2" })], ports: counting }, log);
  assert.equal(calls, 0, "GitHub is never read or written for an ops task's notes");
  assert.deepEqual(rows, [[REVIEW_NOTES_DELIVERED_STEP, { pr_number: 41, head_sha: HEAD, where: "private-findings", notes: 2,
    reason: "an ops-catalog task's review text stays off the public PR; its notes stay in its review.finding rows" }]]);
  assert.equal(deliverReviewNotesAfterPost.length, 2, "the delivery takes no filer: nothing it holds can reach a plan landing");
});

test("W1-T15992 criterion 3: invariant:notes-change-no-verdict — delivery runs after the post; a failure is one row, and no notes, no PR number or no ports do nothing", async (t) => {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => { rows.push([step, extra]); };
  const base = { owner: "acme", repo: "remudero", prNumber: 41 as number | undefined, headSha: HEAD };

  await t.test("a public task's notes post inline and write one delivered row", async () => {
    rows.length = 0;
    const gh = notePorts();
    await deliverReviewNotesAfterPost({ ...base, catalog: "public", notes: [finding({ key: "k1" })], ports: gh.ports }, log);
    assert.equal(gh.posted.length, 1);
    assert.deepEqual(rows.map(([s, e]) => [s, e.where, e.posted]), [[REVIEW_NOTES_DELIVERED_STEP, "inline", ["k1"]]]);
  });

  await t.test("a refused post writes one failed row and returns normally", async () => {
    rows.length = 0;
    await deliverReviewNotesAfterPost({ ...base, catalog: undefined, notes: [finding({ key: "k1" })], ports: {
      existingComments: async () => [], postReview: async () => { throw new Error("HTTP 422: line must be part of the diff"); } } }, log);
    assert.deepEqual(rows.map(([s, e]) => [s, e.where, e.error]), [[REVIEW_NOTES_FAILED_STEP, "inline", "HTTP 422: line must be part of the diff"]]);
  });

  await t.test("no notes, no pull request number or null ports do nothing", async () => {
    rows.length = 0;
    let calls = 0;
    const counting: InlineNotePorts = { existingComments: async () => { calls++; return []; }, postReview: async () => { calls++; } };
    await deliverReviewNotesAfterPost({ ...base, catalog: "public", notes: [], ports: counting }, log);
    await deliverReviewNotesAfterPost({ ...base, prNumber: undefined, catalog: "ops", notes: [finding({ key: "k1" })], ports: counting }, log);
    await deliverReviewNotesAfterPost({ ...base, catalog: "public", notes: [finding({ key: "k1" })], ports: null }, log);
    assert.deepEqual([calls, rows.length], [0, 0]);
  });

  await t.test("under test the default ports are off, so a review that injects none posts nothing", async () => {
    assert.equal(defaultReviewNotePorts("acme", "remudero", 41), null);
    rows.length = 0;
    await deliverReviewNotesAfterPost({ ...base, catalog: "public", notes: [finding({ key: "k1" })], ports: undefined }, log);
    assert.equal(rows.length, 0);
  });
});
