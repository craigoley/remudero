/**
 * W1-T15734 — A LIGHT-PASS READY REFRESH RECORDS THE HEAD ITS UPDATE PRODUCED.
 *
 * The full sweep confirms the merge head an accepted update-branch made and records it as `new_head_sha`, which the
 * review queue reads to keep the replaced head's place. runLightPassReadyRefresh wrote only the head it replaced.
 * Each PR here is test/helpers/fake-github.ts's one-PR GitHub: the update is accepted at once, its merge lands
 * `lagMs` of simulated time later, and the confirmation's waits are the fake's only clock.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync, appendFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { fakeGitHubPullRequest, type FakePullRequest } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import {
  DEFAULT_SWEEP_POLICY,
  lightPassReviewQueuedAt,
  observeLightPassReviewEligibility,
  runLightPassReadyRefresh,
  UPDATE_HEAD_POLL_WAITS_MS,
  type BaseChangedFiles,
  type OpenPrView,
  type SweepDeps,
  type UpdateBranchOutcome,
} from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const FILE = "src/lib/sweep.ts";
const minutesAgo = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

function pr(prNumber: number, minutesOld: number): OpenPrView {
  return {
    prNumber,
    prUrl: `https://github.com/o/r/pull/${prNumber}`,
    taskId: `W1-T${prNumber}`,
    headSha: `head-${prNumber}`,
    lastActivityAt: minutesAgo(minutesOld),
    createdAt: minutesAgo(600),
    reviewState: "success",
    checksState: "green",
    unmetCriteria: [],
    priorStrikes: 0,
    autoMergeArmed: false,
    mergeState: "clean",
    changedFiles: [FILE],
  };
}

/** The slot takes the oldest activity first, so OLDER is selected before NEWER. */
const OLDER = pr(20523, 30);
const NEWER = pr(20524, 5);
const mergeOf = (p: OpenPrView): string => `merge-${p.prNumber}`;

interface Scenario {
  /** How long GitHub takes to write an accepted update's merge; default: at once. */
  lagMs?: number;
  /** PRs whose update GitHub does not accept, and how the writer answers for each. */
  refused?: ReadonlyMap<number, () => UpdateBranchOutcome>;
  /** PRs that merged after the open-PR snapshot was taken. */
  merged?: ReadonlySet<number>;
}

function harness(t: TestContext, prs: readonly OpenPrView[], scenario: Scenario = {}) {
  const { dir, path: ledgerPath } = writeLedger();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = NOW;
  const github = new Map<number, FakePullRequest>(prs.map((p) => [p.prNumber, fakeGitHubPullRequest({
    head: p.headSha, update: { merge: mergeOf(p), mainTip: "main-tip", lagMs: scenario.lagMs ?? 0 },
  })]));
  const gh = (p: { prNumber: number }): FakePullRequest => github.get(p.prNumber)!;
  const updates: number[] = [];
  const liveReads: number[] = [];
  const waits: number[] = [];
  const deps: SweepDeps = {
    ledgerPath,
    runId: "LIGHT-W1-T15734",
    now: () => clock,
    appendLine: (path, row) => appendFileSync(path, JSON.stringify({ ts: new Date(clock).toISOString(), ...row }) + "\n"),
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    updateBranch: (target) => {
      updates.push(target.prNumber);
      return scenario.refused?.get(target.prNumber)?.() ?? gh(target).updateBranch(target.headSha);
    },
    readLiveState: (p) => {
      liveReads.push(p.prNumber);
      const live = gh(p).readLiveState();
      return scenario.merged?.has(p.prNumber) ? { ...live, state: "MERGED" } : live;
    },
    readCommitParents: (p, sha) => gh(p).readCommitParents(sha),
    waitForUpdatedHead: async (ms) => {
      waits.push(ms);
      await Promise.all([...github.values()].map((fake) => fake.wait(ms)));
    },
    behindMainByPr: new Map(prs.map((p) => [p.prNumber, 2])),
    baseChangedFilesByPr: new Map<number, BaseChangedFiles>(prs.map((p) => [p.prNumber, { files: [FILE], truncated: false }])),
  };
  const rows = (): Array<Record<string, unknown>> =>
    readFileSync(ledgerPath, "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
  return {
    deps, updates, liveReads, waits, rows,
    setClock: (ms: number): void => { clock = ms; },
    refresh: () => runLightPassReadyRefresh(prs, deps, DEFAULT_SWEEP_POLICY),
    /** The one outcome row (every `sweep.update_branch.*` step but `attempted`) written for `p`. */
    outcomeRow: (p: OpenPrView): Record<string, unknown> => {
      const found = rows().filter((r) => r.pr_number === p.prNumber &&
        String(r.step).startsWith("sweep.update_branch.") && r.step !== "sweep.update_branch.attempted");
      assert.equal(found.length, 1, `one outcome row for #${p.prNumber}`);
      return found[0]!;
    },
  };
}

const assertNoHeadField = (row: Record<string, unknown>, message?: string): void => {
  assert.equal("new_head_sha" in row, false, message);
  assert.equal("update_head_unconfirmed" in row, false, message);
};

test("a light-pass update that GitHub accepts records the merge head it produced in new_head_sha", async (t) => {
  const h = harness(t, [OLDER]);
  assert.equal(await h.refresh(), OLDER.prNumber);
  const row = h.outcomeRow(OLDER);
  assert.equal(row.step, "sweep.update_branch.updated");
  assert.equal(row.head_sha, OLDER.headSha);
  assert.equal(row.new_head_sha, mergeOf(OLDER));
  assert.equal(row.update_head_unconfirmed, undefined);
  assert.equal(row.source, "light_pass");
  const attempted = h.rows().find((r) => r.step === "sweep.update_branch.attempted")!;
  assertNoHeadField(attempted, "the attempted row keeps its fields");
});

test("a light-pass update whose head never moves records update_head_unconfirmed and no new_head_sha", async (t) => {
  const h = harness(t, [OLDER], { lagMs: 60_000 });
  assert.equal(await h.refresh(), OLDER.prNumber);
  const row = h.outcomeRow(OLDER);
  assert.equal(row.step, "sweep.update_branch.updated");
  assert.match(String(row.update_head_unconfirmed), /head still head-20523/);
  assert.equal("new_head_sha" in row, false);
});

test("a refused light-pass update writes no head field while an accepted one in the same pass records new_head_sha", async (t) => {
  const refusals: Array<[string, () => UpdateBranchOutcome]> = [
    ["sweep.update_branch.conflict", () => "conflict"],
    ["sweep.update_branch.head-moved", () => "head-moved"],
    ["sweep.update_branch.error", () => "error"],
    ["sweep.update_branch.error", () => { throw new Error("gh api: HTTP 502"); }],
  ];
  for (const [step, refuse] of refusals) {
    const h = harness(t, [NEWER, OLDER], { refused: new Map([[OLDER.prNumber, refuse]]) });
    // One refresh takes one slot, so the same snapshot and ledger are refreshed twice: the refused head is spent.
    assert.equal(await h.refresh(), OLDER.prNumber, step);
    assert.deepEqual(h.liveReads, [OLDER.prNumber], "a refused update reads no head after the write");
    assert.equal(await h.refresh(), NEWER.prNumber, step);
    const refused = h.outcomeRow(OLDER);
    assert.equal(refused.step, step);
    assertNoHeadField(refused, step);
    assert.equal(h.outcomeRow(NEWER).new_head_sha, mergeOf(NEWER), step);
  }
});

test("a light-pass refresh that skips a merged PR writes no head field and records the next candidate's new_head_sha", async (t) => {
  const h = harness(t, [NEWER, OLDER], { merged: new Set([OLDER.prNumber]) });
  assert.equal(await h.refresh(), NEWER.prNumber);
  assert.deepEqual(h.updates, [NEWER.prNumber], "the merged PR gets no update-branch call");
  const skipped = h.outcomeRow(OLDER);
  assert.equal(skipped.step, "sweep.update_branch.skipped_not_open");
  assertNoHeadField(skipped);
  assert.equal(h.outcomeRow(NEWER).new_head_sha, mergeOf(NEWER));
});

test("a light-pass confirmation polls the live head through the five bounded waits and then names the unmoved head", async (t) => {
  const h = harness(t, [OLDER], { lagMs: 60_000 });
  await h.refresh();
  assert.equal(h.liveReads.length, 1 + 6, "one read before the write, then six to confirm it");
  assert.deepEqual(h.waits, [...UPDATE_HEAD_POLL_WAITS_MS]);
  assert.equal(h.waits.length, 5);
  assert.equal(h.outcomeRow(OLDER).update_head_unconfirmed, `head still ${OLDER.headSha} after 6 reads`);
});

test("a light-pass update's merge head inherits the review queue place of the head it replaced", async (t) => {
  const h = harness(t, [OLDER]);
  const eligibleAt = NOW - 20 * 60_000;
  h.setClock(eligibleAt);
  // Eligible before GitHub showed its pass. The ledger records no verdict for it, so the queue folds it as unreviewed.
  observeLightPassReviewEligibility([{ ...OLDER, reviewState: "none" }], h.deps);
  h.setClock(NOW);
  await h.refresh();
  const merged: OpenPrView = { ...OLDER, reviewState: "none", headSha: mergeOf(OLDER), lastActivityAt: new Date(NOW).toISOString() };
  const place = new Date(eligibleAt).toISOString();
  h.setClock(NOW + 5 * 60_000);
  assert.equal(lightPassReviewQueuedAt(h.deps)(merged), place, "before the merge head is itself eligible");
  observeLightPassReviewEligibility([merged], h.deps);
  h.setClock(NOW + 10 * 60_000);
  assert.equal(lightPassReviewQueuedAt(h.deps)(merged), place, "after it is");
});
