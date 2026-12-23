/**
 * W1-T10338 — A RED PR WHOSE FIX RUNG IS STANDING DOWN IS NOT REFRESHED AGAIN AFTER A REFRESH THAT STAYED RED.
 *
 * Core ledger, 2026-10-20 and 10-21, #13218: acceptance-author-gate was red on the body, which no refresh can change. The
 * branch was refreshed four times in five hours while every strike stood down on an open escalation, and each new head got
 * an escalation of its own. Here the real `runSweep` and `runLightPassRefreshAdmission` make every refresh and write every
 * refresh row; only GitHub and the workers are fakes, and the stand-down row has the shape the fix rung writes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { openEscalationStandDownReason, type OpenIssue } from "#src/lib/escalate.js";
import { REFRESH_DECIDED_STEP, REFRESH_OUTCOME_STEP, REFRESH_REQUEST_STEP } from "#src/lib/refresh-value.js";
import {
  BASE_FIXED_REFRESH_STEP, BASE_RED_REFRESH_ADMISSION_STEP, BASE_RED_REFRESH_STEP, BASE_RED_STOOD_DOWN_STEP, DEFAULT_SWEEP_POLICY,
  runLightPassRefreshAdmission, runSweep, runSweepLightPass, UPDATE_HEAD_CONFIRMED_STEP, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

type Row = Record<string, unknown>;

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const PR = 13218;
const TASK = "W1-T13200";
const HEADS = ["660d92ce9", "7ed190c76", "2f835beef", "dd63fd77f"].map((sha) => sha.padEnd(40, "0"));
const [FIRST, SECOND, THIRD] = HEADS as [string, string, string];
const PUSHED = "a".repeat(40);
const MAIN = "3ca3ee38a38fddf7439516f70f308f78e1529a91";
const BODY_GATE = "acceptance-author-gate";
const SHARD = "test-slow-shard (2/4)";
const SUITE = "test/the-pr-diff-reads-run-off-the-daemon-loop.test.ts";
const POLICY = { ...DEFAULT_SWEEP_POLICY, reviewWaitingBranchRefreshEnabled: true, reviewWaitingBranchRefreshThreshold: 10 };
const HELD = /not refreshed again/;

const bodyRed = { name: BODY_GATE, logTail: "the Acceptance block does not parse", conclusion: "FAILURE" };
const shardRed = { name: SHARD, logTail: `not ok 1 - ${SUITE}`, conclusion: "FAILURE" };

function view(headSha: string, failures = [bodyRed], over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: PR, prUrl: `https://github.com/craigoley/remudero/pull/${PR}`, taskId: TASK, headSha, headRefName: `run-${TASK}-1792538000000`,
    reviewState: "success", checksState: "red", redRequiredChecks: failures.map((failure) => failure.name), unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, mergeState: "clean", createdAt: ago(300), lastActivityAt: ago(60), changedFiles: ["src/mine.ts"],
    ciFailures: failures, ...over,
  };
}

const escalation = (headSha: string, number: number): OpenIssue => ({
  number, url: `https://github.com/craigoley/remudero/issues/${number}`, title: `[BLOCKED] ${TASK}: metadata-only red`,
  body: `**Class:** BLOCKED\n**Task:** ${TASK}\n**Head:** ${headSha}\n`,
});

/** One row of every refresh step older than the pull request, so the live ledger covers its whole life, and a green main. */
const history = (): Row[] => [
  ...["fix.base_refreshed", BASE_FIXED_REFRESH_STEP, BASE_RED_REFRESH_STEP, "refresh.clearance"]
    .map((step) => ({ step, ts: ago(600), pr_number: 1, head_sha: "0".repeat(40), outcome: "updated" })),
  { step: "main.health.observed", ts: ago(20), sha: MAIN, state: "green", failing_checks: [] },
];

/** The pull request as GitHub holds it: a refresh merges main onto the current head, and a push does not. */
function board(over: Partial<SweepDeps> = {}) {
  const rows: Row[] = history();
  const open: OpenIssue[] = [];
  const updated: string[] = [];
  const parents = new Map<string, string[]>();
  const passes = (files: readonly string[]) => files.map((file) => ({ file, outcome: "passes" as const, duration_ms: 5, cached: false }));
  const deps: SweepDeps = {
    ledgerPath: "/dev/null/w1-t10338.ndjson", runId: "W1-T10338-test", now: () => NOW,
    readLedger: () => [...rows], appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    arm: () => {}, close: () => {}, postReview: async () => {}, dispatchFix: () => {}, escalate: () => {},
    readMainTip: () => MAIN, behindMainByPr: new Map([[PR, 12]]), baseChangedFilesByPr: new Map([[PR, { files: ["src/mine.ts"], truncated: false }]]),
    reproduceFailingTestsOnMain: async (_pr, files) => passes(files), reproduceFailingTestsOnMerge: async (_pr, files) => passes(files),
    readBranchProtectionStrict: async () => false, refreshCiRunForHead: async () => false, refreshJudge: async () => "overlap",
    readOpenEscalations: async () => [...open],
    readCommitParents: async (_pr, sha) => parents.get(sha),
    updateBranch: (pr) => {
      updated.push(pr.headSha);
      parents.set(HEADS[HEADS.indexOf(pr.headSha) + 1]!, [pr.headSha, MAIN]);
      return "updated";
    },
    ...over,
  };
  return {
    rows, open, updated, parents, deps,
    pass: (pr: OpenPrView, passOver: Partial<SweepDeps> = {}) => runSweep([pr], { ...deps, repairAdmissionSurface: "full", ...passOver }, POLICY),
    /** A light pass as the daemon composes it: the whole-snapshot admission, then the fan-out, which carries no updateBranch. */
    async light(pr: OpenPrView, passOver: Partial<SweepDeps> = {}) {
      await runLightPassRefreshAdmission([pr], { ...deps, ...passOver });
      await runSweepLightPass([pr], { ...deps, ...passOver, updateBranch: undefined }, POLICY);
    },
    /** The fix rung reads the open question for this head and stands down, as it does before every strike. */
    standDown(headSha: string, number: number) {
      const issue = escalation(headSha, number);
      open.push(issue);
      rows.push({ ts: new Date(NOW).toISOString(), step: "fix.stood_down", task_id: TASK, site: "rung.strike", strike: 1, read_head_sha: headSha,
        reason: openEscalationStandDownReason(headSha, issue)!.reason });
    },
    decided: (headSha: string) => rows.filter((row) => row.step === REFRESH_DECIDED_STEP && row.pr_number === PR && row.head_sha === headSha),
    reason: () => String(rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === PR)?.stand_down_reason),
  };
}

/** #13218 after its first refresh: the new head is red on the same check, and the fix rung stood down on its open question.
 *  The update-branch slot makes that first refresh, so it runs before any probe of main. */
async function standingDown(over: Partial<SweepDeps> = {}, failures = [bodyRed]) {
  const b = board(over);
  await b.pass(view(FIRST, failures), { reproduceFailingTestsOnMain: undefined });
  assert.deepEqual(b.updated, [FIRST], "the first refresh is admitted, as before");
  b.standDown(SECOND, 13246);
  return b;
}

test("W1-T10338: a standing-down PR whose refresh stayed red is not refreshed again", async () => {
  const b = await standingDown();
  let parentReads = 0;
  const readCommitParents = async (_pr: OpenPrView, sha: string) => { parentReads += 1; return b.parents.get(sha); };
  for (let pass = 0; pass < 3; pass += 1) await b.pass(view(SECOND), { readCommitParents });
  assert.deepEqual(b.updated, [FIRST]);
  assert.deepEqual(b.rows.filter((row) => row.step === REFRESH_OUTCOME_STEP && row.decision === "refresh").map((row) => row.outcome), ["red"]);
  const skips = b.decided(SECOND);
  assert.equal(skips.length, 1, "the skip is written once per head");
  assert.equal(skips[0]?.decision, "skip");
  assert.equal(skips[0]?.reason, "not refreshed again: the fix rung stands down on the open escalation " +
    `https://github.com/craigoley/remudero/issues/13246, and the refresh of ${FIRST.slice(0, 9)} that made this head left ${BODY_GATE} red`);
  assert.equal(parentReads, 1, "the skip row records which refresh made the head, so GitHub is asked once");

  // The held pull request does not take the slot from one that a refresh can help.
  const OTHER = 13300;
  const other = view("e".repeat(40), [bodyRed], { prNumber: OTHER, prUrl: `https://github.com/craigoley/remudero/pull/${OTHER}`, taskId: `W1-T${OTHER}`,
    headRefName: `run-W1-T${OTHER}-1792538000000`, lastActivityAt: ago(5) });
  await runSweep([view(SECOND), other], { ...b.deps, repairAdmissionSurface: "full", behindMainByPr: new Map([[PR, 12], [OTHER, 12]]),
    baseChangedFilesByPr: new Map([PR, OTHER].map((n) => [n, { files: ["src/mine.ts"], truncated: false }])) }, POLICY);
  assert.deepEqual(b.updated, [FIRST, other.headSha]);

  // A paced request for the held head is consumed and refused.
  b.rows.push({ step: REFRESH_REQUEST_STEP, request_id: "board:1", pr_number: PR, head_sha: SECOND, source: "board", requested_at_ms: NOW });
  for (let pass = 0; pass < 2; pass += 1) await b.pass(view(SECOND));
  assert.deepEqual(b.updated, [FIRST, other.headSha]);
  assert.deepEqual(b.decided(SECOND).map((row) => [row.path, row.request_id, HELD.test(String(row.reason))]),
    [["general", undefined, true], ["request", "board:1", true]]);
});

test("W1-T10338: a needs-design stand-down that names its open issue holds the refresh too, and an update row that names the head needs no GitHub read", async () => {
  for (const named of ["sweep.update_branch.updated", UPDATE_HEAD_CONFIRMED_STEP]) {
    const b = await standingDown({ readCommitParents: undefined });
    b.rows.pop();
    b.rows.push({ step: "fix.stood_down", task_id: TASK, site: "rung.needs_design", head_sha: SECOND, reason: "the body needs its owner",
      issue_url: b.open[0]!.url });
    if (named === UPDATE_HEAD_CONFIRMED_STEP) b.rows.push({ step: named, pr_number: PR, head_sha: FIRST, new_head_sha: SECOND });
    else b.rows.find((row) => row.step === named && row.pr_number === PR)!.new_head_sha = SECOND;
    await b.pass(view(SECOND));
    assert.deepEqual(b.updated, [FIRST], named);
  }
});

test("W1-T10338: a base-fixed refresh that leaves another check red is held on the full pass and on the light pass", async () => {
  const both = [bodyRed, shardRed];
  const full = await standingDown({}, both);
  for (let pass = 0; pass < 2; pass += 1) await full.pass(view(SECOND, both));
  assert.deepEqual(full.updated, [FIRST]);
  assert.deepEqual(full.decided(SECOND).map((row) => [row.path, row.decision, HELD.test(String(row.reason))]), [["base-red", "skip", true]]);
  assert.match(full.reason(), HELD, "the stand-down names the hold, not a CI run");
  assert.doesNotMatch(full.reason(), /CI to end/);

  // The light pass names the head for its admission, which refuses it for the same reason.
  const light = await standingDown({}, both);
  for (let pass = 0; pass < 3; pass += 1) await light.light(view(SECOND, both));
  assert.deepEqual(light.updated, [FIRST]);
  assert.deepEqual(light.decided(SECOND).map((row) => [row.path, HELD.test(String(row.reason))]), [["base-red", true]]);
  assert.match(light.reason(), HELD);

  // So does the light pass's replay of a head that an earlier admission left waiting.
  const waiting = (headSha: string): Row => ({ ts: ago(0), step: BASE_RED_REFRESH_ADMISSION_STEP, surface: "full", signal: "slow-start", width: 1, admitted: [],
    waiting: [{ pr_number: PR, head_sha: headSha, arm: "base-fixed", held_since: ago(10), behind: [], refresh_row: { run_id: "full", task_id: TASK,
      step: BASE_FIXED_REFRESH_STEP, pr_number: PR, head_sha: headSha, main_sha: MAIN, test_files: [SUITE], check_names: [SHARD] } }] });
  const replay = board();
  replay.rows.push(waiting(FIRST));
  await runLightPassRefreshAdmission([view(FIRST, both)], replay.deps);
  assert.deepEqual(replay.updated, [FIRST]);
  replay.standDown(SECOND, 13246);
  replay.rows.push(waiting(SECOND));
  await runLightPassRefreshAdmission([view(SECOND, both)], replay.deps);
  assert.deepEqual(replay.updated, [FIRST], "the replayed refresh recorded its red, so it bounds the next one");
  replay.open.length = 0;
  replay.rows.push(waiting(SECOND));
  await runLightPassRefreshAdmission([view(SECOND, both)], replay.deps);
  assert.deepEqual(replay.updated, [FIRST, SECOND], "and the closed escalation releases it here too");
});

test("W1-T10338: a repair that main's own fix makes useful is still refreshed while the escalation is open", async () => {
  // The trial merge clears every red check, so the refresh is what changes the red set.
  const fixed = await standingDown({}, [shardRed]);
  await fixed.pass(view(SECOND, [shardRed]));
  assert.deepEqual(fixed.updated, [FIRST, SECOND]);
  assert.equal(fixed.rows.findLast((row) => row.pr_number === PR && row.outcome === "updated")?.step, BASE_FIXED_REFRESH_STEP);

  // The head was held because main was red. Main is green now, and this repair keeps its own once-per-head bound.
  const both = [bodyRed, shardRed];
  const baseRed = await standingDown({}, both);
  baseRed.rows.push({ step: BASE_RED_STOOD_DOWN_STEP, ts: ago(30), pr_number: PR, head_sha: SECOND, check_name: SHARD, main_sha: MAIN });
  await baseRed.pass(view(SECOND, both));
  assert.deepEqual(baseRed.updated, [FIRST, SECOND]);
  assert.equal(baseRed.rows.findLast((row) => row.pr_number === PR && row.outcome === "updated")?.step, BASE_RED_REFRESH_STEP);
});

test("W1-T10338: a closed escalation or a pushed head releases the refresh", async () => {
  const closed = await standingDown();
  await closed.pass(view(SECOND));
  assert.deepEqual(closed.updated, [FIRST], "held while the escalation is open");
  closed.open.length = 0;
  await closed.pass(view(SECOND));
  assert.deepEqual(closed.updated, [FIRST, SECOND]);
  // The refreshed head is one red refresh of its own: a new open escalation holds it, and closing that one releases it.
  closed.standDown(THIRD, 13250);
  await closed.pass(view(THIRD));
  assert.deepEqual(closed.updated, [FIRST, SECOND]);
  closed.open.length = 0;
  await closed.pass(view(THIRD));
  assert.deepEqual(closed.updated, [FIRST, SECOND, THIRD]);

  // A pushed commit, a hand merge onto a head the fleet never refreshed, and a push onto a head it did.
  for (const parents of [[SECOND], ["b".repeat(40), MAIN], [FIRST]]) {
    const pushed = await standingDown();
    await pushed.pass(view(SECOND));
    pushed.parents.set(PUSHED, parents);
    pushed.standDown(PUSHED, 13250);
    await pushed.pass(view(PUSHED));
    assert.deepEqual(pushed.updated, [FIRST, PUSHED], parents.join(","));
  }
});

test("W1-T10338: a changed red set releases the refresh, in either direction", async () => {
  const grown = await standingDown();
  await grown.pass(view(SECOND));
  assert.deepEqual(grown.updated, [FIRST]);
  await grown.pass(view(SECOND, [bodyRed, { ...bodyRed, name: "semantic-title" }]));
  assert.deepEqual(grown.updated, [FIRST, SECOND]);

  const shrunk = await standingDown({}, [bodyRed, { ...bodyRed, name: "semantic-title" }]);
  await shrunk.pass(view(SECOND));
  assert.deepEqual(shrunk.updated, [FIRST, SECOND], "the refresh cleared one check, so another may clear more");

  // ci-gate only repeats the other checks, so its late arrival is no change.
  const gate = await standingDown();
  await gate.pass(view(SECOND, [bodyRed, { ...bodyRed, name: "ci-gate" }]));
  assert.deepEqual(gate.updated, [FIRST]);
});

test("W1-T10338: a PR with no stand-down, or whose last refresh went green, keeps today's refresh", async () => {
  const none = board();
  await none.pass(view(FIRST));
  await none.pass(view(SECOND));
  assert.deepEqual(none.updated, [FIRST, SECOND]);

  // A strike dispatched after the stand-down means that the rung is working, not standing down.
  const working = await standingDown();
  working.rows.push({ step: "fix.dispatch", task_id: TASK, head_sha: SECOND, strike: 1 });
  await working.pass(view(SECOND));
  assert.deepEqual(working.updated, [FIRST, SECOND]);

  // A stand-down at the replaced head says nothing about this one.
  const older = await standingDown();
  Object.assign(older.rows.at(-1)!, { read_head_sha: FIRST });
  await older.pass(view(SECOND));
  assert.deepEqual(older.updated, [FIRST, SECOND]);

  const green = await standingDown();
  await green.pass(view(SECOND, [], { checksState: "green" }));
  assert.deepEqual(green.updated, [FIRST, SECOND]);
});

test("W1-T10338: missing, rotated or unreadable evidence admits the refresh, as before", async () => {
  type Board = ReturnType<typeof board>;
  const drop = (match: (row: Row) => boolean) => (b: Board) => { b.rows.splice(0, b.rows.length, ...b.rows.filter((row) => !match(row))); };
  const cases: Array<[name: string, lose: (b: Board) => void, over?: Partial<SweepDeps>]> = [
    ["the update's row rotated away", drop((row) => row.step === "sweep.update_branch.updated")],
    ["the decision row rotated away", drop((row) => row.step === REFRESH_DECIDED_STEP)],
    ["the decision row predates red_checks", (b) => { for (const row of b.decided(FIRST)) delete row.red_checks; }],
    ["the stand-down row rotated away", drop((row) => row.step === "fix.stood_down")],
    ["the refresh ended in a conflict", (b) => { b.rows.push({ step: REFRESH_OUTCOME_STEP, decision_id: b.decided(FIRST)[0]!.decision_id, outcome: "conflict" }); }],
    ["the stand-down names no issue", (b) => { Object.assign(b.rows.at(-1)!, { site: "rung.needs_design", reason: "the body needs its owner" }); }],
    ["GitHub lists no parents", (b) => { b.parents.clear(); }],
    ["the parents read fails", () => {}, { readCommitParents: async () => { throw new Error("502"); } }],
    ["the parents reader is unwired", () => {}, { readCommitParents: undefined }],
    ["the escalation read fails", () => {}, { readOpenEscalations: async () => { throw new Error("502"); } }],
    ["the escalation reader is unwired", () => {}, { readOpenEscalations: undefined }],
    ["no red check is named", () => {}, {}],
  ];
  for (const [name, lose, over] of cases) {
    const b = await standingDown();
    lose(b);
    await b.pass(view(SECOND, name === "no red check is named" ? [] : [bodyRed]), over);
    assert.deepEqual(b.updated, [FIRST, SECOND], name);
    const unread = name === "the parents read fails" ? "head parents: 502" : undefined;
    assert.equal(b.decided(SECOND).at(-1)?.hold_unread, unread, `${name}: the decision row says which read failed`);
  }

  // The light admission reads the escalations itself, so its own failed read is logged and releases too.
  const both = [bodyRed, shardRed];
  const logged: string[] = [];
  const light = await standingDown({}, both);
  for (let pass = 0; pass < 2; pass += 1) {
    await light.light(view(SECOND, both), { readOpenEscalations: () => { throw new Error("502"); }, log: (step) => { logged.push(step); } });
  }
  assert.deepEqual(light.updated, [FIRST, SECOND]);
  assert.ok(logged.includes("sweep.open_escalations.read_error"));
});
