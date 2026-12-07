// W1-T16317: a line note opens a conversation, and on a repo whose main requires every conversation resolved an
// unresolved note blocks the merge (wreckterra #63 sat blocked behind 5 non-blocking note threads on 2026-12-07).
// Craig chose to put the notes in the review body on such repos. Elsewhere they stay inline (W1-T15992).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ReviewFinding } from "#src/lib/review-findings.js";
import { bodyNoteKey, inlineNoteMarker, liveInlineNotePorts, postInlineNotes, type InlineNotePorts } from "#src/lib/review-inline-notes.js";

const HEAD = "b".repeat(40);

function finding(key: string, path = "src/App.tsx", line = 130): ReviewFinding {
  return {
    id: `id-${key}-${line}`, lineageKey: key, criterion: 1, category: "lifecycle", severity: "low",
    mechanism: "a retry restarts the renderer count", remedy: "keep the count across runtimes",
    anchor: { path, line, kind: "changed", status: "verified", evidenceDigest: "d" },
  } as ReviewFinding;
}

/** In-memory ports: the protection answer, the review bodies and line comments standing, and every review posted. */
function ports(required: () => Promise<boolean>) {
  const posted: Array<Parameters<InlineNotePorts["postReview"]>[0]> = [];
  const bodies: string[] = [];
  const p: InlineNotePorts = {
    existingComments: async () => [],
    postReview: async (review) => { posted.push(review); bodies.push(review.body); },
    conversationResolutionRequired: required,
    existingReviewBodies: async () => [...bodies],
  };
  return { p, posted };
}

test("W1-T16317 criterion 1: a repo requiring resolved conversations gets its notes in the review body", async () => {
  const gh = ports(async () => true);
  const first = await postInlineNotes(HEAD, [finding("k1"), finding("k2", "src/sim/difficulty.ts", 12)], gh.p);
  assert.deepEqual(first.posted, ["k1", "k2"]);
  assert.equal(first.where, "review-body");
  assert.match(first.reason!, /requires every conversation resolved/);
  assert.equal(gh.posted.length, 1, "one review for the round");
  assert.deepEqual(gh.posted[0]!.comments, [], "no line comment, so no conversation opens");
  const body = gh.posted[0]!.body;
  assert.match(body, /^Review notes: 2 non-blocking suggestions from the reviewer\. They do not change the verdict\./);
  assert.ok(body.includes(`- \`src/App.tsx:130\` ${inlineNoteMarker("k1")} **Review note (not blocking, lifecycle):** a retry restarts the renderer count`), body);
  assert.ok(body.includes("  Suggested fix: keep the count across runtimes"), body);
  assert.ok(body.includes(bodyNoteKey(finding("k2", "src/sim/difficulty.ts", 12))), body);

  // A later round never reposts a standing note; a new one, or the same key on another line, posts once.
  const second = await postInlineNotes(HEAD, [finding("k1"), finding("k2", "src/sim/difficulty.ts", 12), finding("k1", "src/App.tsx", 183),
    finding("k3"), finding("k3")], gh.p);
  assert.deepEqual(second.already, ["k1", "k2", "k3"]);
  assert.deepEqual(second.posted, ["k1", "k3"]);
  assert.equal(gh.posted.length, 2);
  assert.deepEqual(gh.posted[1]!.comments, []);
  const third = await postInlineNotes(HEAD, [finding("k1"), finding("k3")], gh.p);
  assert.deepEqual(third, { posted: [], already: ["k1", "k3"], where: "review-body", reason: third.reason });
  assert.equal(gh.posted.length, 2, "nothing new posts nothing");

  // The live reader: the PR's base ref, then its protection.
  const calls: string[] = [];
  const live = liveInlineNotePorts("o", "r", 63, async (args) => {
    const path = args[1]!;
    calls.push(path);
    if (path === "repos/o/r/pulls/63") return { base: { ref: "main" } };
    if (path === "repos/o/r/branches/main/protection") return { required_conversation_resolution: { enabled: true } };
    if (path.startsWith("repos/o/r/pulls/63/reviews?")) return path.endsWith("page=1") ? [{ body: "a" }, { body: null }] : [];
    throw new Error(`unexpected ${path}`);
  });
  assert.equal(await live.conversationResolutionRequired!(), true);
  assert.deepEqual(await live.existingReviewBodies!(), ["a"]);
  assert.deepEqual(calls, ["repos/o/r/pulls/63", "repos/o/r/branches/main/protection", "repos/o/r/pulls/63/reviews?per_page=100&page=1"]);
});

test("W1-T16317 criterion 2: an unreadable protection sends notes to the body and an unprotected main keeps them inline", async () => {
  const unreadable = ports(async () => { throw new Error("gh api: HTTP 403 Resource not accessible by integration"); });
  const r = await postInlineNotes(HEAD, [finding("k1")], unreadable.p);
  assert.equal(r.where, "review-body");
  assert.match(r.reason!, /branch protection unreadable.*HTTP 403/);
  assert.deepEqual(unreadable.posted[0]!.comments, []);

  const open = ports(async () => false);
  const inline = await postInlineNotes(HEAD, [finding("k1")], open.p);
  assert.equal(inline.where, "inline");
  assert.deepEqual(open.posted[0]!.comments.map((c) => [c.path, c.line]), [["src/App.tsx", 130]], "the line note stays inline");

  // The live reader: 404 "Branch not protected" is no rule; any other failure, or no base ref, throws.
  const reader = (protection: () => unknown, pr: unknown = { base: { ref: "main" } }) =>
    liveInlineNotePorts("o", "r", 7, async (args) => (args[1] === "repos/o/r/pulls/7" ? pr : protection())).conversationResolutionRequired!();
  assert.equal(await reader(() => { throw new Error("gh api repos/o/r/branches/main/protection\ngh: Branch not protected (HTTP 404)"); }), false);
  assert.equal(await reader(() => ({ required_conversation_resolution: { enabled: false } })), false);
  assert.equal(await reader(() => ({})), false);
  await assert.rejects(reader(() => { throw new Error("gh: Resource not accessible by integration (HTTP 403)"); }), /HTTP 403/);
  await assert.rejects(reader(() => ({}), { base: {} }), /base branch is unreadable/);
  await assert.rejects(liveInlineNotePorts("o", "r", 7, async () => ({})).existingReviewBodies!(), /reviews are unreadable/);
});
