// W1-T15992: Craig's 2026-12-03 ruling (R2). A review's polish findings reach the author as notes and never fail the
// review. A verified REVIEW_FINDING on a changed line, of low or medium severity, posts as an inline comment in one
// non-blocking COMMENT review where the task's reasons may be published; an ops-catalog task's notes are filed as
// follow-up clauses into the private plan instead. Delivery runs after the post, and its failure is one row.
import assert from "node:assert/strict";
import { test } from "node:test";

import { defaultReviewNotePorts, deliverReviewNotesAfterPost, REVIEW_NOTES_DELIVERED_STEP, REVIEW_NOTES_FAILED_STEP } from "#src/cli/commands/review.js";
import type { ReviewFinding } from "#src/lib/review-findings.js";
import {
  inlineNoteBody, inlineNoteMarker, liveInlineNotePorts, noteFollowUp, postInlineNotes, reviewNoteFindings, type InlineNotePorts,
} from "#src/lib/review-inline-notes.js";

const HEAD = "a".repeat(40);

function finding(o: Partial<ReviewFinding> & { key: string }): ReviewFinding {
  const { key, ...rest } = o;
  return {
    id: `id-${key}`, lineageKey: key, criterion: 1, category: "naming", severity: "low",
    mechanism: "the flag name hides that it is a boolean", remedy: "rename changed to isChanged",
    anchor: { path: "src/changed.ts", line: 3, kind: "changed", status: "verified", evidenceDigest: "d" }, ...rest,
  } as ReviewFinding;
}

/** In-memory note ports: the standing review-comment bodies, and every review posted. */
function notePorts(bodies: string[] = []) {
  const posted: Array<Parameters<InlineNotePorts["postReview"]>[0]> = [];
  const ports: InlineNotePorts = {
    existingBodies: async () => [...bodies],
    postReview: async (review) => { posted.push(review); bodies.push(...review.comments.map((c) => c.body)); },
  };
  return { ports, posted };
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
    const result = await postInlineNotes(HEAD, [finding({ key: "k1" }), finding({ key: "k2", remedy: null, anchor: { path: "src/b.ts", line: 7, kind: "changed", status: "verified", evidenceDigest: "d" } })], gh.ports);
    assert.deepEqual(result, { posted: ["k1", "k2"], already: [] });
    assert.equal(gh.posted.length, 1, "one review for the round");
    const [review] = gh.posted;
    assert.equal(review!.commitSha, HEAD);
    assert.match(review!.body, /2 non-blocking suggestions .* They do not change the verdict\./);
    assert.deepEqual(review!.comments.map((c) => [c.path, c.line, c.side]), [["src/changed.ts", 3, "RIGHT"], ["src/b.ts", 7, "RIGHT"]]);
    assert.equal(review!.comments[0]!.body, `${inlineNoteMarker("k1")}\n**Review note (not blocking, naming):** the flag name hides ` +
      "that it is a boolean\n\nSuggested fix: rename changed to isChanged");
    assert.doesNotMatch(review!.comments[1]!.body, /Suggested fix/, "a note without a remedy names none");
  });

  await t.test("a later round never posts a note already on the PR, and nothing new posts nothing", async () => {
    const gh = notePorts([inlineNoteBody(finding({ key: "k1" }))]);
    assert.deepEqual(await postInlineNotes(HEAD, [finding({ key: "k1" }), finding({ key: "k1" }), finding({ key: "k3" })], gh.ports),
      { posted: ["k3"], already: ["k1", "k1"] });
    assert.deepEqual(gh.posted.flatMap((r) => r.comments.map((c) => c.body.split("\n")[0])), [inlineNoteMarker("k3")]);
    assert.deepEqual(await postInlineNotes(HEAD, [finding({ key: "k3" })], gh.ports), { posted: [], already: ["k3"] });
    assert.deepEqual(await postInlineNotes(HEAD, [], gh.ports), { posted: [], already: [] });
    assert.equal(gh.posted.length, 1);
  });

  await t.test("the live calls page the review comments and submit the review body as JSON", async () => {
    const calls: Array<{ args: string[]; body?: unknown }> = [];
    const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ body: `c${from + i}` }));
    const ports = liveInlineNotePorts("acme", "remudero", 41, async (args, body) => {
      calls.push({ args, body });
      if (args.includes("--method")) return {};
      return args[1]!.endsWith("page=1") ? page(100, 0) : page(2, 100);
    });
    const bodies = await ports.existingBodies();
    assert.equal(bodies.length, 102);
    assert.deepEqual(calls.map((c) => c.args[1]), ["repos/acme/remudero/pulls/41/comments?per_page=100&page=1",
      "repos/acme/remudero/pulls/41/comments?per_page=100&page=2"]);
    await ports.postReview({ commitSha: HEAD, body: "b", comments: [{ path: "p", line: 1, side: "RIGHT", body: "n" }] });
    assert.deepEqual(calls.at(-1), { args: ["api", "--method", "POST", "repos/acme/remudero/pulls/41/reviews", "--input", "-"],
      body: { commit_id: HEAD, body: "b", event: "COMMENT", comments: [{ path: "p", line: 1, side: "RIGHT", body: "n" }] } });
    const broken = liveInlineNotePorts("acme", "remudero", 41, async () => ({ message: "Not Found" }));
    await assert.rejects(broken.existingBodies(), /unreadable/);
  });
});

test("W1-T15992 criterion 2: an ops-catalog task's notes are filed as follow-up clauses into the private plan and never posted on the PR", async () => {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => { rows.push([step, extra]); };
  const gh = notePorts();
  const filed: unknown[] = [];
  const note = finding({ key: "k1" });
  await deliverReviewNotesAfterPost({ catalog: "ops", owner: "acme", repo: "remudero", prNumber: 41, headSha: HEAD,
    provider: "codex", model: "gpt-6.2-sol", notes: [note], ports: gh.ports,
    filer: async (input) => { filed.push(input); return { filed: ["e1"], updated: [], unchanged: [], triaged: [] }; } }, log);
  assert.equal(gh.posted.length, 0, "nothing reaches the public PR");
  assert.deepEqual(filed, [{ owner: "acme", repo: "remudero", prNumber: 41, headSha: HEAD, provider: "codex", model: "gpt-6.2-sol",
    followUps: [noteFollowUp(note)] }]);
  assert.equal(noteFollowUp(note).clause,
    "note at src/changed.ts:3 (naming): the flag name hides that it is a boolean Fix: rename changed to isChanged");
  assert.deepEqual(rows.map(([s, e]) => [s, e.where, e.notes]), [[REVIEW_NOTES_DELIVERED_STEP, "filed", 1]]);
  rows.length = 0;
  await deliverReviewNotesAfterPost({ catalog: "ops", owner: "acme", repo: "remudero", prNumber: 41, headSha: HEAD,
    provider: "codex", model: "gpt-6.2-sol", notes: [note], ports: gh.ports, filer: null }, log);
  assert.deepEqual([gh.posted.length, rows.length], [0, 0], "no filer files nothing and posts nothing");
});

test("W1-T15992 criterion 3: invariant:notes-change-no-verdict — delivery runs after the post; a failure is one row, and no notes, no PR number or no ports do nothing", async (t) => {
  const rows: Array<[string, Record<string, unknown>]> = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => { rows.push([step, extra]); };
  const base = { owner: "acme", repo: "remudero", prNumber: 41 as number | undefined, headSha: HEAD, provider: "codex",
    model: "gpt-6.2-sol", filer: null };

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
      existingBodies: async () => [], postReview: async () => { throw new Error("HTTP 422: line must be part of the diff"); } } }, log);
    assert.deepEqual(rows.map(([s, e]) => [s, e.where, e.error]), [[REVIEW_NOTES_FAILED_STEP, "inline", "HTTP 422: line must be part of the diff"]]);
  });

  await t.test("no notes, no pull request number or null ports do nothing", async () => {
    rows.length = 0;
    let calls = 0;
    const counting: InlineNotePorts = { existingBodies: async () => { calls++; return []; }, postReview: async () => { calls++; } };
    await deliverReviewNotesAfterPost({ ...base, catalog: "public", notes: [], ports: counting }, log);
    await deliverReviewNotesAfterPost({ ...base, prNumber: undefined, catalog: "public", notes: [finding({ key: "k1" })], ports: counting }, log);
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
