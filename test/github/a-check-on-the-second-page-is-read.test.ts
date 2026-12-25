import assert from "node:assert/strict";
import test from "node:test";

import { checkRunsRestArgs, createHeadReadGate, rememberCheckRunPages, rollupFor, rollupForAsync } from "#src/lib/open-prs-rest.js";
import { fetchPrChecks } from "#src/lib/pr-checks.js";
import { checksStateFromRollup, pendingQualityGateNames } from "#src/lib/sweep.js";
import { attachPostedGateIds, openPrsWithPostedIdsSteps } from "#src/lib/tick-read-worker.js";
import { runStepsAsync } from "#src/lib/git-push.js";

// #24088, head e52c710, 2026-12-25: GitHub counted 104 check runs. `commitlint` and `unwired-gate`, both required by
// ci-gate, were on page 2, so the sweep read them as never started and held the repair as "waiting for CI".
const HEAD = "e52c710a047b959d0c3833664a60ffa0ff021d45";
const REQUIRED = ["coverage-ratchet", "commitlint", "unwired-gate"];

interface Run { id: number; name: string; status: string; conclusion: string; external_id?: string; head_sha: string }
const run = (id: number, name: string, conclusion = "success"): Run =>
  ({ id, name, status: "completed", conclusion, external_id: `gate-${id}`, head_sha: HEAD });

function measured(last: Run[] = [run(101, "commitlint"), run(102, "Analyze (python)"), run(103, "unwired-gate"), run(104, "gate-monotonic")]): Run[] {
  const first = Array.from({ length: 100 }, (_, index) => run(index + 1, index === 0 ? "coverage-ratchet" : `check-${index + 1}`,
    index === 0 ? "failure" : "success"));
  return [...first, ...last];
}

/** GitHub's answers for one head, a hundred check runs a page. */
function github(runs: Run[], pageOf = (page: number) => runs.slice((page - 1) * 100, page * 100)) {
  const paths: string[] = [];
  const read = (args: string[]): unknown => {
    const path = args[1]!;
    paths.push(path);
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/check-runs?")) {
      return { total_count: runs.length, check_runs: pageOf(Number(/&page=(\d+)/.exec(path)?.[1] ?? 1)) };
    }
    if (path.includes("/pulls?")) {
      return [{ number: 24088, html_url: "https://github.com/o/r/pull/24088", updated_at: "2026-12-25T20:30:59Z", state: "open",
        head: { ref: "run-W1-T1-1", sha: HEAD, repo: { full_name: "o/r" } }, base: { repo: { full_name: "o/r" } } }];
    }
    if (path.includes("/pulls/")) return { number: 24088, head: { ref: "run-W1-T1-1", sha: HEAD } };
    return { workflow_runs: [] };
  };
  return { read, paths, checkReads: () => paths.filter((path) => path.includes("/check-runs?")).length };
}

test("W1-T19024 criterion 1: a required check on the second page counts as finished, so a settled head is not still waiting for CI", async () => {
  const rollup = await rollupForAsync("o", "r", HEAD, github(measured()).read);
  assert.equal(rollup.length, 104);
  assert.deepEqual(pendingQualityGateNames(rollup, REQUIRED), []);
  assert.deepEqual(rollupFor("o", "r", HEAD, github(measured()).read), rollup);
});

test("W1-T19024 criterion 2: a failed check on the second page is read as failed", async () => {
  const runs = measured([run(101, "commitlint", "failure")]);
  const rollup = await rollupForAsync("o", "r", HEAD, github(runs).read);
  assert.equal(checksStateFromRollup(rollup, ["commitlint"]), "red");
  assert.ok(fetchPrChecks("o", "r", 24088, github(runs).read).red.includes("commitlint"));
});

test("W1-T19024 criterion 3: each check on the second page keeps its own identity in the open pull request list", async () => {
  const io = github(measured());
  const [pr] = await runStepsAsync(openPrsWithPostedIdsSteps("o", "r", io.read));
  const rows = pr!.statusCheckRollup as Array<{ name?: string; externalId?: string; headSha?: string }>;
  assert.equal(rows.length, 104);
  assert.equal(rows.find((row) => row.name === "unwired-gate")?.externalId, "gate-103");
  assert.ok(rows.every((row) => row.headSha === HEAD));
});

test("W1-T19024: a run that moves to the next page between two reads is counted once", async () => {
  const runs = measured();
  // A check registered after page 1 was read pushes page 1's last run onto page 2.
  const io = github(runs, (page) => (page === 1 ? runs.slice(0, 100) : runs.slice(99)));
  const kept = new Map<string, unknown>();
  const rollup = await rollupForAsync("o", "r", HEAD, async (args) => {
    const response = io.read(args);
    rememberCheckRunPages(kept, args, response);
    return response;
  });
  assert.equal(rollup.length, 104);
  attachPostedGateIds(rollup, kept.get(checkRunsRestArgs("o", "r", HEAD)[1]!));
  assert.equal((rollup.at(-1) as { externalId?: string }).externalId, "gate-104");
});

test("W1-T19024 criterion 4: a listing that ends short of GitHub's count is unreadable, never a rollup", async () => {
  const short = () => github(measured(), (page) => (page === 1 ? measured().slice(0, 100) : [])).read;
  await assert.rejects(rollupForAsync("o", "r", HEAD, short()), /read 100, fewer than GitHub's total_count/);
  assert.throws(() => rollupFor("o", "r", HEAD, short()), /read 100, fewer than GitHub's total_count/);
});

test("W1-T19024 criterion 5: checks that fit in one page cost one read", async () => {
  const io = github(measured([]));
  assert.equal((await rollupForAsync("o", "r", HEAD, io.read)).length, 100);
  assert.equal(io.checkReads(), 1);
});

test("W1-T19024 criterion 6: an unchanged head's second page is not read again", async () => {
  const gate = createHeadReadGate();
  const io = github(measured());
  const sweep = async (nowMs: number) => {
    gate.beginSweep({ heads: new Set([HEAD]), changed: [], nowMs, recheckMs: 60_000 });
    return rollupForAsync("o", "r", HEAD, async (args) => gate.wrap(io.read)(args));
  };
  const first = await sweep(1_000);
  const reads = io.paths.length;
  assert.deepEqual(await sweep(2_000), first);
  assert.equal(io.paths.length, reads);
});
