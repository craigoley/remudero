/**
 * W1-T19157 — the merge gate asked for the risk judge's ruling only where a fleet run had handed the pull request off, so one
 * opened by hand, by a session or by Dependabot merged unjudged. These drive the real arm, the real sweep and the real
 * judge orchestrator over ledger rows; only the model's verdict and GitHub are faked.
 */
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { armAutoMergeDetailed, readOutsideRunModeAsync, readPrAuthorAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { fixedClock } from "#src/lib/clock.js";
import { type Config } from "#src/lib/config.js";
import { MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { OPENED_OUTSIDE_A_RUN } from "#src/lib/ledger-carry.js";
import { parseRiskPolicy, type OutsideRunMode, type RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { outsideRunMode, policyModeOf, riskJudgmentAtHead } from "#src/lib/risk-judgment-gate.js";
import { readLedgerLines } from "#src/lib/status.js";
import { awaitHandedOffHeadJudgments, closedPrFacts, closedPrFromRef, handedOffHeadJudgmentPool, recordMergedRulings, riskJudgeHandedOffHead,
  runPrTerminalReconcile, runSweep, type ClosedPrFact, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { depReviewCommand } from "#test/helpers/run-task-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const N = 24170;
const URL = `https://github.com/craigoley/remudero/pull/${N}`;
const HEAD = "d4".repeat(20);
const NEXT = "e5".repeat(20);
const ISSUE = "https://github.com/craigoley/remudero-ops/issues/8050";
const NOW = Date.parse("2026-12-26T15:00:00Z");

const LOW = async (): Promise<RiskJudgeVerdict> => ({ verdict: "low", confidence: 0.95, reasons: ["a contained change"] });
const HIGH = async (): Promise<RiskJudgeVerdict> => ({ verdict: "high", confidence: 0.9, reasons: ["touches the merge gate"] });

const OPEN = { prNumber: N, prUrl: URL, taskId: `PR-${N}`, reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: new Date(NOW).toISOString(), headSha: HEAD, autoMergeArmed: false } as unknown as OpenPrView;

const passed = (pr: OpenPrView): Row =>
  ({ step: "review.posted", task_id: pr.taskId, pr_url: pr.prUrl, head_sha: pr.headSha, state: "success", capped: false, plan_only: false });

/** The real sweep over the real arm and the real judge orchestrator, all three on one ledger and one setting. */
function fleet(t: TestContext, mode: OutsideRunMode | undefined, verdict: () => Promise<RiskJudgeVerdict>, rows: Row[] = [passed(OPEN)]) {
  const merged: string[] = [];
  let asked = 0;
  let answer = verdict;
  const log = (step: string, extra: Row = {}) => { rows.push({ ts: new Date(NOW).toISOString(), run_id: "SWEEP-19157", task_id: "SWEEP", step, ...extra }); };
  const arm = (pr: OpenPrView) => {
    const deps: ArmDeps = {
      ledgerLines: () => rows, headSha: () => pr.headSha, isMerged: () => false, disableAuto: () => {}, say: () => {}, readPlanTouch: () => "untouched",
      armAuto: () => { merged.push(pr.headSha); }, mergeDirect: () => { merged.push(pr.headSha); }, outsideRunMode: () => mode,
    };
    return armAutoMergeDetailed(pr.prUrl, pr.taskId, deps);
  };
  const deps = {
    arm: (pr: OpenPrView) => {
      const result = arm(pr);
      log(result.outcome === "armed" ? "automerge.armed" : "automerge.arm_skipped",
        { outcome: result.outcome, task_id: pr.taskId, pr_number: pr.prNumber, pr_url: pr.prUrl, head_sha: pr.headSha });
      return result;
    },
    close: () => {}, dispatchFix: () => {}, escalate: () => {}, depReview: () => "hold", ledgerPath: join(ownedFixtureDir(t, "outside-run").dir, "ledger.ndjson"),
    runId: "SWEEP-19157", now: () => NOW, readLedger: () => rows, log, outsideRunMode: () => mode,
    judgeHandedOffHead: riskJudgeHandedOffHead((pr) => ({
      input: { change: { description: pr.prUrl }, gatesState: {}, planContext: { taskId: pr.taskId } },
      orchestrator: { judge: async () => { asked += 1; return answer(); }, escalate: () => ISSUE, log },
    })),
  } as unknown as SweepDeps;
  const record = async (closed: ClosedPrFact[], authorOf = async (_prUrl: string): Promise<string | undefined> => { throw new Error("no read is needed"); }) => {
    const ledgerPath = join(ownedFixtureDir(t, "outside-run-record").dir, "ledger.ndjson");
    writeFileSync(ledgerPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const pool = handedOffHeadJudgmentPool({ limit: 1 });
    await recordMergedRulings(closed, deps.judgeHandedOffHead!, { ledgerPath, log, clock: fixedClock(NOW), authorOf,
      modeOf: (_prUrl, login) => login === "remudero-fleet[bot]" ? undefined : mode }, pool);
    await awaitHandedOffHeadJudgments(pool);
  };
  return { rows, merged, record, asked: () => asked, now: (next: () => Promise<RiskJudgeVerdict>) => { answer = next; }, arm,
    sweep: (pr: OpenPrView = OPEN) => runSweep([pr], deps), steps: () => rows.map((row) => row.step) };
}

test("W1-T19157 criterion 1: a pull request no run handed off does not merge on its review pass before the judge rules on its head", (t: TestContext) => {
  const f = fleet(t, "block", LOW);
  assert.equal(f.arm(OPEN).outcome, "risk-refused");
  assert.deepEqual(f.merged, []);
  // The default holds nothing: a policy that says nothing, or one that cannot be read, never makes such a merge wait.
  const self = () => ({ owner: "CraigOley", repo: "remudero" });
  assert.equal(outsideRunMode(URL, "a-person", self, () => parseRiskPolicy(undefined).pullRequestsOutsideRuns), "record");
  assert.equal(parseRiskPolicy({ pullRequestsOutsideRuns: { value: "record" } }).pullRequestsOutsideRuns, "record");
  for (const bad of [{ value: "off" }, { value: true }, "record", null]) {
    assert.throws(() => parseRiskPolicy({ pullRequestsOutsideRuns: bad }), /must be "block" or "record"/);
  }
  const errors = t.mock.method(console, "error", () => {});
  assert.equal(outsideRunMode(URL, "a-person", () => { throw new Error("no origin"); }), undefined);
  assert.equal(outsideRunMode(URL, "a-person", self, () => { throw new Error("no policy"); }), undefined);
  assert.equal(errors.mock.callCount(), 2);
});

test("W1-T19157 criterion 2: the sweep asks the judge about that head and merges it once the judge lets it go", async (t: TestContext) => {
  const f = fleet(t, "block", LOW);
  await f.sweep();
  if (f.merged.length === 0) await f.sweep();
  assert.equal(f.asked(), 1);
  assert.deepEqual(f.merged, [HEAD]);

  const stopped = fleet(t, "block", HIGH);
  await stopped.sweep();
  await stopped.sweep();
  assert.equal(stopped.asked(), 1, "a stop is not asked again");
  assert.deepEqual(stopped.merged, []);
  assert.equal(stopped.arm(OPEN).outcome, "risk-refused");
  assert.equal(stopped.rows.find((row) => row.step === "risk_judge.decision")?.handoff, OPENED_OUTSIDE_A_RUN);
});

test("W1-T19157 criterion 3: a judge that cannot be asked holds the pull request and is asked again at the next pass", async (t: TestContext) => {
  const f = fleet(t, "block", async () => { throw new Error("spawn failed: mount offline"); });
  await f.sweep();
  assert.deepEqual([f.asked(), f.merged], [1, []]);
  assert.equal(f.steps().includes("risk_judge.escalated"), false, "nobody is asked to rule for it");
  f.now(LOW);
  await f.sweep();
  if (f.merged.length === 0) await f.sweep();
  assert.deepEqual([f.asked(), f.merged], [2, [HEAD]]);
});

test("W1-T19157 criterion 4: a Dependabot pull request waits for the judge without a stuck report and merges once it is let go", async (t: TestContext) => {
  const pr = { ...OPEN, taskId: undefined, isDependabot: true, headRefName: "dependabot/npm_and_yarn/left-pad-1.0.1", mergeState: "clean" } as unknown as OpenPrView;
  const keyed = { ...pr, taskId: `dep-review-PR${N}` } as OpenPrView;
  const history = (): Row[] => [passed(keyed), { step: "dep-review.decided", task_id: keyed.taskId, decision: "arm", pr_number: N, pr_url: URL, head_sha: HEAD },
    { step: "automerge.arm_skipped", outcome: "risk-refused", task_id: keyed.taskId, pr_number: N, pr_url: URL, head_sha: HEAD }];
  const f = fleet(t, "block", LOW, history());
  assert.equal(f.arm(keyed).outcome, "risk-refused");
  for (let pass = 0; pass < 3 && f.merged.length === 0; pass += 1) await f.sweep(pr);
  assert.deepEqual([f.asked(), f.merged], [1, [HEAD]]);
  const held = fleet(t, "block", HIGH, history());
  for (let pass = 0; pass < 3; pass += 1) await held.sweep(pr);
  assert.deepEqual([held.asked(), held.merged], [1, []]);

  // The dependency review that armed it says that it waits, and files no "nothing else can arm this" issue.
  const root = ownedFixtureDir(t, "outside-run-dep").dir;
  const said: string[] = [];
  t.mock.method(console, "log", (...line: unknown[]) => { said.push(line.map(String).join(" ")); });
  const filed: string[] = [];
  const code = await (depReviewCommand as unknown as (pr: string, args: string[], deps: unknown) => Promise<number>)(String(N), ["--repo", "remudero"], {
    config: { root } as Config, root,
    gh: () => ({ number: N, url: URL, title: "build(deps): bump left-pad from 1.0.0 to 1.0.1 in the npm-minor-and-patch group", body: "", headRefOid: HEAD,
      author: { login: "app/dependabot" }, statusCheckRollup: [{ name: "ci", conclusion: "SUCCESS" }, { name: "Review", conclusion: "SUCCESS" }] }),
    prDiff: () => "diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n",
    postStatus: async () => ({ posted: true }), arm: () => "risk-refused",
    issues: { create: (title: string) => { filed.push(title); return ISSUE; }, listOpen: () => [], ensureLabel: () => true },
  });
  assert.deepEqual([code, filed], [0, []]);
  assert.match(said.join("\n"), /waits for the risk judge's ruling/);
});

test("W1-T19157 criterion 5: in record mode the ruling is logged and holds nothing while a fleet pull request still waits", async (t: TestContext) => {
  const f = fleet(t, "record", HIGH);
  assert.equal(f.arm(OPEN).outcome, "armed", "the review lane arms it unasked");
  f.merged.length = 0;
  await f.sweep();
  assert.deepEqual([f.merged, f.asked()], [[HEAD], 0], "and so does the sweep");
  // Once it has merged, whichever lane armed it, the judge rules on it for the record.
  const closed: ClosedPrFact[] = [
    { prNumber: 1, prUrl: "https://github.com/craigoley/remudero/pull/1", state: "closed", at: new Date(NOW).toISOString(), headSha: HEAD, authorLogin: "a-person" },
    { prNumber: 2, prUrl: "https://github.com/craigoley/remudero/pull/2", state: "merged", at: new Date(NOW - 25 * 3_600_000).toISOString(), headSha: HEAD, authorLogin: "a-person" },
    { prNumber: N, prUrl: URL, state: "merged", at: new Date(NOW).toISOString(), headSha: HEAD, authorLogin: "a-person" }];
  await f.record(closed);
  const recorded = f.rows.filter((row) => row.step === "risk_judge.recorded");
  assert.deepEqual(recorded.map((row) => [row.pr_number, row.head_sha, row.action, row.handoff]), [[N, HEAD, "escalate", OPENED_OUTSIDE_A_RUN]]);
  assert.equal(f.steps().some((step) => step === "risk_judge.decision" || step === "risk_judge.escalated"), false, "no gate can read a ruling kept for the record");
  await f.record(closed);
  assert.equal(f.asked(), 1, "one ruling per merged head");

  const unanswered = fleet(t, "record", async () => { throw new Error("mount offline"); });
  await unanswered.record(closed);
  assert.equal(unanswered.steps().includes("risk_judge.recorded"), false);
  unanswered.now(LOW);
  await unanswered.record(closed);
  assert.equal(unanswered.steps().includes("risk_judge.recorded"), true, "a judge that could not be asked is asked again");
  // A closed row cached before it carried the author has it read once; a read that fails is made again at the next pass.
  const cached = fleet(t, "record", HIGH);
  const unnamed = (n: number): ClosedPrFact => ({ prNumber: n, prUrl: `https://github.com/craigoley/remudero/pull/${n}`, state: "merged", at: new Date(NOW).toISOString(), headSha: HEAD });
  await cached.record([unnamed(11)], async () => undefined);
  assert.equal(cached.asked(), 0);
  await cached.record([unnamed(11), unnamed(12)], async (prUrl) => prUrl.endsWith("/11") ? "remudero-fleet[bot]" : "a-person");
  await cached.record([unnamed(11), unnamed(12)]);
  assert.deepEqual(cached.rows.filter((row) => row.step === "risk_judge.recorded").map((row) => row.pr_number), [12]);
  const blocking = fleet(t, "block", HIGH);
  await blocking.record(closed);
  assert.equal(blocking.asked(), 0, "in block mode the merge already waited for its ruling");

  const fleetPr = fleet(t, "record", HIGH, [{ step: "verdict", verdict: "handed_off", reason: "pr_open_yield", pr_url: URL, task_id: OPEN.taskId }, passed(OPEN)]);
  assert.equal(fleetPr.arm(OPEN).outcome, "risk-refused");
  await fleetPr.sweep();
  assert.deepEqual([fleetPr.merged, fleetPr.steps().includes("risk_judge.escalated")], [[], true]);

  // A stop made while the setting was `block` holds nothing once the setting is `record`.
  const earlier: Row = { step: "risk_judge.decision", action: "escalate", pr_number: N, head_sha: HEAD, handoff: OPENED_OUTSIDE_A_RUN };
  assert.equal(riskJudgmentAtHead([earlier], { prNumber: N, prUrl: URL, headSha: NEXT }, () => "record").state, "not-covered");
  assert.equal(riskJudgmentAtHead([earlier], { prNumber: N, prUrl: URL, headSha: NEXT }, () => "block").state, "unjudged");
  assert.equal(riskJudgmentAtHead([earlier], { prNumber: N, prUrl: URL, headSha: HEAD }, () => "record").state, "not-covered");
  assert.equal(riskJudgmentAtHead([earlier], { prNumber: N, prUrl: URL, headSha: HEAD }, () => "block").state, "unjudged");
});

test("W1-T19157 criterion 6: a stopped pull request that merges is logged once as changed or unchanged", (t: TestContext) => {
  const ledgerPath = join(ownedFixtureDir(t, "outside-run-outcome").dir, "ledger.ndjson");
  const url = (n: number) => `https://github.com/craigoley/remudero/pull/${n}`;
  const stop = (n: number, extra: Row = {}): Row => ({ step: "risk_judge.decision", action: "escalate", handoff: OPENED_OUTSIDE_A_RUN, pr_number: n,
    pr_url: url(n), head_sha: HEAD, ...extra });
  const rows = [stop(1), stop(2), stop(3, { step: "risk_judge.recorded" }), stop(4), stop(5, { action: "proceed" }), stop(6, { handoff: "pr_open_yield" }), stop(7)];
  writeFileSync(ledgerPath, rows.map((row) => `${JSON.stringify({ ts: new Date(NOW).toISOString(), run_id: "R", task_id: "SWEEP", ...row })}\n`).join(""));
  const refs = new Map([[1, HEAD], [2, NEXT], [3, HEAD], [5, HEAD], [6, HEAD]].map(([n, headRefOid]) =>
    [url(n as number), { number: n as number, url: url(n as number), state: "MERGED", headRefOid: headRefOid as string }]));
  refs.set(url(7), { number: 7, url: url(7), state: "CLOSED", headRefOid: HEAD });
  const outcomes = () => readLedgerLines(ledgerPath).filter((row) => row.step === "risk_judge.stop_outcome").map((row) => [row.pr_number, row.outcome]);
  const reconcile = (dryRun = false) => runPrTerminalReconcile((prUrl) => closedPrFromRef(refs.get(prUrl) ?? null), { ledgerPath, runId: "SWEEP-19157", dryRun });
  reconcile(true);
  assert.deepEqual(outcomes(), [], "a dry run writes nothing");
  reconcile();
  assert.deepEqual(outcomes(), [[1, "unchanged"], [2, "changed"], [3, "unchanged"]], "open, closed, let go and fleet pull requests have no outcome");
  refs.set(url(4), { number: 4, url: url(4), state: "MERGED", headRefOid: NEXT });
  reconcile();
  assert.deepEqual(outcomes().slice(3), [[4, "changed"]], "a later merge is added, an earlier one is not repeated");

  // Stops of pull requests that stay open outlive a rotation past the newest rows of their steps; a settled or closed one does not.
  const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
  const old = [stop(8), stop(9, { step: "risk_judge.recorded" })].map((row) => ({ ts: at(0), run_id: "R", task_id: "SWEEP", ...row }));
  const late = Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 50 }, (_, i) => ["risk_judge.decision", "risk_judge.recorded"].map((step): Row =>
    ({ ts: at(1 + i), run_id: "R", task_id: "SWEEP", step, action: "proceed", pr_number: 100 + i, pr_url: url(100 + i), head_sha: HEAD, handoff: OPENED_OUTSIDE_A_RUN }))).flat();
  appendFileSync(ledgerPath, [...old, ...late].map((row) => `${JSON.stringify(row)}\n`).join(""));
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 60_000, now: () => new Date(NOW + 26 * 3_600_000) }).rotated, true);
  const kept = readLedgerLines(ledgerPath).filter((row) => row.action === "escalate").map((row) => row.pr_number);
  assert.deepEqual(kept, [8, 9], "3 is settled and older than the records' own window (W1-T20045), as the settled rows of the other step went");
  for (const n of [8, 9]) refs.set(url(n), { number: n, url: url(n), state: "MERGED", headRefOid: HEAD });
  reconcile();
  assert.deepEqual(outcomes().slice(-2), [[8, "unchanged"], [9, "unchanged"]]);
});

test("W1-T19157: a plan or feedback pull request the fleet App opened merges as before, with no ruling", async (t: TestContext) => {
  const self = () => ({ owner: "craigoley", repo: "remudero" });
  assert.equal(outsideRunMode(URL, "remudero-fleet[bot]", self, () => "block"), undefined);
  // GitHub's own author decides, never a branch name; one that was not read is not taken for the App.
  for (const other of ["a-person", "remudero-fleet", "dependabot[bot]", undefined]) assert.equal(outsideRunMode(URL, other, self, () => "block"), "block");
  const blocks = (prUrl: string, login: string | undefined) => outsideRunMode(prUrl, login, self, () => "block");
  const read = (login: string) => readOutsideRunModeAsync(URL, async () => ({ user: { login }, head: { sha: HEAD } }), blocks);
  assert.deepEqual([await read("remudero-fleet[bot]"), await read("a-person")], [undefined, "block"]);
  assert.equal(await readOutsideRunModeAsync("https://github.com/someone/else/pull/7", async () => ({ user: { login: "a-person" }, head: { ref: "a-branch", sha: HEAD } }), blocks), undefined);
  assert.equal(await readOutsideRunModeAsync(URL, async () => ({ user: { login: "a-person" }, head: { ref: "a-branch", sha: HEAD } }), () => "record"), "record");
  t.mock.method(console, "error", () => {});
  assert.equal(await readOutsideRunModeAsync(URL, async () => { throw new Error("HTTP 502"); }, blocks), "block");
  assert.equal(await readPrAuthorAsync(URL, async () => ({ user: { login: "a-person" }, head: { sha: HEAD } })), "a-person");
  assert.equal(await readPrAuthorAsync(URL, async () => { throw new Error("HTTP 502"); }), undefined);
  assert.deepEqual(closedPrFacts([{ number: N, url: URL, state: "MERGED", headRefOid: HEAD, authorLogin: "a-person", headRefName: "run-W1-T19157-1", body: "" }], new Map(), new Set()),
    [{ prUrl: URL, prNumber: N, state: "merged", headSha: HEAD, authorLogin: "a-person", taskId: "W1-T19157" }]);
});

test("W1-T19157 criterion 7: invariant:other-repositories-merge-as-before — the judge is not asked there about a pull request no run handed off", async (t: TestContext) => {
  const self = () => ({ owner: "craigoley", repo: "remudero" });
  for (const other of ["https://github.com/craigoley/remudero-site/pull/7", "https://github.com/someone/remudero/pull/7", "not a pull request"]) {
    assert.equal(outsideRunMode(other, "a-person", self, () => "block"), undefined);
  }
  const f = fleet(t, undefined, HIGH);
  assert.equal(f.arm(OPEN).outcome, "armed");
  f.merged.length = 0;
  await f.sweep();
  assert.deepEqual([f.asked(), f.merged], [0, [HEAD]]);
});

test("the setting is read from the checkout's own policy file, again after it changes", (t: TestContext) => {
  const policy = readFileSync(join(REPO_ROOT, "plan", "policy.yaml"), "utf8");
  assert.match(policy, /\n {2}pullRequestsOutsideRuns:\n {4}value: "record"\n/);
  const path = join(ownedFixtureDir(t, "outside-run-policy").dir, "policy.yaml");
  writeFileSync(path, policy);
  assert.equal(policyModeOf(path), "record");
  writeFileSync(path, policy.replace(/(pullRequestsOutsideRuns:\n {4}value: )"record"/, '$1"block"'));
  utimesSync(path, new Date(NOW), new Date(NOW + 5_000));
  assert.equal(policyModeOf(path), "block");
});
