/**
 * W1-T15400 — A REFRESH OF A PR WHOSE HEAD BRANCH IS GONE STANDS DOWN.
 *
 * 2026-11-16..30: `sweep.update_branch.error` rows were almost all GitHub's 422 "head ref does not exist", on
 * ready-overlap and distance-* refreshes alike: the PR merged or closed between the snapshot and the write, and
 * its branch was deleted. The light pass already re-read its target live (W1-T14315); the full sweep's refresh
 * slot did not, and both catch arms recorded the gone-branch refusal as an error nobody can act on. The full
 * sweep's slot now makes the same live re-read, and both arms record that refusal as not open.
 */
import assert from "node:assert/strict";
import { delimiter } from "node:path";
import { test } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { updateBranchViaGh } from "#src/run-task.js";
import { ghShim } from "#test/helpers/gh-shim.js";

import {
  DEFAULT_SWEEP_POLICY,
  runLightPassReadyRefresh,
  runSweep,
  type ArmedStalledPr,
  type BaseChangedFiles,
  type OpenPrView,
  type SweepDeps,
  type SweepPolicy,
} from "#src/lib/sweep.js";

const NOW = 1_800_000_000_000;
const FILE = "src/mine.ts";
const GONE = "gh: head ref does not exist (HTTP 422)";
const POLICY: SweepPolicy = {
  ...DEFAULT_SWEEP_POLICY,
  reviewWaitingBranchRefreshEnabled: true,
  reviewWaitingBranchRefreshThreshold: 10,
};

type LiveReader = NonNullable<SweepDeps["readLiveState"]>;
type Row = Record<string, unknown>;

/** A reviewed PR 17 behind whose own file changed on main: the full sweep's slot refreshes it as distance-overlap. */
function behindPr(prNumber: number): OpenPrView {
  return {
    prNumber,
    prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`,
    taskId: `W1-T${prNumber}`,
    reviewState: "success",
    checksState: "green",
    unmetCriteria: [],
    priorStrikes: 0,
    lastActivityAt: new Date(NOW - 3_600_000).toISOString(),
    headSha: `head${prNumber}`,
    autoMergeArmed: false,
    mergeState: "behind",
    changedFiles: [FILE, "test/mine.test.ts"],
  };
}

async function fullSweep(pr: OpenPrView, opts: { readLiveState?: LiveReader; updateBranch?: SweepDeps["updateBranch"]; behindBy?: number; onRefreshRow?: (row: Row) => void }) {
  const rows: Row[] = [];
  const updated: ArmedStalledPr[] = [];
  const deps: SweepDeps = {
    arm: () => {},
    close: () => {},
    dispatchFix: () => {},
    escalate: () => {},
    ledgerPath: "/nonexistent-rmd-w1-t15400/ledger.ndjson",
    runId: "SWEEP-W1-T15400",
    now: () => NOW,
    readLedger: () => [],
    appendLine: (_path, row) => {
      rows.push(row);
      if (String(row.step).startsWith("sweep.update_branch.")) opts.onRefreshRow?.(row);
    },
    behindMainByPr: new Map([[pr.prNumber, opts.behindBy ?? 17]]),
    baseChangedFilesByPr: new Map<number, BaseChangedFiles>([[pr.prNumber, { files: [FILE], truncated: false }]]),
    updateBranch: opts.updateBranch ?? ((target) => { updated.push(target); return "updated"; }),
    ...(opts.readLiveState ? { readLiveState: opts.readLiveState } : {}),
  };
  await runSweep([pr], deps, POLICY);
  const refreshRows = rows.filter((r) => String(r.step).startsWith("sweep.update_branch."));
  return { rows: refreshRows, updated };
}

/** A green, reviewed, armed PR main moved under: the light pass refreshes it as ready-overlap. */
function readyPr(prNumber: number): OpenPrView {
  return { ...behindPr(prNumber), autoMergeArmed: true, mergeState: "clean", changedFiles: [FILE] };
}

async function lightPass(pr: OpenPrView, updateBranch: SweepDeps["updateBranch"]) {
  const rows: Row[] = [];
  await runLightPassReadyRefresh([pr], {
    ledgerPath: "/nonexistent-rmd-w1-t15400/ledger.ndjson",
    runId: "LIGHT-W1-T15400",
    now: () => NOW,
    readLedger: () => [],
    appendLine: (_path, row) => { rows.push(row); },
    updateBranch,
    readLiveState: (p) => ({ ok: true, state: "OPEN", headSha: p.headSha }),
    behindMainByPr: new Map([[pr.prNumber, 2]]),
    baseChangedFilesByPr: new Map<number, BaseChangedFiles>([[pr.prNumber, { files: [FILE], truncated: false }]]),
  }, DEFAULT_SWEEP_POLICY);
  return rows;
}

test("W1-T15400 criterion 1: the full sweep refresh slot stands down on a merged or closed target", async () => {
  for (const [state, behindBy, updateReason] of [
    ["MERGED", 17, "distance-overlap"],
    ["CLOSED", 2, "ready-overlap"],
  ] as const) {
    const pr = behindPr(18855);
    const events: string[] = [];
    const h = await fullSweep(pr, {
      behindBy,
      readLiveState: (target, fresh) => {
        assert.equal(target.prUrl, pr.prUrl);
        events.push(fresh === true ? "fresh read" : "ordinary read");
        return { ok: true, state, headSha: pr.headSha };
      },
      onRefreshRow: (row) => { events.push(String(row.step)); },
    });
    assert.deepEqual(events, ["fresh read", "sweep.update_branch.skipped_not_open"]);
    assert.deepEqual(h.updated, [], `${state}: no update-branch call`);
    assert.deepEqual(h.rows.map((r) => r.step), ["sweep.update_branch.skipped_not_open"], state);
    const row = h.rows[0]!;
    assert.match(String(row.reason), new RegExp(state));
    assert.equal(row.live_state, state);
    assert.equal(row.live_head_sha, pr.headSha);
    assert.equal(row.update_reason, updateReason);
    assert.equal(row.run_id, "SWEEP-W1-T15400");
    assert.equal(row.task_id, pr.taskId);
    assert.equal(row.pr_number, pr.prNumber);
    assert.equal(row.pr_url, pr.prUrl);
    assert.equal(row.head_sha, pr.headSha);
    assert.equal(row.behind_by, behindBy);
    assert.deepEqual(row.matching_base_files, [FILE]);
  }
  // An open PR whose head moved since the snapshot stands down the same way, naming the move.
  const pr = behindPr(18939);
  const moved = await fullSweep(pr, { readLiveState: () => ({ ok: true, state: "OPEN", headSha: "head-pushed" }) });
  assert.deepEqual(moved.updated, []);
  assert.deepEqual(moved.rows.map((r) => r.step), ["sweep.update_branch.skipped_not_open"]);
  assert.match(String(moved.rows[0]?.reason), /head moved from head18939 to head-pushed/);
  assert.equal(moved.rows[0]?.live_head_sha, "head-pushed");
  // Control: the same PR open at the selected head is refreshed.
  const open = await fullSweep(pr, { readLiveState: (p) => ({ ok: true, state: "OPEN", headSha: p.headSha }) });
  assert.deepEqual(open.updated.map((c) => c.prNumber), [pr.prNumber]);
  assert.deepEqual(open.rows.map((r) => r.step), ["sweep.update_branch.attempted", "sweep.update_branch.updated"]);
});

test("W1-T15400 criterion 2: a head ref does not exist refusal is recorded as not open, not an error", async () => {
  const pr = behindPr(18941);
  for (const message of [GONE, "HTTP 422: Head ref does not exist", "gh: HEAD REF DOES NOT EXIST"]) {
    // The full sweep's slot, with a live read that still saw the PR open (it merged after the read).
    const full = await fullSweep(pr, {
      readLiveState: (p) => ({ ok: true, state: "OPEN", headSha: p.headSha }),
      updateBranch: () => { throw new Error(message); },
    });
    assert.deepEqual(full.rows.map((r) => r.step), ["sweep.update_branch.attempted", "sweep.update_branch.skipped_not_open"], message);
    assert.equal(full.rows[1]?.reason, "head ref deleted");
    assert.equal(full.rows[1]?.error, message, "the raw refusal text is kept");
    assert.equal(full.rows[1]?.update_reason, "distance-overlap");
    // The light pass's catch arm records it the same way.
    const light = await lightPass(readyPr(19417), () => { throw new Error(message); });
    assert.deepEqual(light.map((r) => r.step), ["sweep.update_branch.attempted", "sweep.update_branch.skipped_not_open"], message);
    assert.equal(light[1]?.reason, "head ref deleted");
    assert.equal(light[1]?.error, message);
    assert.equal(light[1]?.source, "light_pass");
  }
  // Exercise the production gateway, which reports failures through its return value.
  const shim = ghShim([], { kind: "w1-t15400-update" });
  const oldPath = process.env.PATH;
  process.env.PATH = [shim.dir, oldPath].filter(Boolean).join(delimiter);
  try {
    const receipts: Row[] = [];
    const update: NonNullable<SweepDeps["updateBranch"]> =
      (target, onFailure) => updateBranchViaGh(target, (row) => { receipts.push(row); }, onFailure);
    for (const [message, step] of [
      [GONE, "sweep.update_branch.skipped_not_open"],
      ["gh: Gateway Timeout (HTTP 504)", "sweep.update_branch.error"],
      ["gh: merge conflict between base and head (HTTP 422)", "sweep.update_branch.conflict"],
    ]) {
      shim.addRoute({ when: "/update-branch", stderr: message, exit: 1 });
      const full = await withLiveWritesAllowed(() => fullSweep(pr, { updateBranch: update }));
      const light = await withLiveWritesAllowed(() => lightPass(readyPr(19417), update));
      for (const rows of [full.rows, light]) {
        assert.deepEqual(rows.map((r) => r.step), ["sweep.update_branch.attempted", step], message);
        assert.equal(rows[1]?.error, message + "\n");
        assert.equal(rows[1]?.reason, message === GONE ? "head ref deleted" : undefined);
      }
    }
    assert.equal(shim.calls().length, 6);
    assert.equal(receipts.length, 6, "the gateway still writes one receipt for each request");
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  }

  // Any other failure is still an error someone can act on, in both arms.
  for (const message of ["gh: Gateway Timeout (HTTP 504)", "gh: merge conflict between base and head (HTTP 422)"]) {
    const full = await fullSweep(pr, { updateBranch: () => { throw new Error(message); } });
    assert.deepEqual(full.rows.map((r) => r.step), ["sweep.update_branch.attempted", "sweep.update_branch.error"], message);
    assert.equal(full.rows[1]?.error, message);
    const light = await lightPass(readyPr(20239), () => { throw new Error(message); });
    assert.deepEqual(light.map((r) => r.step), ["sweep.update_branch.attempted", "sweep.update_branch.error"], message);
  }
});

test("W1-T15400 criterion 3: an unreadable live read still refreshes as before", async () => {
  const cases: Array<[string, LiveReader | undefined]> = [
    ["a failed read", () => ({ ok: false })],
    ["a failed read naming a terminal state", () => ({ ok: false, state: "MERGED" })],
    ["open with an unread head", () => ({ ok: true, state: "OPEN" })],
    ["a thrown read", () => { throw new Error("gh pr view: HTTP 502"); }],
    ["a rejected read", () => Promise.reject(new Error("gh pr view: timeout"))],
    ["no live reader wired", undefined],
  ];
  for (const [name, read] of cases) {
    const pr = behindPr(20240);
    const events: string[] = [];
    const h = await fullSweep(pr, {
      ...(read === undefined ? {} : {
        readLiveState: (target, fresh) => {
          events.push(fresh === true ? "fresh read" : "ordinary read");
          return read(target, fresh);
        },
      }),
      onRefreshRow: (row) => { events.push(String(row.step)); },
    });
    assert.deepEqual(h.updated.map((c) => c.prNumber), [pr.prNumber], name);
    assert.deepEqual(events, [
      ...(read === undefined ? [] : ["fresh read"]),
      "sweep.update_branch.attempted",
      "sweep.update_branch.updated",
    ], name);
    assert.equal(h.rows[0]?.update_reason, "distance-overlap", name);
  }
});
