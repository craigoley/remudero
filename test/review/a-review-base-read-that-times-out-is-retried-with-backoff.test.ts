/**
 * W1-T11154 — test/review/a-review-base-read-that-times-out-is-retried-with-backoff.test.ts
 *
 * OBSERVED 2026-11-02: 28 reviews in a week withheld their verdict because one origin/main read, healthy at about 208 ms,
 * was killed at its 120 s bound on a loaded host. The read is now tried again before the ids read unknown.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { medianReviewRunMs } from "#src/lib/daemon.js";
import {
  gitBlobRunnerAsync, REVIEW_BASE_READ_GIT_TIMEOUT_MS, REVIEW_HEARTBEAT_SILENCE_FLOOR_MS, REVIEW_LOCK_TTL_MS, reviewHeartbeat,
  reviewLaneCancellation, reviewLanePr, reviewTaskIdEvidenceAsync, ReviewGitTimeout, type AsyncGitBlobRunner, type BaseReadRetryPorts,
} from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const MIN = 60_000, T0 = 1_800_000_000_000, BOUND = REVIEW_BASE_READ_GIT_TIMEOUT_MS;
const HEAD = "plan/base-read-retry", BASE_ID = "W1-T9201", NEW_ID = "W1-T9203";
const BASE_FILE = `plan/tasks.d/${BASE_ID}-base.yaml`, ADDED_FILE = `plan/tasks.d/${NEW_ID}-added.yaml`;
const DIFF = `diff --git a/${ADDED_FILE} b/${ADDED_FILE}\n+++ b/${ADDED_FILE}\n@@\n+- id: ${NEW_ID}\n+  title: t\n+- id: ${BASE_ID}\n+  title: t\n`;
const noAnchors = (ids: string[]) => new Map(ids.map((id) => [id, { status: "absent" as const }]));
const timedOut = () => new ReviewGitTimeout(`git cat-file timed out after ${BOUND}ms and was killed`);
const WITHHELD = { baseDeclarations: [], ownership: [NEW_ID, BASE_ID].map((id) =>
  ({ id, file: ADDED_FILE, kind: "unknown", reason: `base-unreadable: ${timedOut().message}` })) };

/** A review of a pull request that files NEW_ID, whose first `timeouts` base reads time out, on a clock no test waits for. */
function world(t: TestContext, timeouts: number, fakes: { medianMs?: number; loads?: (atMs: number) => number } = {}) {
  const repo = gitRepo({ kind: "review-base-retry" });
  t.after(() => repo.cleanup());
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(repo.dir, BASE_FILE), `- id: ${BASE_ID}\n  title: base\n`);
  repo.git("add", "plan");
  repo.git("commit", "-q", "-m", "plan at main");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const git = gitBlobRunnerAsync(repo.dir);
  let elapsed = 0;
  const readsAt: number[] = [], sleeps: number[] = [], rows: Row[] = [];
  const run: AsyncGitBlobRunner = async (args, stdin) => {
    if (args[0] === "ls-tree" && args.includes("--name-only")) readsAt.push(elapsed);
    if (args[0] === "cat-file" && readsAt.length <= timeouts) {
      elapsed += BOUND;
      throw timedOut();
    }
    return git(args, stdin);
  };
  const ports: BaseReadRetryPorts = {
    clock: clockFromMillisFn(() => T0 + elapsed),
    sleep: async (ms) => { sleeps.push(ms); elapsed += ms; },
    load1: () => fakes.loads?.(elapsed) ?? 40,
    medianReviewMs: async () => fakes.medianMs,
    record: (row) => void rows.push(row),
  };
  const evidence = (retry: Partial<BaseReadRetryPorts> = ports, runGit = run) => reviewTaskIdEvidenceAsync(DIFF, HEAD, repo.dir, noAnchors, runGit, retry);
  const asRunReviewCalls = () => reviewTaskIdEvidenceAsync(DIFF, HEAD, repo.dir, noAnchors, run);
  return { run, ports, evidence, asRunReviewCalls, readsAt, sleeps, rows };
}

/** A home whose configured instance has `ledger` as its live ledger; the production defaults read and write it. */
function instance(t: TestContext, ledger: Row[]) {
  const { dir } = ownedFixtureDir(t, "review-base-retry-home"), state = join(dir, "instance", "state"), path = join(state, "ledger.ndjson");
  for (const made of [state, join(dir, ".config", "remudero")]) mkdirSync(made, { recursive: true });
  writeFileSync(join(dir, ".config", "remudero", "config.json"), JSON.stringify({ root: join(dir, "instance") }));
  if (ledger.length > 0) writeFileSync(path, ledger.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const home = process.env.HOME;
  t.after(() => { process.env.HOME = home; });
  process.env.HOME = dir;
  const retries = (): Row[] => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row)
    .filter((row) => row.step === "review.base_read_retry") : [];
  return { path, retries };
}

const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

test("W1-T11154 criterion 1: a base read that times out twice is retried with a doubling wait and answers as a first read does", async (t) => {
  const healthy = world(t, 0), first = await healthy.evidence();
  assert.deepEqual(first, { ownership: [{ id: NEW_ID, file: ADDED_FILE, kind: "unreserved" }], baseDeclarations: [{ id: BASE_ID, file: BASE_FILE }] });
  assert.deepEqual([healthy.readsAt, healthy.sleeps, healthy.rows], [[0], [], []], "a healthy read waits for nothing");

  const loaded = world(t, 2, { medianMs: 20 * MIN });
  assert.deepEqual(await loaded.evidence(), first);
  assert.deepEqual(loaded.readsAt, [0, 2 * BOUND, 5 * BOUND], "120 s waited after the first timeout, 240 s after the second");
});

test("W1-T11154 criterion 1: retries stop at the median review length, and earlier when the review's claim would run out", async (t) => {
  const reads = async (medianMs: number | undefined, lane?: number) => {
    const w = world(t, Infinity, { medianMs });
    const evidence = await (lane === undefined ? w.evidence() : reviewLanePr.admitted({}, T0 - lane, () => w.evidence()));
    assert.deepEqual(evidence, WITHHELD);
    // The last read, at its worst, and a median review after it end before the claim does.
    if (w.readsAt.length > 1) assert.ok((lane ?? 0) + w.readsAt.at(-1)! + 3 * BOUND + (medianMs ?? 0) <= REVIEW_LOCK_TTL_MS);
    return w.readsAt.length;
  };
  assert.equal(await reads(undefined), 2, "no history: one retry");
  assert.equal(await reads(4 * MIN), 1, "the first retry would start at the median itself");
  assert.equal(await reads(8 * MIN), 2);
  assert.equal(await reads(12 * MIN), 3);
  assert.equal(await reads(25 * MIN), 3);
  assert.equal(await reads(30 * MIN), 2, "the claim has no room for the second retry");
  assert.equal(await reads(35 * MIN), 1, "the claim has no room for a retry");
  assert.equal(await reads(12 * MIN, 25 * MIN), 1, "time the review already used counts against its claim");
});

test("W1-T11154 criterion 1: a retry starts early once the load falls below the load at the timeout", async (t) => {
  const w = world(t, 1, { medianMs: 20 * MIN, loads: (at) => at < BOUND + MIN ? 40 : 12 });
  assert.equal((await w.evidence()).baseDeclarations?.length, 1);
  assert.deepEqual(w.sleeps, [MIN], "the load is looked at each minute, and the wait of 120 s ended at the first look");
  assert.deepEqual(w.readsAt, [0, BOUND + MIN]);
});

test("W1-T11154 criterion 2: a read still timing out after its retry reads every added id unknown, and only a timeout is retried", async (t) => {
  const hung = world(t, Infinity);
  assert.deepEqual(await hung.evidence(), WITHHELD);
  assert.equal(hung.readsAt.length, 2);

  const failing = world(t, 0);
  let calls = 0;
  const failed = await failing.evidence(failing.ports, async () => { calls++; throw new Error("git ls-tree failed: bad object"); });
  assert.deepEqual([failed.baseDeclarations, failed.ownership?.map((f) => f.kind)], [[], ["unreserved", "unreserved"]], "read as an empty base, as before");
  assert.equal(calls, 2, "one listing and one baseline read: neither is tried again");

  const baseline = world(t, 0);
  const shown = await baseline.evidence(baseline.ports, (args, stdin) => args[0] === "show" ? Promise.reject(timedOut()) : baseline.run(args, stdin));
  assert.match(String(shown.ownership?.[0]?.kind === "unknown" && shown.ownership[0].reason), /^baseline-unreadable: /);
  assert.deepEqual([baseline.readsAt.length, baseline.rows], [1, []], "the baseline's own timeout keeps its old answer");
});

test("W1-T11154 criterion 3: each retry records its attempt, the timed-out read's time, the wait and the load at each attempt", async (t) => {
  const w = world(t, 2, { medianMs: 20 * MIN, loads: (at) => at < 5 * MIN ? 40 : at < 7 * MIN ? 44 : 30 });
  await w.evidence();
  assert.deepEqual(w.rows, [
    { attempt: 1, timed_out_after_ms: BOUND, wait_ms: BOUND, load1: 40, retry_load1: 40, median_review_ms: 20 * MIN, head_ref: HEAD },
    { attempt: 2, timed_out_after_ms: BOUND, wait_ms: MIN, load1: 44, retry_load1: 30, median_review_ms: 20 * MIN, head_ref: HEAD },
  ]);
});

test("W1-T11154: the wait beats the running review's heartbeat, so its claim is never silent for long", async (t) => {
  const w = world(t, 2, { medianMs: 20 * MIN }), beats: Array<{ at: number; phase: unknown }> = [];
  const startReview = async (): Promise<void> => {
    await Promise.resolve();
    // As runReview does: the heartbeat starts with the claim, and later steps of the same run never receive it.
    const beat = reviewHeartbeat((row) => beats.push({ at: w.ports.clock.now() - T0, phase: row.phase }), () => w.ports.clock.now(), { runId: "review-PR7-1", headSha: "a".repeat(40) });
    beat("claimed");
    await Promise.resolve();
    await w.evidence();
  };
  await startReview();
  assert.deepEqual(beats, [{ at: 0, phase: "claimed" }, ...[2, 3, 4, 6, 7, 8, 9, 10].map((minute) => ({ at: minute * MIN, phase: "base-read-retry" }))]);
  assert.ok(2 * BOUND < REVIEW_HEARTBEAT_SILENCE_FLOOR_MS);
  await world(t, 1).evidence();
  assert.equal(beats.length, 9, "outside that review nothing beats its heartbeat");
});

test("W1-T11154: with no ports given, as runReview calls it, the retry reads the instance's reviews and records there", async (t) => {
  const posted = (pr: number, startedAt: number, tookMs: number, extra: Row = {}): Row => ({ step: "review.posted", task_id: `PR-${pr}`,
    run_id: `review-PR${pr}-${startedAt}`, pr_url: `https://github.com/acme/app/pull/${pr}`, ts: new Date(startedAt + tookMs).toISOString(), ...extra });
  const reviews: Row[] = [
    posted(1, T0, 8 * MIN), posted(2, T0, 20 * MIN), posted(3, T0, MIN, { review_reused: true }), posted(4, T0, 0),
    { step: "sweep.review_started", run_id: "SWEEP-1", task_id: "SWEEP", pr_number: 5, ts: new Date(T0).toISOString() },
    posted(5, T0, 11 * MIN, { run_id: "DAEMON-1" }), posted(6, T0, 3 * MIN, { run_id: "DAEMON-1" }), posted(7, T0, 3 * MIN, { pr_url: "none" }),
  ];
  const before = timers();
  for (const [ledger, median] of [[reviews, 11 * MIN], [reviews.slice(0, 2), 14 * MIN]] as const) {
    assert.equal(medianReviewRunMs(ledger.map((row) => JSON.stringify(row))), median);
    const { retries } = instance(t, ledger), w = world(t, 2);
    // Times out at once, so the real waits are a millisecond or two.
    assert.equal((await w.asRunReviewCalls()).baseDeclarations?.length, 1);
    const rows = retries();
    assert.deepEqual(rows.map((row) => [row.run_id, row.task_id, row.attempt, row.median_review_ms, row.head_ref]),
      [1, 2].map((attempt) => ["review-base-read", "SWEEP", attempt, median, HEAD]), "the daemon's median, read from the live ledger");
    for (const row of rows) for (const field of ["load1", "retry_load1", "wait_ms", "timed_out_after_ms"]) assert.ok(Number.isFinite(row[field]), field);
  }
  assert.equal(timers(), before, "no timer is left");
});

test("W1-T11154: a ledger that can be neither read nor written still gives the read its one retry", async (t) => {
  const { path } = instance(t, []), said = t.mock.method(console, "error", () => {});
  mkdirSync(path);
  const w = world(t, 1);
  assert.equal((await w.asRunReviewCalls()).baseDeclarations?.length, 1);
  assert.deepEqual(said.mock.calls.map(({ arguments: [line] }) => /^review: .* was not (read|recorded): ./.exec(String(line))?.[1]), ["read", "recorded"]);
});

test("W1-T11154: a cancelled review stops waiting at once and leaves no timer", async (t) => {
  const w = world(t, Infinity), { sleep: _, ...ports } = w.ports, lane = new AbortController();
  let before = 0, pending: ReturnType<typeof w.evidence> | undefined;
  await new Promise<unknown>((resolve) => {
    ports.medianReviewMs = async () => { before = timers(); resolve(undefined); return 20 * MIN; };
    pending = reviewLaneCancellation.run(lane.signal, () => w.evidence(ports));
    void pending.finally(() => resolve(undefined));
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers(), before + 1, "the wait has begun");
  lane.abort();
  assert.deepEqual(await pending, WITHHELD);
  assert.deepEqual([w.readsAt.length, w.rows, timers()], [1, [], before]);
});
