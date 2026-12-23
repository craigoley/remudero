/**
 * W1-T18057 — a holder merged by a person kept its hold until a later full pass recorded the merge, so green, passed
 * pull requests waited behind one that no longer existed. The arm asks GitHub about a holder before it refuses.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { armAutoMergeDetailed, fixRebaseMergeFactsFromRest, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { OWN_FILES_HOLD_MIN_LAPS } from "#src/lib/own-files-hold.js";

type Row = Record<string, unknown>;
const pr = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
const HOLDER = pr(23241);
const SECOND = pr(23243);
const READY = pr(23254);
const OLD = "a1".repeat(20);
const HEAD = "b2".repeat(20);
const SHARED = "src/lib/worker.ts";
const NOW = Date.parse("2026-12-23T00:42:00Z");
const MIN = 60_000;
const iso = (at: number): string => new Date(at).toISOString();
const posted = (prUrl: string, head: string, at: number, state = "success"): Row =>
  ({ step: "review.posted", ts: iso(at), pr_url: prUrl, head_sha: head, state, capped: false, plan_only: false });
const hold = (prUrl: string, at: number): Row => ({ ts: iso(at), step: "automerge.direct_merge_updated", pr_url: prUrl,
  prior_head_sha: OLD, reason: "main_changed_own_files", own_files_cause: "overlap", own_files: [SHARED] });

/** Holders whose earlier head failed its review, so none of them can be gone ahead of (W1-T17881). */
function ledger(...holders: string[]): Row[] {
  const laps = Array.from({ length: OWN_FILES_HOLD_MIN_LAPS }, (_, i) => {
    const at = NOW - (i + 2) * 120 * MIN;
    return [{ ts: iso(at), step: "automerge.direct_merge_updated", pr_url: pr(21000 + i), prior_head_sha: OLD },
      { ts: iso(at + 60 * MIN), step: "automerge.armed", pr_url: pr(21000 + i) }];
  }).flat().sort((a, b) => a.ts.localeCompare(b.ts));
  return [...laps, ...holders.map((url) => posted(url, OLD, NOW - 45 * MIN, "failure")),
    ...holders.map((url, i) => hold(url, NOW - (40 - i) * MIN)), posted(READY, HEAD, NOW - 10 * MIN)];
}

function arm(rows: Row[], state: (prUrl: string) => { state?: string }) {
  const merged: string[] = [];
  const said: string[] = [];
  const deps: ArmDeps = {
    ledgerLines: () => rows,
    headSha: () => HEAD, isMerged: () => false, disableAuto: () => {}, say: (line) => { said.push(line); },
    armAuto: () => { throw new Error("Pull request is in clean status"); },
    mergeDirect: (url) => { merged.push(url); },
    updateBranch: () => ({ ok: true }),
    readMergeFacts: (url) => {
      const number = Number(url.split("/").pop());
      const answer = state(url);
      return fixRebaseMergeFactsFromRest("craigoley", "remudero", number, (args) => String(args[1]).includes("/compare/")
        ? { behind_by: 2 }
        : { mergeable: true, mergeable_state: "clean", base: { ref: "main" }, head: { sha: HEAD }, ...answer });
    },
    readPlanTouch: () => "untouched",
    readOwnFiles: () => ({ prFiles: [SHARED], mainFiles: { files: [], truncated: false } }),
  };
  return { result: armAutoMergeDetailed(READY, "W1-T18057", deps), merged, said };
}

test("W1-T18057 criterion 1: a holder GitHub reports closed no longer holds its files", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { result, merged } = arm(ledger(HOLDER, SECOND), (url) => ({ state: url === READY ? "open" : "closed" }));
  assert.equal(result.outcome, "direct-merged");
  assert.equal(merged.length, 1);
});

test("W1-T18057 criterion 2: invariant:open-holder-keeps-its-files — a holder GitHub reports open keeps its hold", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { result, merged } = arm(ledger(HOLDER, SECOND), (url) => ({ state: url === HOLDER ? "closed" : "open" }));
  assert.equal(result.directMergePreflight?.ownFilesHeldBy, SECOND);
  assert.deepEqual(merged, []);
});

test("W1-T18057 criterion 3: invariant:unread-holder-keeps-its-files — a holder whose state cannot be read keeps its hold", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const unread = arm(ledger(HOLDER), () => ({}));
  assert.equal(unread.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
  const rows = ledger(HOLDER);
  const said: string[] = [];
  const failed = armAutoMergeDetailed(READY, "W1-T18057", {
    ledgerLines: () => rows, headSha: () => HEAD, isMerged: () => false, disableAuto: () => {}, say: (line) => { said.push(line); },
    armAuto: () => { throw new Error("Pull request is in clean status"); }, mergeDirect: () => { assert.fail("merged"); },
    readMergeFacts: () => { throw new Error("rate limited"); },
    readOwnFiles: () => ({ prFiles: [SHARED], mainFiles: { files: [], truncated: false } }),
  } as ArmDeps);
  assert.equal(failed.directMergePreflight?.ownFilesHeldBy, HOLDER);
  assert.ok(said.some((line) => line.includes("holder state unread: rate limited")));
});
