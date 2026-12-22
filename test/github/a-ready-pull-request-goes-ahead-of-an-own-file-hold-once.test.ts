import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { armAutoMergeDetailed, armAutoMergeDetailedAsync, logArmAttribution, type ArmAttemptResult, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { OWN_FILES_HOLD_MIN_LAPS, ownFilesHoldFor } from "#src/lib/own-files-hold.js";
import { readLedgerLines } from "#src/lib/status.js";

type Row = Record<string, unknown>;
const HOLDER = "https://github.com/craigoley/remudero/pull/22352";
const OTHER = "https://github.com/craigoley/remudero/pull/22361";
const NEXT = "https://github.com/craigoley/remudero/pull/22400";
const OLD = "a1".repeat(20);
const HEAD = "b2".repeat(20);
const OWN = "src/lib/own-files-hold.ts";
const NOW = Date.parse("2026-12-22T12:00:00Z");
const MIN = 60_000;
const iso = (at: number): string => new Date(at).toISOString();

function latch(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function pass(prUrl: string, head = HEAD, at = NOW - MIN): Row {
  return { step: "review.posted", ts: iso(at), pr_url: prUrl, head_sha: head, state: "success", capped: false, plan_only: false };
}

type Options = {
  head?: string; at?: number; files?: string[]; mainFiles?: string[]; arm?: boolean; mergeFails?: boolean;
  filesUnread?: boolean; facts?: ReturnType<NonNullable<ArmDeps["readMergeFacts"]>>; factsUnread?: boolean; green?: boolean;
};

function prepared(rows: Row[], options: Options = {}) {
  const calls: string[] = [];
  const head = options.head ?? HEAD;
  const deps: ArmDeps = {
    headSha: () => head, ledgerLines: () => rows,
    armAuto: () => {
      calls.push("arm");
      if (!options.arm) throw new Error("Pull request is in clean status");
    },
    mergeDirect: () => { calls.push("merge"); if (options.mergeFails) throw new Error("merge refused"); },
    disableAuto: () => {}, isMerged: () => false,
    readMergeFacts: () => {
      if (options.factsUnread) throw new Error("merge facts unavailable");
      return options.facts ?? { mergeable: "MERGEABLE", behindBy: 2, mergeableState: "clean" };
    },
    updateBranch: () => { calls.push("refresh"); return { ok: true }; },
    readPlanTouch: () => "untouched",
    readChecksGreenReviewed: () => options.green === true,
    readOwnFiles: () => {
      if (options.filesUnread) throw new Error("file list unavailable");
      return { prFiles: options.files ?? [OWN], mainFiles: { files: options.mainFiles ?? [], truncated: false } };
    },
    say: () => {},
  };
  return { deps, calls };
}

function record(prUrl: string, result: ArmAttemptResult, at = NOW): Row[] {
  const written: Row[] = [];
  logArmAttribution((step, extra) => { written.push({ ts: iso(at), step, ...extra }); }, result.outcome,
    prUrl, "W1-T17881", "sweep", { outcome: result.outcome }, result.rateLimit, result.directMergePreflight, result.ratchetJudge);
  return written;
}

function run(prUrl: string, rows: Row[], options: Options = {}) {
  const { deps, calls } = prepared(rows, options);
  const result = armAutoMergeDetailed(prUrl, "W1-T17881", deps);
  return { result, written: record(prUrl, result, options.at), calls };
}

function held(): Row[] {
  const sample = Array.from({ length: OWN_FILES_HOLD_MIN_LAPS }, (_, i) => {
    const url = `https://github.com/craigoley/remudero/pull/${21000 + i}`;
    const at = NOW - (i + 2) * 120 * MIN;
    return [
      { ts: iso(at), step: "automerge.direct_merge_updated", pr_url: url, prior_head_sha: OLD },
      { ts: iso(at + 60 * MIN), step: "automerge.armed", pr_url: url },
    ];
  }).flat();
  const rows = [...sample, pass(HOLDER, OLD, NOW - 40 * MIN)];
  const refresh = run(HOLDER, rows, { head: OLD, at: NOW - 30 * MIN, mainFiles: [OWN] });
  assert.equal(refresh.result.outcome, "direct-merge-updated", "the production arm creates the hold");
  return [...rows, ...refresh.written,
    { step: "sweep.disposed", ts: iso(NOW - 20 * MIN), pr_url: HOLDER, head_sha: HEAD, blocker: "awaiting-review" }];
}

test("W1-T17881 criterion 1: a passed pull request that can merge now merges while the holder of a shared file is still being re-checked", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER)];
  assert.equal(ownFilesHoldFor(rows, OTHER, [OWN], NOW).heldBy?.prUrl, HOLDER, "the hold is live");
  const ready = run(OTHER, rows);
  assert.equal(ready.result.outcome, "direct-merged");
  assert.deepEqual(ready.calls, ["arm", "merge"]);
  const receipts = ready.written.filter(row => Array.isArray(row.own_files_passed_holders) && row.own_files_passed_holders.includes(HOLDER));
  assert.equal(receipts.length, 1, "one successful arm/merge row records the holder");
  assert.equal(receipts[0]?.step, "automerge.armed");
  assert.equal(receipts[0]?.pr_url, OTHER);
  assert.equal(ownFilesHoldFor([...rows, ...ready.written], NEXT, [OWN], NOW).heldBy?.prUrl, HOLDER,
    "going ahead does not end the holder's lap");
});

test("W1-T17881 criterion 2: invariant:holder-is-passed-once — after one pull request went ahead, every later one waits for the holder, also after the holder is refreshed again", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER)];
  // Keep this preservation proof executable on main too: there, the first request also waits.
  const first = run(OTHER, rows);
  rows.push(...first.written, pass(NEXT));
  const second = run(NEXT, rows);
  assert.equal(second.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
  assert.deepEqual(second.calls, []);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(MIN);
    const head = `${i + 3}`.repeat(40);
    rows.push(pass(HOLDER, head));
    const refresh = run(HOLDER, rows, { head, at: NOW + (i + 1) * MIN, mainFiles: [OWN] });
    assert.equal(refresh.result.outcome, "direct-merge-updated");
    rows.push(...refresh.written);
    const later = run(NEXT, rows);
    assert.equal(later.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
    assert.deepEqual(later.calls, []);
  }
});

test("W1-T17881 criterion 3: invariant:passed-holder-goes-first — a holder whose refreshed head already passed its review keeps its hold", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(HOLDER), pass(OTHER)];
  const waiting = run(OTHER, rows);
  assert.equal(waiting.result.directMergePreflight?.reason, "own_files_held");
  assert.equal(waiting.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
  assert.deepEqual(waiting.calls, []);
  const holder = run(HOLDER, rows);
  assert.equal(holder.result.outcome, "direct-merged");
  assert.deepEqual(holder.calls, ["arm", "merge"]);
});

test("a hold with no retained passing review of its prior head keeps its files", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER)];
  // Rotation can retain the refresh after dropping its prior head's review.
  const withoutReview = rows.filter(row => row.step !== "review.posted" || row.pr_url !== HOLDER);
  for (const arm of [true, false]) {
    const waiting = run(OTHER, withoutReview, { arm });
    assert.equal(waiting.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
    assert.deepEqual(waiting.calls, []);
    assert.equal(waiting.written.some(row => row.own_files_passed_holders !== undefined), false);
  }
  const ready = run(OTHER, rows);
  assert.equal(ready.result.outcome, "direct-merged");
  assert.deepEqual(ready.written.find(row => row.step === "automerge.armed")?.own_files_passed_holders, [HOLDER]);
});

test("an arm consumes the one pass, while failed merges and refreshes consume none", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER), pass(NEXT)];
  for (const options of [{ mergeFails: true }, { mainFiles: [OWN] }]) {
    const failed = run(OTHER, rows, options);
    assert.ok(["direct-merge-failed", "direct-merge-updated"].includes(failed.result.outcome));
    assert.equal(failed.written.some(row => row.own_files_passed_holders !== undefined), false);
    assert.equal(run(NEXT, [...rows, ...failed.written]).result.outcome, "direct-merged");
  }
  const armed = run(OTHER, rows, { arm: true });
  assert.equal(armed.result.outcome, "armed");
  assert.deepEqual(armed.written.find(row => row.step === "automerge.armed")?.own_files_passed_holders, [HOLDER]);
  assert.deepEqual(run(NEXT, [...rows, ...armed.written]).calls, []);
});

test("unread files and PRs that cannot merge yet keep waiting without spending the pass", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER)];
  for (const options of [
    { filesUnread: true }, { factsUnread: true },
    { facts: { mergeable: "MERGEABLE", behindBy: 2, mergeableState: "behind" } },
    { facts: { mergeable: "MERGEABLE", behindBy: 2, mergeableState: "blocked" } },
    { facts: { mergeable: "CONFLICTING", behindBy: 2, mergeableState: "dirty" } },
  ]) {
    const waiting = run(OTHER, rows, options);
    assert.equal(waiting.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
    if ("factsUnread" in options) assert.equal(waiting.result.directMergePreflight?.error, "merge facts unavailable");
    assert.deepEqual(waiting.calls, []);
    assert.equal(waiting.written.some(row => row.own_files_passed_holders !== undefined), false);
  }
});

test("a pass receipt aged out by rotation never grants a second pass", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER)];
  const first = run(OTHER, rows);
  assert.equal(first.result.outcome, "direct-merged");
  const dir = mkdtempSync(join(tmpdir(), "rmd-own-file-pass-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ledger.ndjson");
  const arms = Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 5 }, (_, i) => ({
    step: "automerge.armed", ts: iso(NOW + i), pr_url: `https://github.com/craigoley/remudero/pull/${30000 + i}`,
  }));
  const noise = Array.from({ length: 400 }, () => ({ step: "ci.polling", detail: "x".repeat(300) }));
  writeFileSync(path, [...rows, ...first.written, ...arms, ...noise].map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.equal(rotateLedger(path, { ceilingBytes: 80_000, now: () => new Date(NOW) }).rotated, true);
  const kept = readLedgerLines(path) as Row[];
  assert.equal(kept.some(row => row.own_files_passed_holders !== undefined), false, "rotation dropped the consumed pass");
  const next = run(NEXT, [...kept, pass(NEXT)]);
  assert.equal(next.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
  assert.deepEqual(next.calls, []);
});

test("overlapping review and sweep arms cannot both go ahead of the same holder", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER), pass(NEXT)];
  const { deps } = prepared(rows);
  const entered = latch();
  const release = latch();
  const pending = armAutoMergeDetailedAsync(OTHER, "W1-T17881", {
    ...deps, mergeDirect: async () => { entered.resolve(); await release.promise; },
  });
  await entered.promise;
  const duringWrite = run(NEXT, rows);
  release.resolve();
  const first = await pending;
  const beforeReceipt = run(NEXT, rows);
  rows.push(...record(OTHER, first));
  assert.equal(first.outcome, "direct-merged");
  for (const other of [duringWrite, beforeReceipt, run(NEXT, rows)]) {
    assert.equal(other.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
    assert.deepEqual(other.calls, []);
  }
});

test("an arm re-reads a pass recorded while its merge-readiness read was pending", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER), pass(NEXT)];
  const { deps } = prepared(rows);
  const entered = latch();
  const release = latch();
  const pending = armAutoMergeDetailedAsync(OTHER, "W1-T17881", {
    ...deps, readMergeFacts: async () => { entered.resolve(); await release.promise; return deps.readMergeFacts!(OTHER); },
  });
  await entered.promise;
  const winner = run(NEXT, rows);
  rows.push(...winner.written);
  release.resolve();
  const later = await pending;
  record(OTHER, later);
  assert.equal(winner.result.outcome, "direct-merged");
  assert.equal(later.directMergePreflight?.ownFilesHeldBy, HOLDER);
});

test("every overlapping holder must permit going ahead, and the receipt names each one", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(NEXT, OLD)];
  const refresh = run(NEXT, rows, { head: OLD, at: NOW - 10 * MIN, mainFiles: [OWN] });
  assert.equal(refresh.result.outcome, "direct-merge-updated");
  rows.push(...refresh.written, pass(OTHER));
  const waiting = run(OTHER, [...rows, pass(NEXT)]);
  assert.equal(waiting.result.directMergePreflight?.ownFilesHeldBy, NEXT, "the second holder has passed its refreshed review");
  assert.deepEqual(waiting.calls, []);
  const ready = run(OTHER, rows);
  assert.equal(ready.result.outcome, "direct-merged");
  assert.deepEqual(ready.written.find(row => row.step === "automerge.armed")?.own_files_passed_holders, [HOLDER, NEXT]);
});

test("GitHub states permitting a merge keep the arm's existing readiness policy", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (const mergeableState of ["unstable", "has_hooks", "blocked"]) {
    const ready = run(OTHER, [...held(), pass(OTHER)], { green: true, facts: { mergeable: "MERGEABLE", behindBy: 2, mergeableState } });
    assert.equal(ready.result.outcome, "direct-merged", mergeableState);
    assert.deepEqual(ready.written.find(row => row.step === "automerge.armed")?.own_files_passed_holders, [HOLDER]);
  }
});
