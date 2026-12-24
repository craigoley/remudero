import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { medianReviewRunMs, recycleWaitAdmission } from "#src/lib/daemon.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-23T20:41:55.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const row = (fields: Record<string, unknown>) => JSON.stringify(fields);

/** A finished review as the review process writes it: its run id carries the PR and the time it started. */
const posted = (pr: number, endMs: number, lengthMs: number, extra: Record<string, unknown> = {}) =>
  row({ ts: iso(endMs), step: "review.posted", run_id: `review-PR${pr}-${endMs - lengthMs}`, pr_url: `https://github.com/o/r/pull/${pr}`, ...extra });
const started = (pr: number, atMs: number) => row({ ts: iso(atMs), step: "sweep.review_started", pr_number: pr });

/** The ledger 25 minutes after a rotation. Three 20-minute reviews began before it, so only the 46-second one has both rows. */
const slice = [
  posted(1, T0 - 20 * MIN, 20 * MIN), posted(2, T0 - 15 * MIN, 19 * MIN), posted(3, T0 - 10 * MIN, 21 * MIN),
  started(4, T0 - 5 * MIN), posted(4, T0 - 5 * MIN + 46_000, 46_000),
];

test("W1-T18503 criterion 1: a review that began before the ledger's first row is measured from its own end row", () => {
  assert.equal(medianReviewRunMs(slice), 19.5 * MIN);
  assert.equal(medianReviewRunMs(slice.slice(0, 3)), 20 * MIN, "no start row is needed");
});

test("W1-T18503 criterion 2: a waiting restart lets no review in that outlasts the run it waits for", (t) => {
  const { dir } = ownedFixtureDir(t, "review-length");
  mkdirSync(join(dir, "inflight"), { recursive: true });
  // Every build took 30 minutes and this one is 20 minutes in, so the wait has ten minutes left.
  writeFileSync(join(dir, "inflight", "W1-T1.lock"), JSON.stringify({ run_id: "build-1", startedAt: iso(T0 - 20 * MIN) }));
  const builds = [1, 2, 3].map((i) => row({ ts: iso(T0 - 25 * MIN + i), run_id: `old-${i}`, step: "implement.done", worker_duration_ms: 30 * MIN }));
  const admits = (reviews: string[]) => recycleWaitAdmission({ ledgerLines: [...builds, ...reviews], stateDir: dir, nowMs: () => T0,
    lengthsMs: { review: medianReviewRunMs(reviews) } }, () => {})("review");
  assert.equal(admits(slice), false);
  assert.equal(admits([posted(5, T0 - MIN, 4 * MIN)]), true, "the control: a review that fits is let in");
});

test("W1-T18503 criterion 3: a verdict posted again from an earlier review is not a review length", () => {
  assert.equal(medianReviewRunMs([...slice.slice(0, 3), ...[6, 7, 8, 9].map((pr) => posted(pr, T0, 2_000, { review_reused: true }))]), 20 * MIN);
});

test("W1-T18503 criterion 4: invariant:a-row-without-its-own-start-is-paired, a daemon's own review counts from its start row", () => {
  const daemonRow = (pr: number, endMs: number) => row({ ts: iso(endMs), step: "review.posted", run_id: `DAEMON-${T0 - 600 * MIN}-7`, pr_url: `https://github.com/o/r/pull/${pr}` });
  assert.equal(medianReviewRunMs([started(1, T0 - 7 * MIN), daemonRow(1, T0)]), 7 * MIN);
  assert.equal(medianReviewRunMs([daemonRow(1, T0)]), undefined, "the daemon's age is not a review length");
  const otherPr = row({ ts: iso(T0), step: "review.posted", run_id: `review-PR2-${T0 - 90 * MIN}`, pr_url: "https://github.com/o/r/pull/1" });
  assert.equal(medianReviewRunMs([started(1, T0 - 7 * MIN), otherPr]), 7 * MIN, "another pull request's run id is not used");
});
