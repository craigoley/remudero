import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { landTaskFilesAsync } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const epoch = Date.parse("2026-12-01T12:00:00Z");
const minute = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const paths = ["plan/tasks.d/first.yaml", "plan/tasks.d/second.yaml", "plan/tasks.d/third.yaml"] as const;
const input = (relPath: string) => ({
  relPath, content: "- id: W1-T97530\n  note: queued edit\n",
  claim: `apply the queued edit to ${relPath}`, proof: `grep: queued edit in ${relPath}`,
});
/** gh exports an unset GraphQL time as Go's zero time. */
const unset = "0001-01-01T00:00:00Z";
/** A CheckRun exactly as `gh pr list --json statusCheckRollup` exports it: a runner start, and no creation time. */
const check = (conclusion: string, startedAt?: string) => ({
  __typename: "CheckRun", name: "acceptance-author-gate", workflowName: "ci",
  status: conclusion ? "COMPLETED" : startedAt ? "IN_PROGRESS" : "QUEUED", conclusion,
  startedAt: startedAt ?? unset, completedAt: conclusion && startedAt ? startedAt : unset,
  detailsUrl: "https://github.com/example/landing/actions/runs/7/job/8",
});
/** A StatusContext as gh exports it: its createdAt arrives named startedAt. */
const status = (state: string, createdAt: string) => ({
  __typename: "StatusContext", context: "acceptance-author-gate", state, targetUrl: "https://ci.example/build/1", startedAt: createdAt,
});

function landing(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "task-files-check-timing");
  const { origin, clone } = originWithClone(join(dir, "checkout"), {
    scope: t, seed: Object.fromEntries(paths.map((path) => [path, "- id: W1-T97530\n  note: on main\n"])),
  });
  const repo = { owner: "example", repo: "landing" };
  const url = `https://github.com/${repo.owner}/${repo.repo}/pull/1`;
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  let branch: string;
  let openedAt: string;
  let now = epoch;
  let mainEdits = 0;
  let mergeable = "MERGEABLE";
  let closed = false;
  let listedHead: string | undefined;
  let readChecks: () => unknown = () => [];
  /** The workflow runs GitHub created for each head, as `actions/runs?head_sha=` lists them. */
  const runs = new Map<string, Array<{ id: number; head_sha: string; event: string; created_at: string }>>();
  const listRuns = (sha: string): unknown => ({ total_count: runs.get(sha)?.length ?? 0, workflow_runs: runs.get(sha) ?? [] });
  let readRuns = listRuns;
  const runReads: string[] = [];
  /** The Mac read broker's opaque cache: an unfresh listing returns the last one it stored. */
  let brokerCache: Map<string, string> | undefined;
  const listingReads: Array<"fresh" | "cached" | "live"> = [];
  const head = () => origin.git("rev-parse", `refs/heads/${branch}`);
  const gh = (args: string[]): string => {
    if (args[0] === "pr" && args[1] === "list") {
      if (!branch || closed) return "[]";
      const fields = args[args.indexOf("--json") + 1]!.split(",");
      const pr = { url, headRefOid: listedHead ?? head(), createdAt: openedAt, mergeable,
        statusCheckRollup: fields.includes("statusCheckRollup") ? readChecks() : undefined };
      return JSON.stringify([Object.fromEntries(Object.entries(pr).filter(([key]) => fields.includes(key)))]);
    }
    if (args[0] === "pr" && args[1] === "create") {
      branch = args[args.indexOf("--head") + 1]!;
      openedAt = iso(now);
      return url;
    }
    if (args[0] === "pr" && args[1] === "close") {
      assert.equal(args[2], url);
      closed = true;
      return "";
    }
    const runsOf = /^repos\/example\/landing\/actions\/runs\?head_sha=([0-9a-f]{40})&per_page=100$/.exec(args[1] ?? "");
    if (args[0] === "api" && args.length === 2 && runsOf !== null) {
      runReads.push(runsOf[1]!);
      return JSON.stringify(readRuns(runsOf[1]!));
    }
    assert.deepEqual(args.slice(0, 3), ["api", "-X", "PATCH"]);
    return "{}";
  };
  const ghAsync = async (args: string[], read: { fresh?: true } = {}): Promise<string> => {
    if (brokerCache === undefined || args[0] !== "pr" || args[1] !== "list") return gh(args);
    const key = JSON.stringify(args);
    const cached = brokerCache.get(key);
    if (read.fresh !== true && cached !== undefined) {
      listingReads.push("cached");
      return cached;
    }
    listingReads.push(read.fresh === true ? "fresh" : "live");
    const listed = gh(args);
    brokerCache.set(key, listed);
    return listed;
  };
  return {
    dir, origin, clone, head, rows, listingReads, runReads,
    /** GitHub created a workflow run for `sha` at `at`. */
    registered: (sha: string, at: number) => {
      runs.set(sha, [...runs.get(sha) ?? [], { id: runs.size + 1, head_sha: sha, event: "pull_request", created_at: iso(at) }]);
    },
    runsListing: (reader?: (sha: string) => unknown) => { readRuns = reader ?? listRuns; },
    broker: () => { brokerCache = new Map(); },
    checks: (reader: () => unknown) => { readChecks = reader; },
    conflict: () => { mergeable = "CONFLICTING"; },
    reportHead: (sha: string | undefined) => { listedHead = sha; },
    moveMain: () => {
      writeFileSync(join(clone.dir, "README.md"), `main edit ${++mainEdits}\n`);
      clone.git("add", "README.md");
      clone.git("commit", "-m", "main advances");
      clone.git("push", "origin", "HEAD:main");
      return origin.git("rev-parse", "main");
    },
    land: async (at: number, edits: string[] = []) => {
      now = at;
      const date = process.env.GIT_COMMITTER_DATE;
      process.env.GIT_COMMITTER_DATE = iso(at);
      try {
        return await withLiveWritesAllowed(() => landTaskFilesAsync(clone.dir, edits.map(input), {
          stateRoot: dir, gh, ghAsync, clock: fixedClock(at), targetRepository: repo, sourceRepository: repo,
          planPrPreflight: () => ({ ok: true, failures: [], unreadable: [] }),
          log: (step, fields) => rows.push({ step, ...fields }),
        }));
      } finally {
        if (date === undefined) delete process.env.GIT_COMMITTER_DATE;
        else process.env.GIT_COMMITTER_DATE = date;
      }
    },
  };
}

test("W1-T16049 criterion 1: a missing check trigger rebuilds the waiting edits on current main and records why", async (t) => {
  const f = landing(t);
  const [first, second, third] = paths;
  const opened = await f.land(epoch, [first]);
  assert.equal(opened.pushed, true);
  f.registered(f.head(), epoch + 8 * minute);

  const secondPush = epoch + 10 * minute;
  f.checks(() => [
    check("", iso(epoch + 9 * minute)),
    { ...check("", iso(epoch + 9 * minute + 30_000)), name: "lint" },
  ]);
  assert.equal((await f.land(epoch + 9 * minute)).pushed, false, "the checks are observed while CI is pending; their run registered them at eight minutes");
  f.checks(() => [check("FAILURE", iso(epoch + 9 * minute))]);
  assert.equal((await f.land(secondPush, [second])).pushed, true, "the slow landing was observed before its red head was replaced");

  const thirdPush = secondPush + 3 * minute;
  f.checks(() => [status("FAILURE", iso(secondPush + minute))]);
  assert.equal((await f.land(thirdPush, [third])).pushed, true, "a faster landing contributes another sample");
  const stuck = f.head();

  f.checks(() => []);
  const main = f.moveMain();
  assert.equal((await f.land(thirdPush + 16 * minute)).pushed, false, "the slowest first check plus margin still allows waiting at the bound");
  const timingPath = join(f.dir, "state", "task-files-landing-check-timing", "task-files-landing.json");
  const saved = readFileSync(timingPath, "utf8");
  writeFileSync(timingPath, JSON.stringify({ slowestMs: -1 }));
  const expired = thirdPush + 16 * minute + 1;
  assert.equal((await f.land(expired)).pushed, false, "invalid timing history cannot authorize replacing a head");
  const unread = f.rows.findLast(({ step }) => step === "task_files_landing.waiting_on_pr");
  assert.match(String(unread?.reason), /latency stored on disk is invalid/);
  writeFileSync(timingPath, saved);
  const rebuilt = await f.land(expired);
  assert.equal(rebuilt.pushed, true);
  assert.equal(rebuilt.prUrl, opened.prUrl);
  assert.deepEqual(rebuilt.landed, paths);
  assert.deepEqual(rebuilt.waiting, []);
  assert.equal(f.origin.git("rev-parse", `${f.head()}^`), main);
  assert.deepEqual(f.origin.git("diff", "--name-only", main, f.head()).split("\n"), paths);
  const row = f.rows.findLast(({ step }) => step === "task_files_landing.opened");
  assert.deepEqual(row?.rebuilt, {
    head_sha: stuck, checks: "none", failing_checks: [],
    reason: "the head registered no checks after 960001 ms (bound 960000 ms from landing history)",
  });
  assert.equal((await f.land(thirdPush + 17 * minute)).pushed, false, "the replacement head gets its own wait window");
});

test("W1-T16049 criterion 2: a fresh head waits, other check states keep their disposition, and a late check stops recovery", async (t) => {
  const f = landing(t);
  assert.equal((await f.land(epoch, [paths[0]])).pushed, true);
  const original = f.head();
  assert.equal((await f.land(epoch + 10 * minute, [paths[1]])).pushed, false, "no history uses the sweep's missing-check bound");
  f.checks(() => []);
  f.reportHead("a".repeat(40));
  assert.equal((await f.land(epoch + 11 * minute)).pushed, false, "an unread head age cannot establish a stall");
  const unread = f.rows.findLast(({ step }) => step === "task_files_landing.waiting_on_pr");
  assert.match(String(unread?.reason), /cannot time the landing head/);
  assert.equal(f.head(), original);
  f.reportHead(undefined);

  let listings = 0;
  f.checks(() => ++listings === 1 ? [] : [check("", iso(epoch + 11 * minute))]);
  assert.equal((await f.land(epoch + 11 * minute)).pushed, false);
  assert.equal(listings, 2, "the recovery rechecks the original head before pushing");
  assert.equal(f.head(), original);

  f.checks(() => []);
  assert.equal((await f.land(epoch + 12 * minute)).pushed, false, "the late check extends the learned bound");
  // Past that bound, because the first read that sees a registered check times this head.
  const pastBound = epoch + 22 * minute + 1;
  for (const state of [[check("")], [check("SUCCESS")], undefined]) {
    f.checks(() => state);
    assert.equal((await f.land(pastBound)).pushed, false);
    assert.equal(f.head(), original);
  }
  f.checks(() => { throw new Error("GitHub listing unavailable"); });
  assert.match((await f.land(pastBound)).error ?? "", /landing waits/);
  assert.equal(f.head(), original);

  f.checks(() => []);
  assert.equal((await f.land(epoch + 23 * minute)).pushed, true);
  const rebuilt = f.head();
  const tree = f.origin.git("rev-parse", `${rebuilt}^{tree}`);
  assert.equal((await f.land(epoch + 46 * minute)).pushed, true, "a dropped trigger needs a new sha even when the batch tree is unchanged");
  assert.notEqual(f.head(), rebuilt);
  assert.equal(f.origin.git("rev-parse", `${f.head()}^{tree}`), tree);

  f.checks(() => [check("FAILURE")]);
  assert.equal((await f.land(epoch + 47 * minute)).pushed, false, "a red head still waits on an unchanged tree");
  const redBase = f.moveMain();
  assert.equal((await f.land(epoch + 48 * minute)).pushed, true);
  assert.equal(f.origin.git("rev-parse", `${f.head()}^`), redBase);
  f.checks(() => []);
  f.conflict();
  const conflictBase = f.moveMain();
  assert.equal((await f.land(epoch + 48 * minute + 2000)).pushed, true, "a fresh conflicting head still rebuilds");
  assert.equal(f.origin.git("rev-parse", `${f.head()}^`), conflictBase);
});

test("a stale landing closes with its reason once main already carries every queued edit", async (t) => {
  const f = landing(t);
  assert.equal((await f.land(epoch, [paths[0]])).pushed, true);
  const oldHead = f.head();
  f.clone.git("cherry-pick", oldHead);
  f.clone.git("push", "origin", "HEAD:main");

  const result = await f.land(epoch + 11 * minute);
  assert.equal(result.pushed, false);
  assert.equal(result.prUrl, undefined);
  assert.deepEqual(result.waiting, []);
  assert.equal(f.head(), oldHead);
  const closed = f.rows.findLast(({ step }) => step === "task_files_landing.closed");
  assert.match(String(closed?.rebuild_reason), /registered no checks.*sweep fallback/);
});

test("W1-T16049 criterion 1: a check first seen long after it registered is timed by its workflow run, not by the poll", async (t) => {
  const f = landing(t);
  assert.equal((await f.land(epoch, [paths[0]])).pushed, true);
  const first = f.head();
  f.registered(first, epoch + 2 * minute);
  f.checks(() => [check("")]);
  assert.equal((await f.land(epoch + 12 * minute)).pushed, false, "a delayed poll first sees the queued check, which reports no start");
  assert.deepEqual(f.runReads, [first]);
  f.checks(() => [check("", iso(epoch + 13 * minute))]);
  assert.equal((await f.land(epoch + 13 * minute)).pushed, false, "its later start does not re-time the head");
  assert.deepEqual(f.runReads, [first], "a timed head is not read again");
  f.checks(() => [check("FAILURE", iso(epoch + 13 * minute))]);
  const secondPush = epoch + 14 * minute;
  assert.equal((await f.land(secondPush, [paths[1]])).pushed, true);
  const stuck = f.head();

  f.checks(() => []);
  assert.equal((await f.land(secondPush + 4 * minute)).pushed, false, "two registered minutes plus margin, not the twelve-minute poll");
  assert.equal((await f.land(secondPush + 4 * minute + 1)).pushed, true);
  const row = f.rows.findLast(({ step }) => step === "task_files_landing.opened");
  assert.deepEqual(row?.rebuilt, {
    head_sha: stuck, checks: "none", failing_checks: [],
    reason: "the head registered no checks after 240001 ms (bound 240000 ms from landing history)",
  });
});

test("W1-T16049 criterion 1: a check created and started between polls uses its run's registration time, not runner start", async (t) => {
  const f = landing(t);
  assert.equal((await f.land(epoch, [paths[0]])).pushed, true);
  f.registered(f.head(), epoch + 20_000);
  const startedAt = epoch + 50_000;
  f.checks(() => [check("", iso(startedAt))]);
  assert.equal((await f.land(epoch + minute)).pushed, false, "the check was created and started between polls");

  f.checks(() => [check("FAILURE", iso(startedAt))]);
  assert.equal((await f.land(epoch + 70_000, [paths[1]])).pushed, true, "the red landing is rebuilt as usual");
  const stuck = f.head();

  f.checks(() => []);
  const expired = epoch + 70_000 + 90_000;
  assert.equal((await f.land(expired)).pushed, true, "a 90-second-old head exceeds the 80-second registration bound");
  const row = f.rows.findLast(({ step }) => step === "task_files_landing.opened");
  assert.deepEqual(row?.rebuilt, {
    head_sha: stuck, checks: "none", failing_checks: [],
    reason: "the head registered no checks after 90000 ms (bound 80000 ms from landing history)",
  });
});

test("W1-T16049 criterion 1: an unlisted run read is named and retried, and a status created before every run caps the sample", async (t) => {
  const f = landing(t);
  assert.equal((await f.land(epoch, [paths[0]])).pushed, true);
  const first = f.head();
  f.runsListing(() => ({ message: "Server Error" }));
  f.checks(() => [status("PENDING", iso(epoch + 3 * minute))]);
  assert.equal((await f.land(epoch + 5 * minute)).pushed, false);
  const unread = f.rows.findLast(({ step }) => step === "task_files_landing.waiting_on_pr");
  assert.match(String(unread?.reason), /cannot time the landing head: the head's workflow runs were not listed/);

  f.runsListing();
  f.registered(first, epoch + 4 * minute);
  assert.equal((await f.land(epoch + 6 * minute)).pushed, false, "the head is timed by the next read");
  assert.deepEqual(f.runReads, [first, first]);
  f.checks(() => [status("FAILURE", iso(epoch + 3 * minute))]);
  const secondPush = epoch + 7 * minute;
  assert.equal((await f.land(secondPush, [paths[1]])).pushed, true);

  f.checks(() => []);
  assert.equal((await f.land(secondPush + 6 * minute)).pushed, false, "three minutes from the status's creation plus margin");
  assert.equal((await f.land(secondPush + 6 * minute + 1)).pushed, true);
});

test("W1-T16049 criterion 2: the final seal reads past the broker cache before it replaces or closes a head with no checks", async (t) => {
  const f = landing(t);
  assert.equal((await f.land(epoch, [paths[0]])).pushed, true);
  const original = f.head();
  f.broker();
  let listings = 0;
  f.checks(() => ++listings === 1 ? [] : [check("", iso(epoch + 11 * minute))]);
  assert.equal((await f.land(epoch + 11 * minute)).pushed, false, "a check that registered after the first read stops the replacement");
  assert.deepEqual(f.listingReads, ["live", "fresh"]);
  assert.equal(f.head(), original);

  const g = landing(t);
  assert.equal((await g.land(epoch, [paths[0]])).pushed, true);
  const held = g.head();
  g.clone.git("cherry-pick", held);
  g.clone.git("push", "origin", "HEAD:main");
  g.broker();
  let reads = 0;
  g.checks(() => ++reads === 1 ? [] : [check("", iso(epoch + 11 * minute))]);
  const kept = await g.land(epoch + 11 * minute);
  assert.equal(g.rows.some(({ step }) => step === "task_files_landing.closed"), false, "a check that registered after the first read keeps it open");
  assert.equal(kept.prUrl, "https://github.com/example/landing/pull/1");
  assert.equal(g.head(), held);
  assert.deepEqual(g.listingReads, ["live", "fresh"]);
});
