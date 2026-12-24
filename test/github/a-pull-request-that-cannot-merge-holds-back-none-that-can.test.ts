import assert from "node:assert/strict";
import { test } from "node:test";
import { armAutoMergeDetailed, armAutoMergeDetailedAsync, logArmAttribution, type ArmAttemptResult, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { OWN_FILES_HOLD_MIN_LAPS, ownFilesHoldFor } from "#src/lib/own-files-hold.js";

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

function pass(prUrl: string, head = HEAD, at = NOW - MIN): Row {
  return { step: "review.posted", ts: iso(at), pr_url: prUrl, head_sha: head, state: "success", capped: false, plan_only: false };
}

type Facts = ReturnType<NonNullable<ArmDeps["readMergeFacts"]>>;
type Options = {
  head?: string; at?: number; files?: string[]; mainFiles?: string[]; arm?: boolean; mergeFails?: boolean;
  filesUnread?: boolean; facts?: Facts; factsUnread?: boolean; holderFacts?: Facts | "unread"; green?: boolean | "unread";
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
    readMergeFacts: (prUrl) => {
      if (prUrl === HOLDER && options.holderFacts === "unread") throw new Error("holder facts unavailable");
      if (prUrl === HOLDER && options.holderFacts !== undefined) return options.holderFacts as Facts;
      if (options.factsUnread) throw new Error("merge facts unavailable");
      return options.facts ?? { mergeable: "MERGEABLE", behindBy: 2, mergeableState: "clean" };
    },
    updateBranch: () => { calls.push("refresh"); return { ok: true }; },
    readPlanTouch: () => "untouched",
    readChecksGreenReviewed: () => {
      if (options.green === "unread") throw new Error("checks unavailable");
      return options.green ?? true;
    },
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
    prUrl, "W1-T18576", "sweep", { outcome: result.outcome }, result.rateLimit, result.directMergePreflight, result.ratchetJudge);
  return written;
}

function run(prUrl: string, rows: Row[], options: Options = {}) {
  const { deps, calls } = prepared(rows, options);
  const result = armAutoMergeDetailed(prUrl, "W1-T18576", deps);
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

test("W1-T18576 criterion 1: a passed pull request whose own required checks are red or still running is not updated, and starts no hold", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [pass(OTHER)];
  const blocked: Facts = { mergeable: "MERGEABLE", behindBy: 2, mergeableState: "blocked" };
  for (const mainFiles of [[OWN], ["package.json"]]) {
    for (const green of [false, "unread"] as const) {
      const waiting = run(OTHER, rows, { green, mainFiles, facts: blocked });
      assert.equal(waiting.result.outcome, "direct-merge-preflight-refused");
      assert.equal(waiting.result.directMergePreflight?.reason, "own_checks_not_green");
      assert.equal(waiting.result.directMergePreflight?.remedy, "retry-later");
      assert.equal(waiting.result.directMergePreflight?.error, green === "unread" ? "checks unavailable" : undefined);
      assert.deepEqual(waiting.calls, []);
      assert.equal(ownFilesHoldFor([...held().filter((row) => row.pr_url !== HOLDER), ...waiting.written], NEXT, [OWN], NOW).heldBy, undefined);
    }
    const green = run(OTHER, rows, { green: true, mainFiles, facts: blocked });
    assert.equal(green.result.outcome, "direct-merge-updated", "once its checks are green it is judged as before");
    assert.deepEqual(green.calls, ["refresh"]);
  }
});

test("W1-T18576 criterion 2: every pull request that can merge now goes ahead of a holder whose refreshed head has not passed", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const failed: Row = { ...pass(HOLDER), state: "failure" };
  for (const review of [[], [failed]]) {
    const rows = [...held(), ...review, pass(OTHER), pass(NEXT)];
    assert.equal(ownFilesHoldFor(rows, OTHER, [OWN], NOW).heldBy?.prUrl, HOLDER, "the hold is live");
    for (const prUrl of [OTHER, NEXT]) {
      const ready = run(prUrl, rows);
      assert.equal(ready.result.outcome, "direct-merged");
      assert.deepEqual(ready.calls, ["arm", "merge"]);
      rows.push(...ready.written);
    }
  }
});

test("W1-T18576 criterion 3: a holder that passed but that GitHub would not merge now holds nothing back either", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(HOLDER), pass(OTHER)];
  const refused: Facts[] = [{ mergeable: "MERGEABLE", behindBy: 0, mergeableState: "blocked" },
    { mergeable: "CONFLICTING", behindBy: 3, mergeableState: "dirty" }, { mergeable: "CONFLICTING", behindBy: 3 }];
  for (const holderFacts of refused) {
    const ready = run(OTHER, rows, { holderFacts });
    assert.equal(ready.result.outcome, "direct-merged", JSON.stringify(holderFacts));
    assert.deepEqual(ready.written.find((row) => row.step === "automerge.armed")?.own_files_passed_holders, [HOLDER]);
    assert.deepEqual(ready.calls, ["arm", "merge"]);
  }
});

test("W1-T18576 criterion 4: invariant:a-ready-holder-goes-first — a holder that passed and can merge, or whose state is unread, keeps its files", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(HOLDER), pass(OTHER)];
  const kept: Options["holderFacts"][] = [undefined, "unread", { mergeable: "UNKNOWN", behindBy: 0, mergeableState: "unknown" },
    { mergeable: "MERGEABLE", behindBy: 0, mergeableState: "unknown" }, { mergeable: "MERGEABLE", behindBy: 0 }];
  for (const holderFacts of kept) {
    const waiting = run(OTHER, rows, { holderFacts });
    assert.equal(waiting.result.directMergePreflight?.reason, "own_files_held", JSON.stringify(holderFacts));
    assert.equal(waiting.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
    assert.deepEqual(waiting.calls, []);
  }
  const holder = run(HOLDER, rows);
  assert.equal(holder.result.outcome, "direct-merged");
  assert.deepEqual(holder.calls, ["arm", "merge"]);
});

test("W1-T18576 criterion 5: invariant:only-a-ready-pull-request-goes-ahead — unread files or a merge GitHub refuses keep the asking pull request waiting", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(OTHER)];
  const notReady: Options[] = [
    { filesUnread: true }, { factsUnread: true },
    { facts: { mergeable: "MERGEABLE", behindBy: 2, mergeableState: "behind" } },
    { green: false, facts: { mergeable: "MERGEABLE", behindBy: 2, mergeableState: "blocked" } },
    { facts: { mergeable: "CONFLICTING", behindBy: 2, mergeableState: "dirty" } },
  ];
  for (const options of notReady) {
    const waiting = run(OTHER, rows, options);
    assert.equal(waiting.result.directMergePreflight?.ownFilesHeldBy, HOLDER);
    if (options.factsUnread) assert.equal(waiting.result.directMergePreflight?.error, "merge facts unavailable");
    assert.deepEqual(waiting.calls, []);
  }
});

test("W1-T18576 criterion 6: a holder that was passed over several times merges next once it is green and passed, and the ledger counts how often", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const ahead = [OTHER, NEXT, "https://github.com/craigoley/remudero/pull/22401"];
  const rows = [...held(), ...ahead.map((prUrl) => pass(prUrl))];
  ahead.forEach((prUrl, i) => {
    const ready = run(prUrl, rows, { arm: i === 1 });
    assert.equal(ready.result.outcome, i === 1 ? "armed" : "direct-merged");
    const armed = ready.written.filter((row) => row.step === "automerge.armed");
    assert.deepEqual(armed.map((row) => [row.own_files_passed_holders, row.own_files_times_passed_over]), [[[HOLDER], i + 1]]);
    rows.push(...ready.written);
  });

  // The three changed the holder's file on main. Its refreshed head is green and passed: the others wait, and it merges without an update.
  const late = "https://github.com/craigoley/remudero/pull/22402";
  rows.push(pass(HOLDER), pass(late));
  assert.equal(run(late, rows).result.directMergePreflight?.ownFilesHeldBy, HOLDER);
  const { deps, calls } = prepared(rows, { mainFiles: [OWN] });
  const turn = armAutoMergeDetailed(HOLDER, "W1-T18576", { ...deps, mergedHeadMoved: () => undefined,
    judgeMergedHead: () => ({ verdict: "pass", headSha: HEAD, mainSha: OLD }) });
  assert.equal(turn.outcome, "direct-merged");
  assert.deepEqual(calls, ["merge"]);
});

test("only the holder that can merge now is named when two hold the same file", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = [...held(), pass(NEXT, OLD)];
  const refresh = run(NEXT, rows, { head: OLD, at: NOW - 10 * MIN, mainFiles: [OWN] });
  assert.equal(refresh.result.outcome, "direct-merge-updated");
  rows.push(...refresh.written, pass(OTHER));
  const waiting = run(OTHER, [...rows, pass(NEXT)]);
  assert.equal(waiting.result.directMergePreflight?.ownFilesHeldBy, NEXT);
  assert.deepEqual(waiting.calls, []);
  assert.equal(run(OTHER, rows).result.outcome, "direct-merged");
});

test("GitHub states permitting a merge keep the arm's existing readiness policy", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  for (const mergeableState of ["unstable", "has_hooks", "blocked"]) {
    const ready = run(OTHER, [...held(), pass(OTHER)], { green: true, facts: { mergeable: "MERGEABLE", behindBy: 2, mergeableState } });
    assert.equal(ready.result.outcome, "direct-merged", mergeableState);
  }
});
