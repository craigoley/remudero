import assert from "node:assert/strict";
import test from "node:test";

import { checkRunsRestArgs, createHeadReadGate, readingEveryCheckRunAttempt, rememberCheckRunPages, rollupFor, rollupForAsync } from "#src/lib/open-prs-rest.js";
import { pendingQualityGateNames } from "#src/lib/sweep.js";
import { attachPostedGateIds } from "#src/lib/tick-read-worker.js";
import { fakeHeadChecks } from "#test/helpers/fake-github.js";

// Main commit 89d834993b, 2026-12-27 09:05 to 09:22: GitHub's list grew from 132 to 223 check runs while eight reads in a row
// failed with "fewer than GitHub's total_count". The list is newest first, so each check that registered between two page
// reads was on the page already read.
const HEAD = "89d834993b047b959d0c3833664a60ffa0ff021d";

interface Run { id: number; name: string; status: string; conclusion: string; external_id: string; head_sha: string }
const run = (id: number, name = `check-${id}`): Run =>
  ({ id, name, status: "completed", conclusion: "success", external_id: `gate-${id}`, head_sha: HEAD });
/** Run ids `from` down to 1, the order GitHub serves them. */
const newestFirst = (from: number): Run[] => Array.from({ length: from }, (_, index) => run(from - index));

/** GitHub's list for one head. `arrivals[n]` register after read n of the list, at its front. */
function registering(runs: Run[], arrivals: Record<number, Run[]>) {
  const io = fakeHeadChecks(HEAD, runs);
  const read = (args: string[]): unknown => {
    const answer = io.read(args);
    if (args[1]!.includes("/check-runs?")) runs.unshift(...arrivals[io.checkReads()] ?? []);
    return answer;
  };
  return { ...io, read };
}
const names = (rollup: ReadonlyArray<unknown>) => rollup.map((row) => (row as { name?: string }).name);

test("W1-T19421 criterion 1: a check that registers between two page reads is in the rollup", async () => {
  const io = registering(newestFirst(102), { 1: [run(103, "commitlint")] });
  const rollup = await rollupForAsync("o", "r", HEAD, io.read);
  assert.equal(rollup.length, 103);
  assert.equal(new Set(names(rollup)).size, 103, "the run met on both pages is counted once");
  assert.ok(names(rollup).includes("commitlint"));
  assert.deepEqual(pendingQualityGateNames(rollup, ["commitlint"]), []);
  assert.equal(io.checkReads(), 3, "two pages, and the first page once more");

  const sync = rollupFor("o", "r", HEAD, registering(newestFirst(102), { 1: [run(103, "commitlint")] }).read);
  assert.deepEqual(sync, rollup, "the loop-blocking reader gives the same answer");
});

test("W1-T19421 criterion 2: checks that keep registering are all read, and the read ends when they stop", async () => {
  const batch = (from: number, count: number) => newestFirst(from + count - 1).slice(0, count);
  const io = registering(newestFirst(132), { 1: batch(133, 1), 2: batch(134, 120), 3: batch(254, 3), 5: batch(257, 1) });
  const rollup = await rollupForAsync("o", "r", HEAD, io.read);
  assert.equal(rollup.length, 257);
  assert.equal(new Set(names(rollup)).size, 257);
});

test("W1-T19421 criterion 3: a check that registers while every attempt is listed is not replaced by a repeated one", async () => {
  const io = registering(newestFirst(102), { 1: [run(103, "commitlint")] });
  const listing = await readingEveryCheckRunAttempt("o", "r", HEAD, io.read)(checkRunsRestArgs("o", "r", HEAD)) as { total_count: number; check_runs: Run[] };
  assert.equal(listing.total_count, 103);
  assert.deepEqual(listing.check_runs.map(({ id }) => id).sort((a, b) => b - a), newestFirst(103).map(({ id }) => id));
});

test("W1-T19421 criterion 4: each check keeps its own identity when the first page is read again", async () => {
  const io = registering(newestFirst(102), { 1: [run(103, "commitlint")] });
  const kept = new Map<string, unknown>();
  const rollup = await rollupForAsync("o", "r", HEAD, async (args) => {
    const response = io.read(args);
    rememberCheckRunPages(kept, args, response);
    return response;
  });
  attachPostedGateIds(rollup, kept.get(checkRunsRestArgs("o", "r", HEAD)[1]!));
  for (const row of rollup as Array<{ name?: string; externalId?: string }>) {
    assert.equal(row.externalId, row.name === "commitlint" ? "gate-103" : row.name!.replace("check", "gate"));
  }
});

test("W1-T19421: a sweep that may skip an unchanged head replays the read with its second first page", async () => {
  const gate = createHeadReadGate();
  const io = registering(newestFirst(102), { 1: [run(103, "commitlint")] });
  const sweep = (nowMs: number) => {
    gate.beginSweep({ heads: new Set([HEAD]), changed: [], nowMs, recheckMs: 60_000 });
    return rollupForAsync("o", "r", HEAD, async (args) => gate.wrap(io.read)(args));
  };
  const first = await sweep(1_000);
  const reads = io.paths.length;
  assert.equal(first.length, 103);
  assert.deepEqual(await sweep(2_000), first);
  assert.equal(io.paths.length, reads);
});

test("W1-T19421: a list that stays short of GitHub's count is unreadable, never a rollup", async () => {
  const short = () => fakeHeadChecks(HEAD, newestFirst(104), (page) => newestFirst(103).slice((page - 1) * 100, page * 100));
  const io = short();
  await assert.rejects(rollupForAsync("o", "r", HEAD, io.read), /check runs for 89d834993b\w+: read 103, fewer than GitHub's total_count/);
  assert.equal(io.checkReads(), 3, "it gives up after one more look at the first page");
  assert.throws(() => rollupFor("o", "r", HEAD, short().read), /read 103, fewer than GitHub's total_count/);
  await assert.rejects(readingEveryCheckRunAttempt("o", "r", HEAD, short().read)(checkRunsRestArgs("o", "r", HEAD)),
    /check-run attempts for 89d834993b\w+: read 103, fewer than GitHub's total_count/);
});

test("W1-T19421: a settled list costs one read for each page", async () => {
  for (const [runs, reads] of [[100, 1], [104, 2], [230, 3]] as const) {
    const io = fakeHeadChecks(HEAD, newestFirst(runs));
    assert.equal((await rollupForAsync("o", "r", HEAD, io.read)).length, runs);
    assert.equal(io.checkReads(), reads);
  }
});
