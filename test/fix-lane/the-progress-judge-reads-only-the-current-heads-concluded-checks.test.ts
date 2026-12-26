import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixCommand, type FixCommandHost } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { buildFixProgressInput, resolveFixProgress, type FixProgressCiFailure, type FixProgressInput, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, HELD_ESCALATION_SLO_MS, planHostGapRereview, runSweep, type CiFailure, type LiveStateResult, type OpenPrView, type RollupCheckEntry, type SweepDeps } from "#src/lib/sweep.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { routeFix, runFixRung } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
const owner = "example-owner", repo = "live-head-fixture", TASK = "W1-T911146", PR = 9, BRANCH = `run-${TASK}-1`;
const prUrl = `https://github.com/${owner}/${repo}/pull/${PR}`;
const OLD = "a".repeat(40), LIVE = "c".repeat(40), DISPATCHED = "b".repeat(40);
const MOVED = `facts read at ${OLD}, head is ${LIVE}`;

/** One finished round that pushed the head the facts were read at. */
const history: Row[] = [
  { task_id: TASK, step: "fix.dispatch", round_id: "r1", pr_number: PR, head_sha: DISPATCHED, ci_failures: [{ check: "build" }], strike: 1 },
  { task_id: TASK, step: "fix.done", round_id: "r1", pr_number: PR, head_sha: DISPATCHED, pushed_head_sha: OLD, fix_outcome: "FIXED", subtype: "success" },
];
const red: CiFailure = { name: "build", logTail: "not ok 1 - red", conclusion: "FAILURE", jobId: "11" };
const facts = (extra: Partial<Parameters<typeof buildFixProgressInput>[0]> = {}) => buildFixProgressInput({ taskId: TASK, prNumber: PR,
  headSha: OLD, currentRed: ["build"], ciFailures: [red], ledger: history, ...extra });

interface RungOptions {
  head?: string; failures?: CiFailure[]; rollup?: RollupCheckEntry[]; worktree?: string;
  readRemoteBranchHead?: (worktree: string, branch: string) => Promise<string | undefined>;
}
/** The real rung up to its judgment, which gets no answer, so no worker may start. */
async function rung(t: TestContext, options: RungOptions) {
  const root = ownedFixtureDir(t, "live-head").dir, judged: FixProgressInput[] = [], rows: Row[] = [];
  const review = { state: "failure", criteria: [], testTheater: false, summary: "red", floorDegraded: false, capped: false, keywordOnly: false,
    planOnly: false, headSha: options.head ?? OLD, reviewerOutcome: "success" } as ReviewVerdict & { headSha: string; reviewerOutcome: string };
  const mount = { model: "test-model", effort: "low" as const, maxTurns: 1, contextBudget: 10000 };
  const unexpected = (what: string) => async () => assert.fail(`no ${what} may run without a judgment`);
  const failures = options.failures ?? [red];
  const outcome = await runFixRung({ taskId: TASK, runId: "rung-fixture", task: { id: TASK, title: "fixture", files: ["src/x.ts"] },
    prUrl, branch: BRANCH, worktreePath: options.worktree ?? root, initialSessionId: "fixture", mount, settingsFile: "/unused/settings",
    config: { root, claudeBin: "/bin/true" } as Config, budgetUsd: 1, strikeCap: 3, initialReview: review, ciFailures: failures,
    reviewBase: { owner, repo, headCheckoutDir: root, reviewerMount: mount },
    deps: { spawn: unexpected("worker"), waitForCiGreen: unexpected("CI wait"), push: unexpected("push"), runReview: unexpected("review"),
      fetchPrBody: async () => "", fetchPrDiffFiles: async () => [], readLiveState: () => ({ ok: true, state: "OPEN" }),
      ...(options.rollup === undefined ? {} : { readCiRollup: async () => options.rollup! }),
      ...(options.readRemoteBranchHead === undefined ? {} : { readRemoteBranchHead: options.readRemoteBranchHead }),
      issues: { create: () => assert.fail("no issue expected") }, ledgerPath: join(root, "ledger.ndjson"), ledgerLines: () => history,
      log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {}, account: result => result,
      fixProgressJudge: async input => { judged.push(input); return undefined; } } });
  return { outcome, judged, rows, steps: rows.map(row => row.step) };
}

/** `rmd fix` through its own wiring: the live-state reader is the one its sweep effects carry. */
async function rmdFix(t: TestContext, readLiveState: ((pr: OpenPrView, fresh?: true) => Promise<LiveStateResult>) | undefined) {
  const root = ownedFixtureDir(t, "live-head-cli").dir, judged: FixProgressInput[] = [], rows: Row[] = [];
  const livePr = { number: PR, html_url: prUrl, state: "open", draft: false, title: "fixture", body: `Remudero-Task: ${TASK}`,
    head: { sha: OLD, ref: BRANCH, repo: { full_name: `${owner}/${repo}` } }, base: { ref: "main" }, mergeable_state: "clean",
    commits: 1, changed_files: 1, updated_at: new Date().toISOString() };
  const judge: FixProgressJudge = async input => { judged.push(input); return undefined; };
  let result: Awaited<ReturnType<typeof routeFix>> | undefined;
  await fixCommand([String(PR), "--repo", repo], {
    config: { root, claudeBin: "/bin/true" } as Config, self: { owner, repo: "remudero" }, readRequiredContexts: () => ["build"],
    contributorAdmission: async () => {},
    fetch: args => {
      const path = args.at(-1) ?? "";
      if (path.endsWith(`/pulls/${PR}`)) return livePr;
      if (path.includes("/check-runs?")) return { check_runs: [{ name: "build", status: "completed", conclusion: "failure" }] };
      return path.endsWith("/status") ? { statuses: [] } : [];
    },
    route: async (state, pr: OpenPrView, deps) => result = await routeFix(state, { ...pr, priorStrikes: 1, ciFailures: [red] }, {
      ...deps, ledgerLines: () => history, log: (step, fields) => { rows.push({ step, ...fields }); },
      dispatchFix: async () => assert.fail("no round may start without a judgment"), escalate: async () => assert.fail("no escalation expected"),
      fixProgressJudge: judge }),
  }, { workerBoundaryStack: { loadedModule: undefined },
    buildSweepEffects: () => (readLiveState === undefined ? {} : { readLiveState }) } as unknown as FixCommandHost);
  assert.ok(result, "the command routed the pull request");
  return { result, judged, rows };
}

test("W1-T11146 criterion 1: facts read at a head the pull request has left are not judged, not even from an earlier verdict", async () => {
  let asked = 0;
  const judge: FixProgressJudge = async () => { asked += 1; return { verdict: "continue", reason: "fixture" }; };
  const witness = { judge, reviewInputDigest: "digest", contractRevision: "revision" };
  const settled = await resolveFixProgress(facts({ liveHeadSha: OLD }), [], witness);
  assert.equal(settled.receipt.step, "fix.progress_judged");
  assert.equal(asked, 1);
  const earlier = { pr_number: PR, head_sha: OLD, ts: new Date().toISOString(), ...settled.decision, ...settled.receipt };
  assert.equal((await resolveFixProgress(facts(), [earlier], witness)).receipt.step, "fix.progress_reused", "an unread live head changes nothing");

  const moved = await resolveFixProgress(facts({ liveHeadSha: LIVE }), [earlier], { ...witness, firstRound: true, mayDefer: true });
  assert.deepEqual(moved.decision, { verdict: "not_yet", reason: MOVED });
  assert.equal(moved.receipt.step, "fix.progress_deferred");
  assert.equal(moved.receipt.live_head_sha, LIVE);
  assert.equal(moved.receipt.verdict, "not_yet");
  const held = await resolveFixProgress(facts({ liveHeadSha: LIVE }), [earlier], witness);
  assert.deepEqual(held.decision, { verdict: "unavailable", reason: MOVED }, "a caller that does not know not_yet holds the round");
  assert.equal(held.receipt.verdict, "not_yet", "its ledger row still says why");
  assert.equal(asked, 1, "the judge was never asked about the old head");
});

test("W1-T11146 criterion 1: a fix rung whose branch moved defers without a strike, and the next pass judges the live head", async t => {
  const readRemoteBranchHead = async (_worktree: string, branch: string) => { assert.equal(branch, BRANCH); return LIVE; };
  const { outcome, judged, rows, steps } = await rung(t, { readRemoteBranchHead });
  assert.deepEqual([outcome.outcome, outcome.reason, outcome.strikes], ["handed_off", MOVED, 0]);
  assert.equal(judged.length, 0);
  const deferred = rows.filter(row => row.step === "fix.progress_deferred");
  assert.deepEqual(deferred.map(row => [row.verdict, row.head_sha, row.live_head_sha, row.site]), [["not_yet", OLD, LIVE, "fix-strike"]]);
  for (const step of ["fix.progress_judged", "fix.dispatch", "fix.stood_down", "fix.round_economics_unmeasured"]) assert.equal(steps.includes(step), false, step);

  const next = await rung(t, { readRemoteBranchHead, head: LIVE });
  assert.equal(next.judged[0]?.headSha, LIVE, "the pass that reads the live head's facts is judged");
  assert.equal(next.steps.includes("fix.progress_deferred"), false);
});

test("the fix rung reads the branch head from its own remote when no reader is given", async t => {
  const { clone } = originWithClone(join(ownedFixtureDir(t, "live-head-remote").dir, "checkout"), { scope: t });
  clone.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  const head = clone.git("rev-parse", "HEAD");
  const { judged, rows } = await rung(t, { worktree: clone.dir });
  assert.equal(judged.length, 0);
  assert.equal(rows.find(row => row.step === "fix.progress_deferred")?.live_head_sha, head);
});

test("a live head that cannot be read leaves the judge asked as before", async t => {
  const cases: [string, RungOptions["readRemoteBranchHead"], number][] = [
    ["the read fails", async () => { throw new Error("fixture outage"); }, 1],
    ["the branch is absent", async () => undefined, 0],
  ];
  for (const [name, readRemoteBranchHead, failed] of cases) await t.test(`fix rung: ${name}`, async child => {
    const { judged, rows } = await rung(child, { readRemoteBranchHead });
    assert.equal(judged[0]?.headSha, OLD);
    assert.equal(judged[0]?.liveHeadSha, undefined);
    assert.equal(rows.some(row => row.step === "fix.progress_deferred"), false);
    assert.equal(rows.filter(row => row.step === "fix.live_head_indeterminate" && row.site === "rung.judge").length, failed);
  });
  const reads: [string, Parameters<typeof rmdFix>[1], number][] = [
    ["the read fails", async () => { throw new Error("fixture outage"); }, 1],
    ["the read is indeterminate", async () => ({ ok: false }), 0],
    ["no reader is wired", undefined, 0],
  ];
  for (const [name, readLiveState, failed] of reads) await t.test(`rmd fix: ${name}`, async child => {
    const { judged, rows, result } = await rmdFix(child, readLiveState);
    assert.equal(judged[0]?.headSha, OLD);
    assert.match(result.reason, /^fix progress judge unavailable: /);
    assert.equal(rows.some(row => row.step === "fix.progress_deferred"), false);
    assert.equal(rows.filter(row => row.step === "fix.live_head_indeterminate").length, failed);
  });
});

test("W1-T11146 criterion 1: rmd fix does not judge a pull request whose head moved since it was read", async t => {
  const { result, judged, rows } = await rmdFix(t, async (_pr, fresh) => ({ ok: true, state: "OPEN", headSha: fresh ? LIVE : OLD }));
  assert.deepEqual(result, { outcome: "refused", reason: `fix progress not judged yet: ${MOVED}` });
  assert.equal(judged.length, 0);
  assert.deepEqual(rows, [{ step: "fix.progress_deferred", pr_number: PR, head_sha: OLD, live_head_sha: LIVE, site: "fix-strike",
    verdict: "not_yet", reason: MOVED }]);
});

/** One real sweep pass over a pull request read at OLD. Its head is `live` by now, and only a fresh read says so. */
async function sweepPass(rows: Row[], view: Partial<OpenPrView>, live: string, extra: Partial<SweepDeps> = {}) {
  const judged: FixProgressInput[] = [], effects: string[] = [];
  const now = Date.now();
  const deps: SweepDeps = { ledgerPath: "/unused/live-head-ledger", runId: "live-head", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    readLiveState: async (_pr, fresh) => ({ ok: true, state: "OPEN", headSha: fresh ? live : OLD }),
    fixProgressJudge: async input => { judged.push(input); return { verdict: "continue", reason: "new evidence" }; },
    dispatchFix: () => { effects.push("fix"); }, dispatchPlanOnlyRepair: () => { effects.push("plan"); return true; },
    escalate: () => { effects.push("escalate"); }, close: () => { effects.push("close"); }, arm: () => { effects.push("arm"); return "armed"; }, ...extra };
  const summary = await runSweep([{ prNumber: PR, prUrl, taskId: TASK, headSha: OLD, headRefName: BRANCH, checksState: "red",
    reviewState: "pending", unmetCriteria: [], priorStrikes: DEFAULT_SWEEP_POLICY.strikeCap, autoMergeArmed: false,
    lastActivityAt: new Date(now).toISOString(), ciFailures: [red], ...view }], deps);
  return { judged, effects, action: summary.actions[0]!,
    deferred: rows.filter(row => row.step === "fix.progress_deferred"), asked: rows.filter(row => row.step === "fix.progress_judged") };
}
const cappedReview = (): Row[] => [{ task_id: TASK, step: "review.posted", pr_url: prUrl, head_sha: OLD, state: "success", capped: true, plan_only: false,
  decision_verdict: { state: "success", capped: true, planOnly: false, criteria: [{ claim: "a repair discriminates", proof: "unit test: a repair discriminates",
    met: true, reason: "keyword floor", proof_exec: "not_executable" }] } }];

for (const [site, rows, view] of [
  ["a spent fix strike", () => [...history], {}],
  ["a capped repair", cappedReview, { checksState: "green", reviewState: "success", ciFailures: [] }],
] as [string, () => Row[], Partial<OpenPrView>][]) {
  test(`W1-T11146 criterion 1: the sweep asks no verdict about a head the pull request has left, at ${site}`, async () => {
    const moved = await sweepPass(rows(), view, LIVE);
    assert.equal(moved.judged.length, 0);
    assert.deepEqual(moved.asked, []);
    assert.deepEqual(moved.effects, [], "a deferred judgment starts, escalates and closes nothing");
    assert.equal(moved.deferred.length > 0, true);
    for (const row of moved.deferred) assert.deepEqual([row.verdict, row.head_sha, row.live_head_sha, row.reason], ["not_yet", OLD, LIVE, MOVED]);
    assert.equal(moved.action.acted, false);

    const still = await sweepPass(rows(), view, OLD);
    assert.equal(still.judged[0]?.headSha, OLD, "the same pass at an unmoved head is judged");
    assert.deepEqual([still.deferred.length, still.effects], [0, ["fix"]]);
  });
}

test("W1-T11146 criterion 1: the sweep asks no verdict about rebuilding a head the pull request has left", async () => {
  const stamp = (ago: number) => new Date(Date.now() - ago).toISOString(), held = HELD_ESCALATION_SLO_MS + 600_000;
  /** A stood-down round whose hold is past its deadline, so the pass weighs a close and rebuild. */
  const overdue = (): Row[] => [
    { step: "sweep.disposed", pr_number: PR, head_sha: OLD, task_id: TASK, run_id: "r", disposition: "blocked-fixable", acted: true, ts: stamp(held + 1_200_000) },
    { step: "fix.dispatch", task_id: TASK, head_sha: OLD, run_id: "r", mode: "reviewer-unmet", strike: 1, ts: stamp(held + 1_100_000) },
    { step: "fix.stood_down", task_id: TASK, head_sha: OLD, run_id: "r", site: "rung.needs_design", reason: "the design is missing",
      read_head_sha: OLD, read_contract_revision: "contract", ts: stamp(held) }];
  const extra: Partial<SweepDeps> = { readTaskContractRevision: () => "contract", claimFixAdmission: () => ({ admitted: true }),
    strikeLadder: { readNotes: () => [], readAuthor: async () => "remudero-fleet[bot]", readMergeBase: async () => "main", appendNote: () => true,
      digest: () => assert.fail("no digest expected") } as unknown as NonNullable<SweepDeps["strikeLadder"]> };
  const pass = (live: string) => sweepPass(overdue(), { checksState: "green", ciFailures: [], reviewState: "failure", priorStrikes: 1, lastActivityAt: stamp(held),
    unmetCriteria: [{ claim: "the change does what it says", proof: "unit test: it does", met: false, reason: "it does not", proof_exec: "executed_pass" }],
    strikeHistory: [{ strike: 1, mode: "reviewer-unmet", outcome: "NEEDS_DESIGN" }] as never }, live, extra);
  const moved = await pass(LIVE);
  assert.deepEqual([moved.judged.length, moved.asked, moved.effects.includes("close")], [0, [], false]);
  const rebuild = moved.deferred.filter(row => row.site === "rebuild");
  assert.deepEqual(rebuild.map(row => [row.verdict, row.head_sha, row.live_head_sha, row.reason]), [["not_yet", OLD, LIVE, MOVED]]);
  const still = await pass(OLD);
  assert.deepEqual([still.asked[0]?.site, still.deferred.length], ["rebuild", 0], "the same hold at an unmoved head is judged");
});

test("W1-T11146 criterion 1: a repeated host gap records not_yet when the head has moved", async () => {
  const rows: Row[] = [];
  const history = [{ atMs: 1, skips: ["runner-absent"] }];
  const held = await planHostGapRereview({ history, skips: ["runner-absent"], nowMs: Number.MAX_SAFE_INTEGER } as unknown as Parameters<typeof planHostGapRereview>[0],
    { input: facts(), judge: async () => assert.fail("the judge must not be asked"), readLiveHead: async () => LIVE,
      log: (step, fields) => { rows.push({ step, ...fields }); } });
  assert.deepEqual([held.kind, held.reason], ["hold", MOVED]);
  assert.deepEqual(rows.map(row => [row.step, row.verdict, row.site, row.live_head_sha]), [["fix.progress_deferred", "not_yet", "host-gap-rereview", LIVE]]);
});

test("W1-T11146 criterion 1: a head that moved after the facts were built is read before the judge is asked, and only then", async () => {
  const input = facts(), asked: FixProgressInput[] = [];
  let reads = 0;
  const judge: FixProgressJudge = async value => { asked.push(value); return { verdict: "continue", reason: "new evidence" }; };
  const at = (live: () => Promise<string | undefined>) => resolveFixProgress(input, [], { judge, readLiveHead: () => { reads++; return live(); } });
  const moved = await at(async () => LIVE);
  assert.deepEqual([moved.decision, moved.receipt.step, moved.receipt.live_head_sha],
    [{ verdict: "unavailable", reason: MOVED }, "fix.progress_deferred", LIVE]);
  assert.equal(asked.length, 0);
  for (const live of [async () => OLD, async () => undefined, async (): Promise<string> => { throw new Error("fixture outage"); }]) {
    assert.equal((await at(live)).decision.verdict, "continue");
  }
  assert.deepEqual([asked.length, reads], [3, 4]);
});

test("W1-T11146 criterion 2: a check with no conclusion and no job is pending, and a concluded failure keeps its class", () => {
  const unposted: FixProgressCiFailure = { name: "security-merge-policy", logTail: "", logUnavailable: { kind: "no-job-id" } };
  const names = ["build", "security-merge-policy"];
  const waiting = facts({ currentRed: names, redClassNames: names, ciFailures: [red, unposted], pendingChecks: ["types"] });
  assert.deepEqual([waiting.currentRed, waiting.redClass, waiting.pendingChecks], [["build"], "build", ["security-merge-policy", "types"]]);
  assert.equal(waiting.signals.pendingChecks, 2);
  assert.equal(waiting.rounds.at(-1)?.redAfterPartial, true, "its absence from the red is not read as fixed");
  assert.deepEqual(waiting.failureEvidence?.checks?.map(check => check.check), ["build"]);

  const failures: [string, Partial<FixProgressCiFailure>][] = [
    ["a commit status, which never has a job", { conclusion: "FAILURE" }],
    ["a log that could not be fetched", { jobId: "12", logUnavailable: { kind: "fetch-failed", detail: "HTTP 410" } }],
    ["a failure cause other than a missing job", { logUnavailable: { kind: "empty-log" } }],
    ["a status description", { statusDescription: "policy refused the change" }],
  ];
  for (const [why, extra] of failures) {
    const input = facts({ currentRed: names, ciFailures: [red, { ...unposted, ...extra }] });
    assert.deepEqual([input.currentRed, input.redClass, input.pendingChecks], [names, "build+security-merge-policy", undefined], why);
    assert.equal(typeof input.failureEvidence?.checks?.[1]?.unavailable, "string", `${why}: the evidence says why there is no log`);
  }
  const twin = facts({ currentRed: names, ciFailures: [red, unposted, { ...unposted, conclusion: "FAILURE" }] });
  assert.equal(twin.redClass, "build+security-merge-policy", "one concluded failure of that name is enough");
});

test("W1-T11146 criterion 2: a red the rung holds that runs again on the head is pending for the judge, not red", async t => {
  const startedAt = new Date().toISOString();
  const failed = { name: "build", status: "COMPLETED", conclusion: "FAILURE", startedAt };
  const policy: CiFailure = { name: "security-merge-policy", logTail: "", conclusion: "FAILURE", logUnavailable: { kind: "no-job-id" } };
  const judgedWith = async (rollup: RollupCheckEntry[]) =>
    (await rung(t, { failures: [red, policy], rollup, readRemoteBranchHead: async () => OLD })).judged[0]!;
  const rerun = await judgedWith([failed, { name: "security-merge-policy", status: "IN_PROGRESS", startedAt }]);
  assert.deepEqual([rerun.currentRed, rerun.redClass, rerun.pendingChecks], [["build"], "build", ["security-merge-policy"]]);
  const settled = await judgedWith([failed, { name: "security-merge-policy", status: "COMPLETED", conclusion: "FAILURE", startedAt }]);
  assert.deepEqual([settled.redClass, settled.pendingChecks], ["build+security-merge-policy", undefined]);
  // Two workflows can post one name. While one of them has failed, the name is red whatever the other still does.
  const twin = await judgedWith([failed, { name: "security-merge-policy", workflowId: 1, status: "COMPLETED", conclusion: "FAILURE", startedAt },
    { name: "security-merge-policy", workflowId: 2, status: "IN_PROGRESS", startedAt }]);
  assert.equal(twin.redClass, "build+security-merge-policy");
});
