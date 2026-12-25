/** A trial with `"reviews": true` has both its models review the heads the live reviewer judged, and adopts a model only if it reviews no worse. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { evaluateModelTrial, modelTrialPublication, modelTrialResultPath, MODEL_TRIAL_RESULT_STEP, parseModelTrials, recordModelTrialResults,
  type ModelTrial } from "#src/lib/model-trial.js";
import { MODEL_TRIAL_REVIEW_STEP, scoreTrialReviews } from "#src/lib/model-trial-reviews.js";
import { liveReviewPairHook, pairTrialReviews, postedReviewsOfLastDay, reviewingTrials, reviewTrialHook, TRIAL_HEAD_SHARES, trialReviewOrder, trialReviewsHead,
  type ReviewTrialPorts } from "#src/lib/review-trial-pairs.js";
import { recordChildAdmissionReading, resetPrecedenceReadings } from "#src/lib/review-precedence.js";
import { REVIEW_SHADOW_HEAD_MOVED_STEP, shadowReviewOutcome, type ShadowReviewOutcome } from "#src/lib/review-shadow-pairs.js";
import { REVIEWER_SHADOW_STEP_PREFIX, REVIEWER_SHADOW_VERDICT_STEP } from "#src/lib/reviewer-health.js";
import { VERDICT_OUTCOME_STEP } from "#src/lib/verdict-calibration.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";

type Row = Record<string, unknown>;
const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "balanced", reviews: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2026-04-11" },
};
const HOUR = 3_600_000;
const START = Date.parse("2026-03-01T00:00:00.000Z");
const NOW = START + 20 * 24 * HOUR;
const iso = (hours: number): string => new Date(START + hours * HOUR).toISOString();
const sha = (n: number): string => n.toString(16).padStart(40, "0");
const pull = (n: number): string => `https://github.com/acme/remudero/pull/${n}`;
const criteria = (...met: boolean[]) => met.map((value, i) => ({ claim: `claim ${i + 1}`, met: value }));

const posted = (n: number, head: string, met: boolean[], hours = 1): Row => ({
  ts: iso(hours), step: "review.posted", pr_url: pull(n), head_sha: head, state: met.every(Boolean) ? "success" : "failure",
  evaluator_provenance: { provider: "codex", requestedModel: "gpt-live" }, decision_verdict: { criteria: criteria(...met) } });
const verdictOf = (met: boolean[] | null) => (met === null ? { verdict: null, criteria: null, cost_usd: null }
  : { verdict: met.every(Boolean) ? "PASS" : "FAIL", criteria: criteria(...met), cost_usd: 0.1 });
const pairRow = (n: number, live: boolean[], baseline: boolean[] | null, candidate: boolean[] | null, over: Row = {}): Row => ({
  ts: iso(2), step: MODEL_TRIAL_REVIEW_STEP, trial_id: TRIAL.id, outcome: "paired", started_at: iso(1.5), pr_url: pull(n), head_sha: sha(n),
  live: verdictOf(live), arms: { baseline: verdictOf(baseline), candidate: verdictOf(candidate) }, ...over });

/** A head the live review failed on claim 2, which a later head then met. */
const defect = (n: number, baseline: boolean[] | null, candidate: boolean[] | null): Row[] =>
  [posted(n, sha(n), [true, false]), pairRow(n, [true, false], baseline, candidate), posted(n, sha(n + 500_000), [true, true], 5)];
/** A head that passed and merged. */
const cleanHead = (n: number, baseline: boolean[] | null, candidate: boolean[] | null): Row[] =>
  [posted(n, sha(n), [true, true]), pairRow(n, [true, true], baseline, candidate), { ts: iso(6), step: "verdict.merged", pr_url: pull(n), task_id: `W1-T${n}` }];

const score = (rows: Row[], nowMs = NOW) => scoreTrialReviews(rows, TRIAL.id, 48, nowMs);
const tally = ({ bothRight, onlyBaseline, onlyCandidate, neither }: ReturnType<typeof score>["detection"]) => [bothRight, onlyBaseline, onlyCandidate, neither];

test("a confirmed defect scores each model on the criterion a later head fixed", () => {
  const { detection, cleanPass } = score([
    ...defect(1, [true, false], [true, false]), ...defect(2, [true, false], [true, true]), ...defect(3, [true, true], [true, false]),
    ...defect(4, [false, true], [true, true]), // the baseline failed a criterion nobody confirmed: it missed the real defect
    ...defect(5, null, [true, false]), ...defect(6, null, null)]);
  assert.deepEqual(tally(detection), [1, 1, 2, 1]);
  assert.deepEqual(detection.noVerdict, { baseline: 1, candidate: 0 }, "no verdict is a miss, and a head neither judged is not scored");
  assert.deepEqual(detection.costReviews, { baseline: 4, candidate: 5 });
  assert.deepEqual(tally(cleanPass), [0, 0, 0, 0]);
});

test("a clean merged head scores a model that fails it as wrong, once its horizon has passed", () => {
  const rows = [...cleanHead(1, [true, true], [true, true]), ...cleanHead(2, [true, true], [true, false]), ...cleanHead(3, [false, true], [true, true])];
  assert.deepEqual(tally(score(rows).cleanPass), [1, 1, 1, 0]);
  assert.deepEqual(tally(score(rows, START + 40 * HOUR).cleanPass), [0, 0, 0, 0], "inside the horizon nothing is known");
  const outcome = (n: number, kind: string): Row => ({ ts: iso(20), step: VERDICT_OUTCOME_STEP, head_sha: sha(n), outcome: kind });
  const marked = score([...rows, outcome(1, "followup_fixed"), outcome(2, "reverted")]);
  assert.deepEqual(tally(marked.cleanPass), [0, 0, 1, 0], "a head fixed or reverted later was not clean");
  assert.deepEqual(tally(marked.detection), [0, 0, 1, 0], "and a revert proves a defect that only the failing model saw");
});

test("an undecided head, another trial's pair and a head's second pair are not scored", () => {
  const open = [posted(1, sha(1), [true, false]), pairRow(1, [true, false], [true, false], [true, true])];
  const movedOn = [...cleanHead(2, [true, true], [true, true]), posted(2, sha(700), [true, true], 4)];
  const twice = [...defect(3, [true, false], [true, true]), pairRow(3, [true, false], [true, true], [true, false], { ts: iso(3) })];
  const other = defect(4, [true, false], [true, false]).map((row) => (row.step === MODEL_TRIAL_REVIEW_STEP ? { ...row, trial_id: "another" } : row));
  const skipped = { ...pairRow(5, [true, false], null, null), outcome: "skipped" };
  const { detection, cleanPass } = score([...open, ...movedOn, ...twice, ...other, skipped]);
  assert.deepEqual([tally(detection), tally(cleanPass)], [[0, 1, 0, 0], [0, 0, 0, 0]]);
});

/** An arm as the pairing logs it when the real reader finds `rows` under the review's attempt id. */
const armFrom = (n: number, live: boolean[], rows: Row[], exit: { code: number | undefined; failure?: string }): Row => {
  const { verdict, criteria: judged, costUsd, reason } = shadowReviewOutcome({ headSha: sha(n), criteria: criteria(...live) },
    { provider: "claude", model: "claude-new" }, rows, exit);
  return { verdict, criteria: judged, cost_usd: costUsd, reason };
};
const movedRow = (judged: boolean): Row => ({ step: `${REVIEWER_SHADOW_STEP_PREFIX}${REVIEW_SHADOW_HEAD_MOVED_STEP}`, current_head_sha: sha(9_999), judged });
const moved = (n: number): Row => armFrom(n, [true, false], [movedRow(false)], { code: 0 });
const failed = (n: number): Row => armFrom(n, [true, false], [], { code: 1, failure: "the reviewer crashed" });
/** A confirmed defect, with one arm as the reader left it. */
const defectWith = (n: number, arm: "baseline" | "candidate", left: Row): Row[] => defect(n, [true, false], [true, false]).map((row) =>
  (row.step === MODEL_TRIAL_REVIEW_STEP ? { ...row, arms: { ...(row.arms as Row), [arm]: left } } : row));

test("a pair one of whose models was never asked leaves the score, whichever model it was, and is counted for that model", () => {
  const both = defect(4, null, null).map((row) => (row.step === MODEL_TRIAL_REVIEW_STEP ? { ...row, arms: { baseline: moved(4), candidate: moved(4) } } : row));
  const { detection } = score([...defect(1, [true, false], [true, false]), ...defectWith(2, "candidate", moved(2)), ...defectWith(3, "baseline", moved(3)), ...both]);
  assert.deepEqual(tally(detection), [1, 0, 0, 0]);
  assert.deepEqual(detection.notAsked, { baseline: 2, candidate: 2 });
  assert.deepEqual([detection.noVerdict, detection.costReviews], [{ baseline: 0, candidate: 0 }, { baseline: 1, candidate: 1 }]);
});

test("a review of a pull request whose criteria had changed leaves the score too", () => {
  const verdictRow = { step: `${REVIEWER_SHADOW_STEP_PREFIX}${REVIEWER_SHADOW_VERDICT_STEP}`, head_sha: sha(1), state: "success", reviewer_outcome: "success",
    criteria: [{ claim: "another claim", met: true }] };
  const reviewer = { step: `${REVIEWER_SHADOW_STEP_PREFIX}review.reviewer`, provider: "claude", model: "claude-new" };
  const changed = armFrom(1, [true, false], [movedRow(true), reviewer, verdictRow], { code: 0 });
  assert.equal(changed.reason, "the pull request's criteria changed after the live review");
  const { detection } = score(defectWith(1, "candidate", changed));
  assert.deepEqual([tally(detection), detection.notAsked], [[0, 0, 0, 0], { baseline: 0, candidate: 1 }]);
});

test("a review that started and then failed still counts as wrong for its model", () => {
  const { detection } = score([...defectWith(1, "candidate", failed(1)), ...defectWith(2, "baseline", failed(2))]);
  assert.deepEqual(tally(detection), [0, 1, 1, 0]);
  assert.deepEqual([detection.noVerdict, detection.notAsked], [{ baseline: 1, candidate: 1 }, { baseline: 0, candidate: 0 }]);
});

/** `n` builds an arm, equal and cheap, so that only the reviews can decide. */
function equalBuilds(n: number): Row[] {
  return (["baseline", "candidate"] as const).flatMap((arm, a) => Array.from({ length: n }, (_, i) => {
    const id = `W1-T${900_000 + a * 10_000 + i}`;
    return [{ ts: iso(1), step: "worker.assignment", task_id: id, worker_assignment: { id: `a-${id}`, routing: { model_trial: { id: TRIAL.id, arm, stage: "safety", drawn: true } } } },
      { ts: iso(2), step: "worker.attempt", task_id: id, selection_assignment_id: `a-${id}`, served_model: TRIAL.arms[arm].modelId, notional_cost_usd: 1 },
      { ts: iso(3), step: "verdict.merged", task_id: id, pr_url: `https://x/${id}` }];
  })).flat();
}
const many = (from: number, n: number, make: (id: number, i: number) => Row[]): Row[] => Array.from({ length: n }, (_, i) => make(from + i, i)).flat();
const goodReviews = [...many(1000, 300, (id) => defect(id, [true, false], [true, false])), ...many(2000, 300, (id) => cleanHead(id, [true, true], [true, true]))];

test("a reviewing trial's candidate leads and wins only when it also reviews no worse", () => {
  const builds = equalBuilds(400);
  const buildsOnly = evaluateModelTrial(builds, { ...TRIAL, reviews: false }, NOW);
  assert.deepEqual([buildsOnly.winner, buildsOnly.reviews], ["candidate", null], "the control: builds alone would adopt it");
  const unreviewed = evaluateModelTrial(builds, TRIAL, NOW);
  assert.deepEqual([unreviewed.status, unreviewed.stage, unreviewed.default_arm, unreviewed.no_worse], ["running", "safety", "baseline", null]);
  const both = evaluateModelTrial([...builds, ...goodReviews], TRIAL, NOW);
  assert.deepEqual([both.status, both.winner, both.no_worse], ["concluded", "candidate", true]);
  const held = (rows: Row[]) => { const r = evaluateModelTrial(rows, TRIAL, NOW, "holdout"); return [r.stage, r.default_arm]; };
  assert.deepEqual([held([...builds, ...goodReviews]), held(builds)], [["holdout", "candidate"], ["safety", "baseline"]], "a holdout reached earlier does not stand in for the reviews");
  const blind = evaluateModelTrial([...builds, ...many(1000, 300, (id, i) => defect(id, [true, false], [true, i % 3 !== 0])),
    ...many(2000, 300, (id) => cleanHead(id, [true, true], [true, true]))], TRIAL, NOW);
  assert.equal(blind.reviews!.detection.difference!.estimate < 0, true);
  assert.deepEqual([blind.status, blind.winner, blind.default_arm], ["stopped-harm", "baseline", "baseline"], "a model that misses real defects is taken off builds too");
  const strict = evaluateModelTrial([...builds, ...many(1000, 40, (id) => defect(id, [true, false], [true, false])),
    ...many(2000, 40, (id, i) => cleanHead(id, [true, true], [i % 10 !== 0, true]))], TRIAL, NOW);
  assert.deepEqual([strict.status, strict.default_arm], ["running", "baseline"], "failing a tenth of clean heads keeps it out of the lead");
});

test("the published reviews are paired counts of heads each model judged right", () => {
  const result = evaluateModelTrial([...equalBuilds(400), ...goodReviews], TRIAL, NOW);
  const shown = modelTrialPublication([{ ts: new Date(NOW).toISOString(), step: MODEL_TRIAL_RESULT_STEP, ...result }], TRIAL, NOW);
  assert.deepEqual(shown.comparisons.map(({ role, kind }) => [role, kind]),
    [["worker", "concurrent-ab"], ["reviewer-detection", "judge-replay"], ["reviewer-false-fail", "judge-replay"]]);
  const [, detection] = shown.comparisons;
  assert.deepEqual(detection!.paired, { bothRight: 300, onlyBaseline: 0, onlyCandidate: 0, neither: 0 });
  assert.deepEqual([detection!.arms.candidate.settled, detection!.arms.candidate.successes, detection!.decision?.noWorse], [300, 300, true]);
  assert.doesNotMatch(JSON.stringify(shown), /acme|pull|claim/);
  const empty = modelTrialPublication([], TRIAL, START + HOUR);
  assert.deepEqual([empty.comparisons.length, empty.comparisons[1]!.arms.baseline.costUsd, empty.comparisons[1]!.decision], [3, null, null]);
});

test("a registration may name reviews only as a boolean, with arms that name no effort", () => {
  const registered = (over: object) => () => parseModelTrials(JSON.stringify({ trials: [{ ...TRIAL, ...over }] }));
  assert.deepEqual(registered({})(), [TRIAL]);
  assert.throws(registered({ reviews: "yes" }), /invalid reviews/);
  assert.throws(registered({ arms: { ...TRIAL.arms, candidate: { modelId: "claude-new", effort: "low" } } }), /arms may name none/);
});

const capacity = (usedPercent: number): ProviderCapacity => ({ provider: "claude", readable: true, windows: [{ name: "weekly", usedPercent }] });

function ports(rows: Row[], over: Partial<ReviewTrialPorts> = {}) {
  const runs: string[] = [];
  const logged: Row[] = [];
  const given: ReviewTrialPorts = {
    postedReviews: async () => rows, capacity: async () => capacity(10), reservePercent: 5, trials: () => [TRIAL],
    runShadow: async (live, model, attemptId): Promise<ShadowReviewOutcome> => {
      runs.push(`${live.headSha} ${model.provider}:${model.model}`);
      assert.match(attemptId, /^review-PR[1-9]\d*-/);
      return { verdict: "FAIL", criteria: criteria(true, false), costUsd: 0.2 };
    },
    log: (row) => logged.push(row), clock: fixedClock(NOW), ...over };
  return { given, runs, logged };
}
const target = (n: number) => ({ prUrl: pull(n), headSha: sha(n) });
/** The first failed heads from `from` on that the trial's draw takes. */
const sampled = (from: number, count: number): number[] =>
  Array.from({ length: 1000 }, (_, i) => from + i).filter((n) => trialReviewsHead(TRIAL.id, { verdict: "FAIL", ...target(n) })).slice(0, count);

test("each sampled head is reviewed once by both models, in the head's own order", async () => {
  const [n] = sampled(1000, 1) as [number];
  const { given, runs, logged } = ports([posted(n, sha(n), [true, false])]);
  assert.equal(await pairTrialReviews(target(n), given), 1);
  const order = trialReviewOrder(TRIAL.id, sha(n));
  assert.deepEqual(runs, order.map((arm) => `${sha(n)} claude:${TRIAL.arms[arm].modelId}`));
  assert.equal(await pairTrialReviews(target(n), given), 0, "one pair a head");
  assert.deepEqual([logged.length, logged[0]!.outcome, logged[0]!.trial_id, logged[0]!.share], [1, "paired", TRIAL.id, TRIAL_HEAD_SHARES.FAIL]);
  const orders = Array.from({ length: 400 }, (_, i) => trialReviewOrder(TRIAL.id, sha(i))[0]);
  assert.ok(Math.abs(orders.filter((arm) => arm === "baseline").length / 400 - 0.5) < 0.08);
  // What the pass writes is what the scorer reads.
  const fixed = posted(n, sha(999), [true, true], 24 * 20 + 1);
  assert.deepEqual(tally(score([posted(n, sha(n), [true, false]), { ...logged[0]!, ts: new Date(NOW).toISOString() }, fixed], NOW + 2 * HOUR).detection), [1, 0, 0, 0]);
});

test("a small fixed random share of failed and of passed heads is reviewed", () => {
  for (const verdict of ["FAIL", "PASS"] as const) {
    const taken = Array.from({ length: 8000 }, (_, i) => trialReviewsHead(TRIAL.id, { verdict, ...target(i) })).filter(Boolean).length / 8000;
    assert.ok(Math.abs(taken - TRIAL_HEAD_SHARES[verdict]) < 0.012, `${verdict} share ${taken}`);
  }
});

test("no headroom, no live review, no trial and an unnumbered pull request start no review", async () => {
  const [a, b, c, absent] = sampled(2000, 4) as [number, number, number, number];
  const rows = [posted(a, sha(a), [false]), posted(b, sha(b), [false]), posted(c, sha(c), [false])];
  for (const [n, read] of [[a, async () => capacity(97)], [b, async () => undefined]] as const) {
    const { given, runs, logged } = ports(rows, { capacity: read });
    assert.equal(await pairTrialReviews(target(n), given), 0);
    assert.deepEqual([runs.length, logged[0]!.outcome], [0, "skipped"]);
    assert.match(String(logged[0]!.reason), n === a ? /headroom/ : /could not be read/);
  }
  const none = ports(rows, { trials: () => [] });
  assert.equal(await pairTrialReviews(target(c), none.given), 0);
  const { given, runs, logged } = ports(rows);
  assert.equal(await pairTrialReviews(target(absent), given), 0, "no live review at the head");
  assert.equal(await pairTrialReviews({ prUrl: "https://github.com/acme/remudero", headSha: sha(c) }, given), 0);
  assert.deepEqual([runs.length, logged.length], [0, 0]);
});

test("a review that throws is a null verdict with its reason, and the other model still reviews", async () => {
  const [n] = sampled(3000, 1) as [number];
  const { given, logged } = ports([posted(n, sha(n), [false])]);
  const run = given.runShadow;
  given.runShadow = async (live, model, id) => { if (model.model === "claude-new") throw new Error("spawn refused"); return run(live, model, id); };
  await pairTrialReviews(target(n), given);
  const arms = logged[0]!.arms as Record<string, Row>;
  assert.deepEqual([arms.candidate!.verdict, arms.baseline!.verdict], [null, "FAIL"]);
  assert.match(String(arms.candidate!.reason), /spawn refused/);
});

test("the lane's hook reviews one head at a time and records a read that fails", async () => {
  const [a, b] = sampled(4000, 2) as [number, number];
  const rows = [posted(a, sha(a), [false]), posted(b, sha(b), [false])];
  let running = 0, most = 0;
  const { given, logged } = ports(rows);
  given.runShadow = async () => {
    most = Math.max(most, running += 1);
    await new Promise((resolve) => setImmediate(resolve));
    running -= 1;
    return { verdict: "PASS", criteria: criteria(true), costUsd: null };
  };
  const settled = new Promise<void>((resolve) => { const log = given.log; given.log = (row) => { log(row); if (logged.length === 3) resolve(); }; });
  const hook = reviewTrialHook(given);
  hook(target(a));
  reviewTrialHook({ ...given, postedReviews: async () => { throw new Error("union incomplete"); } })(target(43));
  hook(target(b));
  await settled;
  assert.equal(most, 1);
  assert.deepEqual(logged.map((row) => row.outcome), ["paired", "unread", "paired"]);
  assert.equal(logged[1]!.reason, "union incomplete");
});

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-trial-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state", "model-trials"), { recursive: true });
  return root;
}

test("a trial reviews from its start to its decision, and only when its record says so", (t) => {
  const stateDir = join(scratch(t), "state");
  const ids = (today: string, trials: ModelTrial[] = [TRIAL]) => reviewingTrials("remudero", stateDir, today, trials).map(({ id }) => id);
  assert.deepEqual([ids("2026-02-28"), ids("2026-03-01"), ids("2026-04-11"), ids("2026-04-12")], [[], [TRIAL.id], [TRIAL.id], []]);
  assert.deepEqual(ids("2026-03-05", [{ ...TRIAL, reviews: false }]), []);
  assert.deepEqual(ids("2026-03-05", [{ ...TRIAL, closed: true }]), []);
  for (const [status, expected] of [["running", [TRIAL.id]], ["concluded", []]] as const) {
    writeFileSync(modelTrialResultPath(stateDir, TRIAL.id), JSON.stringify({ status, stage: "holdout" }));
    assert.deepEqual(ids("2026-03-05"), expected);
  }
});

test("the daily result reads the review rows of a reviewing trial", async (t) => {
  const stateDir = join(scratch(t), "state");
  writeFileSync(join(stateDir, "ledger.ndjson"), [...equalBuilds(30), ...many(1000, 30, (id) => defect(id, [true, false], [true, false]))]
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts))).map((row) => JSON.stringify(row)).join("\n") + "\n");
  const [result] = await recordModelTrialResults({ stateDir, nowMs: NOW, trials: [TRIAL] });
  assert.equal(result!.reviews!.detection.bothRight, 30);
});

test("the review being paired is found in the last day's rows, and a ledger that cannot be read is an error, not an empty day", async (t) => {
  const stateDir = join(scratch(t), "state");
  const ledger = join(stateDir, "ledger.ndjson");
  writeFileSync(ledger, [posted(61, sha(61), [true]), posted(62, sha(62), [true], 40)].map((row) => `${JSON.stringify(row)}\n`).join(""));
  const found = await postedReviewsOfLastDay(stateDir, Date.parse(iso(41)));
  assert.deepEqual(found.map((row) => row.head_sha), [sha(62)]);
  rmSync(ledger);
  mkdirSync(ledger);
  await assert.rejects(postedReviewsOfLastDay(stateDir, Date.parse(iso(41))), /posted reviews could not be read/);
});

test("the live hook is built from the lane's own wiring and starts nothing for a head with no live review", async (t) => {
  const root = scratch(t);
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  let reviews = 0;
  await withLiveWritesAllowed(async () => {
    liveReviewPairHook({ config: { root } as never, ledgerPath, owner: "acme", repo: "remudero", runId: "lane", reviewCommand: async () => { reviews += 1; return 0; } })(target(51));
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  assert.equal(reviews, 0);
  assert.equal(dirname(ledgerPath), join(root, "state"));
});

// W1-T18806 — MEASURED 2026-12-24 23:28Z: a comparison review of one pull request started while another had been green for an
// hour without its first review, and it stood in the host's memory line beside a real review.

const MINUTE = 60_000;
const DAY = START + 4 * 24 * HOUR;
const firstSampled = (from: number): number => sampled(from, 1)[0]!;

/** A pair on a clock that moves a minute at each look. `waits` names the minutes at which pull request 7 is green and unreviewed. */
function waitingPair(t: TestContext, n: number, waits: (minute: number) => boolean, over: Partial<ReviewTrialPorts> = {}) {
  let nowMs = DAY;
  const events: string[] = [];
  const minute = () => (nowMs - DAY) / MINUTE;
  const read = () => recordChildAdmissionReading(nowMs, [], !waits(minute()) ? [] :
    [{ prNumber: 7, headSha: "h7", checksState: "green", checksGreenSince: new Date(DAY - MINUTE).toISOString() }]);
  resetPrecedenceReadings();
  t.after(resetPrecedenceReadings);
  read();
  const { given, logged } = ports([posted(n, sha(n), [false])], {
    capacity: async () => { events.push(`${minute()} capacity`); return capacity(10); },
    runShadow: async (_live, model) => {
      events.push(`${minute()} ${model.model}`);
      nowMs += 5 * MINUTE;
      read();
      return { verdict: "FAIL", criteria: criteria(false), costUsd: 0.2 };
    },
    clock: { ...fixedClock(DAY), now: () => nowMs, iso: () => new Date(nowMs).toISOString() },
    pause: async () => { nowMs += MINUTE; read(); }, ...over });
  return { pair: () => pairTrialReviews(target(n), given), events, logged };
}

test("W1-T18806 criterion 1: each of the trial's two reviews waits while another green pull request waits", async (t) => {
  const n = firstSampled(5000);
  const [first, second] = trialReviewOrder(TRIAL.id, sha(n)).map((arm) => TRIAL.arms[arm].modelId);
  // Pull request 7 waits for the first three minutes, and again from minute 6 to 10, while the first review runs.
  const f = waitingPair(t, n, (m) => m < 3 || (m >= 6 && m < 10));
  assert.equal(await f.pair(), 1);
  assert.deepEqual(f.events, ["3 capacity", `3 ${first}`, `10 ${second}`]);

  const free = waitingPair(t, firstSampled(n + 1), () => false);
  assert.equal(await free.pair(), 1);
  assert.deepEqual(free.events.map((event) => event.split(" ")[0]), ["0", "0", "5"], "with none waiting nothing is put off");
  assert.deepEqual(free.logged.map((row) => [row.outcome, row.waited_ms]), [["paired", 0]]);
});

test("W1-T18806 criterion 2: invariant:no-half-pair - a pair that waits says so once and is paired only after both reviews", async (t) => {
  const f = waitingPair(t, firstSampled(6000), (m) => m < 3 || (m >= 6 && m < 10));
  await f.pair();
  assert.deepEqual(f.logged.map((row) => row.outcome), ["waiting", "paired"]);
  assert.match(String(f.logged[0]!.reason), /1 green pull request\(s\) wait for a review/);
  assert.equal(f.logged[1]!.waited_ms, 5 * MINUTE);
  assert.deepEqual(Object.keys(f.logged[1]!.arms as object).sort(), ["baseline", "candidate"]);

  // A pair that still waits for its second review when the process ends has written no paired row.
  const lost = waitingPair(t, firstSampled(7000), (m) => m >= 5, { pause: async () => { throw new Error("the process ends"); } });
  await assert.rejects(lost.pair(), /the process ends/);
  assert.deepEqual(lost.logged.map((row) => row.outcome), ["waiting"]);

  const full = waitingPair(t, firstSampled(8000), (m) => m < 2, { capacity: async () => undefined });
  assert.equal(await full.pair(), 0);
  assert.deepEqual(full.logged.map((row) => [row.outcome, row.waited_ms]), [["waiting", undefined], ["skipped", 2 * MINUTE]]);
});

test("W1-T18806 criterion 3: only core starts a trial's reviews", async (t) => {
  const today = new Date().toISOString();
  const running = { ...TRIAL, startedOn: today.slice(0, 10), decision: { ...TRIAL.decision, stopOn: "2999-01-01" } };
  // The day's posted reviews cannot be read, so a daemon that takes part in the trial says so, and one that does not says nothing.
  const outcomes = async (repo: string): Promise<unknown[]> => {
    const root = scratch(t);
    const ledgerPath = join(root, "state", "ledger.ndjson");
    mkdirSync(join(root, "state", `ledger.${today.replace(/[:.]/g, "-")}.ndjson`));
    writeFileSync(ledgerPath, "");
    const rows = () => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
    return await withLiveWritesAllowed(async () => {
      liveReviewPairHook({ config: { root } as never, ledgerPath, owner: "acme", repo, runId: "lane", reviewCommand: async () => 0 }, [running])(
        { prUrl: `https://github.com/acme/${repo}/pull/77`, headSha: sha(77) });
      // The other comparison writes its own unread row on both, so the wait ends once that one is there.
      for (let n = 0; n < 200 && !rows().some((row) => row.step === "review.shadow_pair"); n++) await new Promise((done) => setTimeout(done, 10));
      await new Promise((done) => setTimeout(done, 50));
      return rows().filter((row) => row.step === MODEL_TRIAL_REVIEW_STEP).map((row) => row.outcome);
    });
  };
  assert.deepEqual(await outcomes("remudero"), ["unread"]);
  assert.deepEqual(await outcomes("a-product"), []);
});
