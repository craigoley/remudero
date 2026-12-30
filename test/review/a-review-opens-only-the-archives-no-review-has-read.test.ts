/**
 * W1-T20002 — a review's look at its pull request's earlier attempts opens only the archives no review has read.
 *
 * Measured 2026-12-30: this one read unpacked 134 GiB of log archives in six hours, because each review opened again every
 * archive cut since its pull request was made.
 */
import assert from "node:assert/strict";
import { readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { reviewerTailHistory, reviewerTailHistorySteps } from "#src/lib/reviewer-duration-tail.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SHADOW = "review.semantic_incomplete.shadow";
const STEPS = reviewerTailHistorySteps(SHADOW, "review.recorded");
const url = (n: number) => `https://github.com/acme/remudero/pull/${n}`;
const CREATED = { prCreatedAt: "2026-12-29T00:00:00.000Z" };
const row = (step: string, run_id: string, ts: string, pr = 1) => ({ step, run_id, ts, task_id: `PR-${pr}`, pr_url: url(pr) });
const STAMP = new Date(Date.parse("2026-12-30T00:00:00.000Z"));

const archives = (dir: string) => readdirSync(dir).filter((name) => /^ledger\..+\.ndjson\.gz$/.test(name)).sort().map((name) => join(dir, name));
/** Same size, same time, unreadable bytes: an archive that is opened now gives no rows. */
function scramble(path: string): void {
  writeFileSync(path, Buffer.alloc(statSync(path).size, 0x2a));
  utimesSync(path, STAMP, STAMP);
}

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "review-tail-archives");
  writeLedger([], { dir, rotations: [
    { at: "2026-12-29T01:00:00.000Z", gz: true, rows: [row(SHADOW, "stop-a", "2026-12-29T00:30:00.000Z"), row("review.recorded", "stop-a", "2026-12-29T00:31:00.000Z"),
      row("ci.polling", "noise", "2026-12-29T00:32:00.000Z"), row("review.posted", "other", "2026-12-29T00:33:00.000Z", 2)] },
    { at: "2026-12-29T02:00:00.000Z", gz: true, rows: [row("review.semantic_incomplete", "stop-b", "2026-12-29T01:30:00.000Z"), row("review.posted", "done", "2026-12-29T01:40:00.000Z")] },
  ] });
  for (const path of archives(dir)) utimesSync(path, STAMP, STAMP);
  const read = async (pr: number, live: Record<string, unknown>[] = [], opts: { prCreatedAt?: string } = CREATED) =>
    (await reviewerTailHistory(join(dir, "ledger.ndjson"), live, url(pr), STEPS, opts)).map((r) => r.run_id);
  return { dir, read };
}

test("W1-T20002: a second review reads the same history without opening an archive, and so does a review of another pull request", async (t) => {
  const f = fixture(t);
  const first = await f.read(1);
  assert.deepEqual(first, ["stop-a", "stop-a", "stop-b", "done"]);
  for (const path of archives(f.dir)) scramble(path);
  assert.deepEqual(await f.read(1), first);
  assert.deepEqual(await f.read(2), ["other"]);
  assert.deepEqual(await f.read(1, [row("review.posted", "done", "2026-12-29T01:40:00.000Z")]), first, "a row that live still holds counts once");
  assert.deepEqual(await f.read(1, [], { prCreatedAt: "2026-12-29T01:30:00.000Z" }), ["stop-b", "done"], "only archives cut in its lifetime");
});

test("W1-T20002: an archive that changed is read again, not answered from what was kept", async (t) => {
  const f = fixture(t);
  await f.read(1);
  const [first] = archives(f.dir);
  writeLedger([], { dir: f.dir, rotations: [{ at: "2026-12-29T01:00:00.000Z", gz: true, rows: [row(SHADOW, "rewritten", "2026-12-29T00:30:00.000Z")] }] });
  assert.equal(archives(f.dir)[0], first, "fixture: the same archive, rewritten");
  assert.deepEqual(await f.read(1), ["rewritten", "stop-b", "done"]);
});

test("W1-T20002: hundreds of rows over many archives come back whole and in order, first read and later ones", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-tail-many");
  const start = Date.parse("2026-12-29T01:00:00.000Z");
  const kinds = [SHADOW, "review.recorded", "review.semantic_incomplete", "review.posted"];
  const expected: string[] = [];
  const rotations = Array.from({ length: 40 }, (_, archive) => {
    const rows = Array.from({ length: 30 }, (_, i) => {
      const pr = i % 3 === 2 ? 2 : 1;
      if (pr === 1) expected.push(`run-${archive}-${i}`);
      return row(kinds[i % kinds.length]!, `run-${archive}-${i}`, new Date(start + archive * 600_000 + i * 1000).toISOString(), pr);
    });
    return { at: new Date(start + archive * 600_000 + 300_000).toISOString(), gz: true, rows };
  });
  writeLedger([], { dir, rotations });
  const read = async (pr: number) => (await reviewerTailHistory(join(dir, "ledger.ndjson"), [], url(pr), STEPS, CREATED)).map((r) => r.run_id);
  assert.equal(expected.length, 800);
  assert.deepEqual(await read(1), expected, "the read that fills what is kept");
  assert.deepEqual(await read(1), expected, "the read answered from what is kept");
  assert.equal((await read(2)).length, 400);
});
