import assert from "node:assert/strict";
import { test } from "node:test";
import { armAutoMergeDetailed, armAutoMergeDetailedAsync, isClosedSteps, realArmDepsAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { OWN_FILES_HOLD_MIN_LAPS, ownFilesHoldFor } from "#src/lib/own-files-hold.js";
import { runStepsSync } from "#src/lib/git-push.js";

type Row = Record<string, unknown>;
const url = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
// The live case: #23254 waited for #23241, which had merged by hand.
const HOLDER = url(23241);
const SECOND = url(23243);
const WAITING = url(23254);
const OLD = "a1".repeat(20);
const HEAD = "b2".repeat(20);
const OWN = "src/lib/worker.ts";
const NOW = Date.parse("2026-12-23T00:42:00Z");
const MIN = 60_000;
const iso = (at: number): string => new Date(at).toISOString();

const refresh = (prUrl: string, at: number): Row => ({ ts: iso(at), step: "automerge.direct_merge_updated", pr_url: prUrl, prior_head_sha: OLD,
  reason: "main_changed_own_files", own_files_cause: "overlap", own_files: [OWN] });

const passed = (prUrl: string): Row =>
  ({ ts: iso(NOW - MIN), step: "review.posted", pr_url: prUrl, head_sha: HEAD, state: "success", capped: false, plan_only: false });

/** Enough settled laps for a hold to apply, the holders' refreshes and passes, and the waiting pull request's own pass. */
function ledger(holders: string[] = [HOLDER]): Row[] {
  const laps = Array.from({ length: OWN_FILES_HOLD_MIN_LAPS }, (_, i) => {
    const at = NOW - (i + 2) * 120 * MIN;
    return [{ ts: iso(at), step: "automerge.direct_merge_updated", pr_url: url(21000 + i), prior_head_sha: OLD },
      { ts: iso(at + 60 * MIN), step: "pr.terminal", state: "merged", pr_url: url(21000 + i) }];
  }).flat();
  return [...laps, ...holders.map((holder, i) => refresh(holder, NOW - (30 - i) * MIN)),
    ...holders.map(passed), passed(WAITING)];
}

function arm(rows: Row[], isClosed: ArmDeps["isClosed"], options: { filesUnread?: boolean; dirty?: boolean } = {}) {
  const calls: string[] = [];
  const asked: string[] = [];
  const said: string[] = [];
  const deps: ArmDeps = {
    headSha: () => HEAD, ledgerLines: () => rows,
    armAuto: () => { calls.push("arm"); throw new Error("Pull request is in clean status"); },
    mergeDirect: () => { calls.push("merge"); },
    disableAuto: () => {}, isMerged: () => false,
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 0, mergeableState: options.dirty ? "blocked" : "clean" }),
    updateBranch: () => { calls.push("refresh"); return { ok: true }; },
    readPlanTouch: () => "untouched",
    readOwnFiles: () => {
      if (options.filesUnread) throw new Error("file list unavailable");
      return { prFiles: [OWN], mainFiles: { files: [], truncated: false } };
    },
    say: (line) => { said.push(line); },
    ...(isClosed ? { isClosed: (prUrl: string) => { asked.push(prUrl); return isClosed(prUrl); } } : {}),
  };
  return { deps, calls, asked, said };
}

test("W1-T18046 criterion 1: a passed pull request merges when the holder of a shared file is already closed on GitHub", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = ledger();
  assert.equal(ownFilesHoldFor(rows, WAITING, [OWN], NOW).heldBy?.prUrl, HOLDER, "the ledger alone still reads a hold");
  const run = arm(rows, (prUrl) => prUrl === HOLDER);
  assert.equal(armAutoMergeDetailed(WAITING, "W1-T18046", run.deps).outcome, "direct-merged");
  assert.deepEqual(run.calls, ["arm", "merge"]);
  assert.deepEqual(run.asked, [HOLDER], "one read answers it");
  assert.ok(run.said.some((line) => line.includes(`${HOLDER} is closed, so it holds nothing`)));
});

test("W1-T18046 criterion 2: a closed holder is left out while the next open holder still makes the pull request wait", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const run = arm(ledger([HOLDER, SECOND]), (prUrl) => prUrl === HOLDER);
  const result = armAutoMergeDetailed(WAITING, "W1-T18046", run.deps);
  assert.equal(result.outcome, "direct-merge-preflight-refused");
  assert.equal(result.directMergePreflight?.ownFilesHeldBy, SECOND);
  assert.deepEqual(run.calls, []);
});

test("W1-T18046 criterion 3: invariant:open-holder-still-holds — an open holder, or one whose state is unread, keeps the pull request waiting", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const unread = (): boolean => { throw new Error("HTTP 502"); };
  for (const isClosed of [() => false, unread, undefined]) {
    const run = arm(ledger(), isClosed);
    const result = armAutoMergeDetailed(WAITING, "W1-T18046", run.deps);
    assert.equal(result.directMergePreflight?.reason, "own_files_held");
    assert.equal(result.directMergePreflight?.ownFilesHeldBy, HOLDER);
    assert.deepEqual(run.calls, []);
    if (isClosed === unread) assert.ok(run.said.some((line) => line.includes("HTTP 502") && line.includes("keeping the hold")));
  }
});

test("W1-T18046 criterion 4: the daemon's awaited arm asks too, and nobody is asked when nothing is held", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const held = arm(ledger(), () => true);
  const { sleepSync: _sleep, ...shared } = held.deps;
  const result = await armAutoMergeDetailedAsync(WAITING, "W1-T18046", { ...shared, isClosed: async (prUrl) => held.deps.isClosed!(prUrl) } as ArmDeps<true>);
  assert.equal(result.outcome, "direct-merged");
  assert.deepEqual(held.asked, [HOLDER]);
  assert.equal(typeof realArmDepsAsync().isClosed, "function", "production's awaited arm carries the read");
  const free = arm(ledger([]), () => true);
  assert.equal(armAutoMergeDetailed(WAITING, "W1-T18046", free.deps).outcome, "direct-merged");
  assert.deepEqual(free.asked, []);
});

test("W1-T18046 criterion 5: GitHub's own state decides: closed covers merged and unmerged, and a failed read is an error, not an answer", () => {
  const read = (answer: () => unknown, prUrl = HOLDER) => runStepsSync(isClosedSteps(prUrl, (args) => {
    assert.deepEqual(args, ["api", "repos/craigoley/remudero/pulls/23241"]);
    return answer();
  }));
  assert.equal(read(() => ({ state: "closed", merged: true })), true);
  assert.equal(read(() => ({ state: "closed", merged: false })), true);
  assert.equal(read(() => ({ state: "open" })), false);
  assert.equal(read(() => null), false);
  assert.equal(read(() => ({ state: "closed" }), "not a pull request"), false);
  assert.throws(() => read(() => { throw new Error("HTTP 502"); }), /HTTP 502/);
});
