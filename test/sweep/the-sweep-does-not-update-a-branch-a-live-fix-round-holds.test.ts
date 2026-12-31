/**
 * W1-T16666 — THE SWEEP DOES NOT UPDATE A BRANCH A LIVE FIX ROUND HOLDS.
 *
 * Core 22088 on 2026-12-12: its fix round was dispatched at 12:05:30Z on f919e2787 and started its commit preflight at
 * 12:07:28Z. At 12:12:22Z the sweep's refresh slot updated the branch (distance-overlap), and the round had to re-apply
 * its commit onto the new head at 12:46:35Z. Core 22018 on 12-11 lost a 115-minute round the same way. Each of the
 * three refresh sites that write `sweep.update_branch.attempted` now asks fixRoundHoldsBranch first.
 *
 * The rows below are the production shapes: the `fix.dispatch` row the fix lane wrote for 22088, a branch claim taken
 * by the real acquireFixRoundClaim under fixBranchClaimKey, and the real fixRoundHoldsBranch reading it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { defaultIsPidAlive } from "#src/lib/drain-lock.js";
import { judgeMergedRatchets, type MergedRatchetInputs } from "#src/lib/merged-ratchet-verdict.js";
import {
  DEFAULT_SWEEP_POLICY,
  FIX_ROUND_REFRESH_HOLD_STEP,
  acquireFixRoundClaim,
  fixRoundClaimEnded,
  fixRoundClaimId,
  fixRoundHoldsBranch,
  runArmedRatchetRejudge,
  runLightPassReadyRefresh,
  runSweep,
  type ArmedStalledPr,
  type BaseChangedFiles,
  type OpenPrView,
  type SweepDeps,
  type SweepPolicy,
} from "#src/lib/sweep.js";
import { fixBranchClaimKey } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;

const OWNER = "craigoley";
const REPO = "remudero";
const PR = 22088;
const PR_URL = `https://github.com/${OWNER}/${REPO}/pull/${PR}`;
const TASK = "W1-T16629";
const BRANCH = "run-W1-T16629-1797060479569";
const HEAD = "f919e2787706f20e8986678976a69471d9e749e8";
const SWEEP_RUN = "DAEMON-1797075503644";
const ROUND = "work-fix-dispatch-W1-T16629-1797075870820-eaa6";
const ROUND_ID = `${ROUND}:1:1797076090745`;
const FILE = "src/cli/commands/fix.ts";
const NOW = Date.parse("2026-12-12T12:12:22.749Z");
const BOUND_MS = 4 * 3_600_000;
const POLICY: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, reviewWaitingBranchRefreshEnabled: true, reviewWaitingBranchRefreshThreshold: 10 };

/** The `fix.dispatch` row the fix lane wrote for core 22088's round (trimmed of its model and diff fields). */
const DISPATCH: Row = {
  ts: "2026-12-12T12:05:30.839Z", run_id: ROUND, task_id: TASK, step: "fix.dispatch", lane: "sweep-fix", pr_number: PR,
  repair_pr_url: PR_URL, round_id: ROUND_ID, repair_round_id: ROUND_ID, worker_run_id: `${ROUND}-fix1-1797076091094`,
  start_reason: "economy-first", strike: 1, strike_cap: 2, round: "resume", mode: "ci-log", head_sha: HEAD,
};
const PREFLIGHT: Row = {
  ts: "2026-12-12T12:07:28.822Z", run_id: ROUND, task_id: TASK, step: "fix.preflight_started", lane: "sweep-fix",
  pr_number: PR, round_id: ROUND_ID, suite_count: 1418, head_sha: "200198b1484c05a5fa3c745e094ec5786920de95",
  start_head_sha: HEAD, actor: "run_child",
};

/** One sweep's world: a ledger, an inflight dir, and the real branch-claim probe over it. */
function world(t: TestContext, opts: { claim: boolean; holderAlive?: boolean; probe?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t16666-"));
  const inflightDir = join(root, "state", "inflight");
  const claimKeyFor = (branch: string) => fixBranchClaimKey(OWNER, REPO, branch);
  const claimRunId = fixRoundClaimId(SWEEP_RUN, PR, NOW - 410_000);
  const rows: Row[] = [DISPATCH, PREFLIGHT];
  const claim = opts.claim ? acquireFixRoundClaim(inflightDir, claimKeyFor(BRANCH), claimRunId,
    (id) => fixRoundClaimEnded(join(root, "ledger.ndjson"), id)) : undefined;
  t.after(() => { claim?.handle.release(); rmSync(root, { recursive: true, force: true }); });
  const isPidAlive = opts.holderAlive === false ? () => false : defaultIsPidAlive;
  const holds = (pr: OpenPrView, lines: ReadonlyArray<Row>) => fixRoundHoldsBranch(pr, lines, {
    inflightDir, claimKeyFor, nowMs: NOW, boundMs: BOUND_MS, isPidAlive, hostname: hostname() });
  const updated: ArmedStalledPr[] = [];
  const deps = {
    ledgerPath: join(root, "ledger.ndjson"),
    runId: SWEEP_RUN,
    now: () => NOW,
    readLedger: () => rows,
    appendLine: (_path: string, row: Row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    updateBranch: (target: ArmedStalledPr) => { updated.push(target); return "updated" as const; },
    readLiveState: (p: OpenPrView) => ({ ok: true as const, state: "OPEN", headSha: p.headSha }),
    ...(opts.probe === false ? {} : { fixRoundHoldsBranch: holds }),
  };
  /** The round's own end: its fix.done names the claim it held. */
  const endRound = () => rows.push({ ts: "2026-12-12T12:50:00.000Z", run_id: ROUND, task_id: TASK, step: "fix.done", lane: "sweep-fix",
    pr_number: PR, round_id: ROUND_ID, branch_claim_run_id: claimRunId, head_sha: HEAD, outcome: "pushed" });
  return { rows, deps, updated, endRound, claimRunId };
}

/** Core 22088 as the full sweep saw it at 12:12Z: reviewed, 17 behind, its own file changed on main. */
function behindPr(behindBy = 17): { pr: OpenPrView; behindBy: number } {
  return { behindBy, pr: {
    prNumber: PR, prUrl: PR_URL, taskId: TASK, headRefName: BRANCH, headSha: HEAD, reviewState: "success", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW - 3_600_000).toISOString(), autoMergeArmed: false,
    mergeState: "behind", changedFiles: [FILE, "test/fix.test.ts"],
  } };
}

async function fullSweep(w: ReturnType<typeof world>, pr: OpenPrView, behindBy: number, armedRatchet = false) {
  const deps: SweepDeps = {
    ...w.deps, arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    behindMainByPr: new Map([[pr.prNumber, behindBy]]),
    baseChangedFilesByPr: new Map<number, BaseChangedFiles>([[pr.prNumber, { files: [FILE], truncated: false }]]),
    ...(armedRatchet ? { readMainTip: () => "main-2", readMergedRatchets: async () => ({ ...CROSSING, mainSha: "main-2" }) } : {}),
  };
  await runSweep([pr], deps, POLICY);
}

async function lightPass(w: ReturnType<typeof world>) {
  const pr: OpenPrView = { ...behindPr().pr, autoMergeArmed: true, mergeState: "clean", changedFiles: [FILE] };
  await runLightPassReadyRefresh([pr], {
    ...w.deps, behindMainByPr: new Map([[PR, 2]]),
    baseChangedFilesByPr: new Map<number, BaseChangedFiles>([[PR, { files: [FILE], truncated: false }]]),
  }, DEFAULT_SWEEP_POLICY);
}

const RATCHET_FILE = "src/run-task.ts";
const RATCHET_BASELINE = "scripts/clock-signature-baseline.json";
function ratchetInputs(merged: { count: number; row: number }, main: { count: number; row: number }): MergedRatchetInputs {
  const text = (n: number) => `${Array.from({ length: n }, (_, i) => `Date.now(); // l${i}`).join("\n")}\n`;
  const tree = (s: { count: number; row: number }) => (p: string) => (p === RATCHET_FILE ? text(s.count)
    : p === RATCHET_BASELINE ? JSON.stringify({ [RATCHET_FILE]: { dateNow: s.row, legacy: 0, newDate: 0 } }) : null);
  return { mainSha: "main-2", headSha: HEAD, changed: [RATCHET_FILE, RATCHET_BASELINE], measuredFiles: [RATCHET_FILE, RATCHET_BASELINE],
    populationFiles: [RATCHET_FILE], readMerged: tree(merged), readMain: tree(main) };
}
/** A merged tree that crosses the clock ceiling: the armed re-judge refreshes the branch. */
const CROSSING = judgeMergedRatchets(ratchetInputs({ count: 302, row: 301 }, { count: 301, row: 301 }));

async function armedRejudge(w: ReturnType<typeof world>) {
  const pr: OpenPrView = { ...behindPr().pr, autoMergeArmed: true, checksState: "pending" };
  return runArmedRatchetRejudge([pr], {
    ...w.deps, readMainTip: () => "main-2", readMergedRatchets: async () => ({ ...CROSSING, mainSha: "main-2" }),
  });
}

const refreshRows = (rows: readonly Row[]) => rows.filter((r) => String(r.step).startsWith("sweep.update_branch."));
const steps = (rows: readonly Row[]) => refreshRows(rows).map((r) => r.step);

test("W1-T16666 criterion 1: a live fix round's branch is not updated at any refresh site, and one row per head names the round", async (t) => {
  const sites: Array<[string, string, (w: ReturnType<typeof world>) => Promise<unknown>, Row]> = [
    ["the full sweep slot, distance-overlap", "distance-overlap", (w) => fullSweep(w, behindPr().pr, 17), { behind_by: 17 }],
    ["the full sweep slot, ready-overlap", "ready-overlap", (w) => fullSweep(w, { ...behindPr().pr, mergeState: "clean" }, 2), { behind_by: 2 }],
    ["the light pass", "ready-overlap", lightPass, { source: "light_pass" }],
    ["the armed ratchet re-judge", "ratchet-collision", armedRejudge, { source: "armed_ratchet_rejudge" }],
  ];
  for (const [site, reason, run, extra] of sites) {
    const w = world(t, { claim: true });
    await run(w);
    assert.deepEqual(w.updated, [], `${site}: no update-branch call`);
    assert.deepEqual(steps(w.rows), [FIX_ROUND_REFRESH_HOLD_STEP], `${site}: no attempted row, one hold row`);
    const row = refreshRows(w.rows)[0]!;
    assert.equal(row.fix_round_run_id, ROUND, `${site}: the row names the round`);
    assert.match(String(row.reason), new RegExp(`live fix round \\(${ROUND}\\) holds this branch`));
    assert.equal(row.update_reason, reason, site);
    assert.equal(row.pr_number, PR);
    assert.equal(row.pr_url, undefined, "keyed by pr_number and head, so no priced-row census claims it");
    assert.equal(row.head_sha, HEAD);
    assert.equal(row.task_id, TASK);
    assert.equal(row.run_id, SWEEP_RUN);
    for (const [k, v] of Object.entries(extra)) assert.equal(row[k], v, `${site}: ${k}`);
    // The next pass at the same head writes no second row and still makes no call.
    await run(w);
    assert.deepEqual(w.updated, [], `${site}: still held`);
    assert.deepEqual(steps(w.rows), [FIX_ROUND_REFRESH_HOLD_STEP], `${site}: one row per pull request and head`);
  }
  // The armed re-judge writes no judge row while held, so the head is judged again once the round ends.
  const w = world(t, { claim: true });
  await armedRejudge(w);
  assert.equal(w.rows.filter((r) => r.step === "sweep.ratchet_judge.decided").length, 0);

  // A full pass can select this armed head in the re-judge and again in the ordinary refresh slot.
  // The second path uses the pass-start snapshot, so its dedupe must see the first path's new row.
  const combined = world(t, { claim: true });
  combined.rows.push({ run_id: SWEEP_RUN, task_id: TASK, step: "automerge.armed", pr_url: PR_URL, pr_number: PR });
  await fullSweep(combined, { ...behindPr().pr, autoMergeArmed: true }, 17, true);
  assert.deepEqual(combined.updated, [], "both selected refresh paths remain held");
  const combinedRows = refreshRows(combined.rows).filter((r) => r.step === FIX_ROUND_REFRESH_HOLD_STEP);
  assert.equal(combinedRows.length, 1, "the same pass writes one hold row for its PR and head");
  assert.equal(combinedRows[0]?.source, "armed_ratchet_rejudge", "the first selected path owns the diagnostic row");
});

test("W1-T16666 criterion 2: with no live round the sweep refreshes as before, and a round that ends lets the next pass refresh", async (t) => {
  const sites: Array<[string, (w: ReturnType<typeof world>) => Promise<unknown>]> = [
    ["the full sweep slot", (w) => fullSweep(w, behindPr().pr, 17)],
    ["the light pass", lightPass],
    ["the armed ratchet re-judge", armedRejudge],
  ];
  for (const [site, run] of sites) {
    // origin/main's behaviour: no probe wired at all.
    const base = world(t, { claim: true, probe: false });
    await run(base);
    assert.deepEqual(steps(base.rows), ["sweep.update_branch.attempted", "sweep.update_branch.updated"], `${site}: unwired`);
    const baseRows = refreshRows(base.rows).map(({ ts: _ts, ...r }) => r);
    for (const [label, opts] of [
      ["no claim", { claim: false }],
      ["a claim whose holder is dead", { claim: true, holderAlive: false }],
    ] as const) {
      const w = world(t, opts);
      await run(w);
      assert.deepEqual(w.updated.map((u) => [u.prNumber, u.headSha]), [[PR, HEAD]], `${site}, ${label}: refreshed`);
      assert.deepEqual(refreshRows(w.rows).map(({ ts: _ts, ...r }) => r), baseRows, `${site}, ${label}: the same rows as origin/main`);
    }
    // A held refresh is taken on the first pass after the round's fix.done.
    const held = world(t, { claim: true });
    await run(held);
    assert.equal(held.updated.length, 0, `${site}: held while the round runs`);
    held.endRound();
    await run(held);
    assert.deepEqual(held.updated.map((u) => [u.prNumber, u.headSha]), [[PR, HEAD]], `${site}: refreshed once the round ended`);
    assert.deepEqual(steps(held.rows),
      [FIX_ROUND_REFRESH_HOLD_STEP, "sweep.update_branch.attempted", "sweep.update_branch.updated"], site);
  }
});

test("W1-T20393 a refresh waits for the repair that a granted file request is owed, and is taken when that repair had its turn", async (t) => {
  const asked = (more: Row = {}): Row => ({ ts: new Date(NOW - 9 * 60_000).toISOString(), run_id: ROUND, task_id: TASK, step: "fix.scope_amendment",
    pr_number: PR, head_sha: HEAD, catalog: "ops", outcome: "created", paths: ["test/fix.test.ts"], ...more });
  const redPr: OpenPrView = { ...behindPr().pr, checksState: "red", reviewState: "none", autoMergeArmed: true,
    ciFailures: [{ name: "ci-shard (4/16)", logTail: "" }], redRequiredChecks: ["ci-shard (4/16)"] };
  const run = (w: ReturnType<typeof world>) => runArmedRatchetRejudge([redPr], {
    ...w.deps, readMainTip: () => "main-2", readMergedRatchets: async () => ({ ...CROSSING, mainSha: "main-2" }) });
  const held = world(t, { claim: false });
  held.rows.push(asked());
  await run(held);
  await run(held);
  assert.deepEqual([held.updated, steps(held.rows)], [[], [FIX_ROUND_REFRESH_HOLD_STEP]]);
  const row = refreshRows(held.rows)[0]!;
  assert.match(String(row.reason), /owed the files its task was just granted/);
  assert.equal(row.fix_round_run_id, undefined, "the round that asked has ended, so no live round is named");
  // The repair starts at this head: its turn is taken, so a refresh is free again.
  held.rows.push({ ...DISPATCH, round_id: `${ROUND}:1:${NOW - 60_000}`, ts: new Date(NOW).toISOString() });
  await run(held);
  assert.deepEqual(held.updated.map((u) => u.headSha), [HEAD]);
  for (const [why, more] of [["half an hour is over", { ts: new Date(NOW - 31 * 60_000).toISOString() }], ["another head asked", { head_sha: "0".repeat(40) }],
    ["the request was refused", { outcome: "refused" }]] as const) {
    const free = world(t, { claim: false });
    free.rows.push(asked(more));
    await run(free);
    assert.deepEqual(free.updated.map((u) => u.headSha), [HEAD], why);
  }
});
