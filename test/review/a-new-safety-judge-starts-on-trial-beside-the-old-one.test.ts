import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { captureSettledRiskInput, riskExamStore, updateRiskCases } from "#src/lib/judge-replay-settled-corpus.js";
import { runDigestCadenceReport } from "#src/lib/digest.js";
import { riskStopFindings } from "#src/lib/ledger-carry.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { emptyExamState, promptWithLesson, withoutLesson, type ExamState, type JudgeSetup, type LearnedJudge } from "#src/lib/risk-judge-exam.js";
import { examineRiskJudge, learnedJudgeForHead, type RiskExamHost } from "#src/lib/risk-judge-exam-run.js";
import {
  judgeBasis, learnedJudgeInForce, reviewLearnedJudge, ruleWithLearnedJudge, TRIAL_MIN_LABELS, TRIAL_MIN_PAIRS, withoutLearnedJudge, type Ruled,
} from "#src/lib/risk-judge-trial.js";
import {
  boundRiskJudgeDiff, buildRiskJudgePrompt, DEFAULT_RISK_POLICY, parseRiskPolicy, planRiskJudgeAction, readRiskPolicy, resolveRiskJudgeRoleMount,
  riskJudgeSpendCollector, runRiskJudge, type RiskJudgeVerdict,
} from "#src/lib/risk-judge.js";
import { riskLearnedWeekLine } from "#src/lib/risk-judge-week.js";
import { policyPath } from "#src/lib/policy.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-26T18:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const ago = (days: number): string => fixedClock(NOW - days * DAY).iso();
const MOUNT = resolveRiskJudgeRoleMount(loadMounts(mountsPath(REPO_ROOT)));
const BASIS = judgeBasis(MOUNT.model, readRiskPolicy(policyPath(REPO_ROOT)));
const LIMIT: JudgeSetup = { limit: 0.6 };
const LESSON: JudgeSetup = { limit: 0.7, lesson: "Reasons first." };

const learned = (over: Partial<LearnedJudge> = {}): LearnedJudge =>
  ({ name: "limit 0.6", round: 3, setup: LIMIT, phase: "trial", since: ago(20), provenAt: ago(1), basis: BASIS, ...over });
const says = (verdict: "low" | "high", confidence = 0.9): RiskJudgeVerdict => ({ verdict, confidence, reasons: ["r"] });
const old = (verdict: RiskJudgeVerdict): Ruled => ({ verdict, action: planRiskJudgeAction(verdict, { confidenceThreshold: 0.7 }) });
const head = (n: number): string => n.toString(16).padStart(8, "0").padEnd(40, "0");
const never = async (): Promise<RiskJudgeVerdict> => { throw new Error("no question was due"); };

test("W1-T19191 criterion 1: on trial a stop of either judge stands", async () => {
  const at = { headSha: head(1), prompt: "P" };
  // The old judge stops at 0.62 and the learned limit would let it go.
  const first = await ruleWithLearnedJudge(learned(), old(says("low", 0.62)), at, never);
  assert.deepEqual([first.action.kind, first.fields.learned_action, first.fields.old_action], ["escalate", "proceed", "escalate"]);

  const asked: string[] = [];
  const ask = (verdict: RiskJudgeVerdict) => async (prompt: string) => { asked.push(prompt); return verdict; };
  const lesson = learned({ setup: LESSON, name: "lesson a" });
  for (const [mine, before, gate] of [["high", "low", "escalate"], ["low", "high", "escalate"], ["low", "low", "proceed"]] as const) {
    assert.equal((await ruleWithLearnedJudge(lesson, old(says(before)), at, ask(says(mine)))).action.kind, gate, `${mine} ${before}`);
  }
  assert.deepEqual([...new Set(asked)], [promptWithLesson("P", LESSON.lesson)]);
  // The reasons that come with a stop are those of the judge that gave it.
  const own = { ...says("high"), reasons: ["mine"] };
  assert.deepEqual((await ruleWithLearnedJudge(lesson, old(says("low")), at, ask(own))).verdict.reasons, ["mine"]);
  assert.deepEqual((await ruleWithLearnedJudge(lesson, old(says("high")), at, ask(own))).verdict.reasons, ["r"]);

  // A second learned judge starts beside the first, whose ruling is the one in force.
  const second = learned({ setup: { limit: 0.55 }, before: learned({ phase: "live" }) });
  assert.equal((await ruleWithLearnedJudge(second, old(says("low", 0.62)), at, never)).action.kind, "proceed");
  assert.equal((await ruleWithLearnedJudge(second, old(says("low", 0.57)), at, never)).action.kind, "escalate");
  // The first one's go-aheads against policy are still held one time in ten.
  assert.equal((await ruleWithLearnedJudge(second, old(says("low", 0.62)), { ...at, headSha: head(10) }, never)).fields.learned_held, true);

  // No answer from the learned judge: the old ruling stands, and the row says so.
  for (const reply of [never, ask({ ...says("high"), availability: "unavailable" })]) {
    const { action, fields } = await ruleWithLearnedJudge(lesson, old(says("low")), at, reply);
    assert.deepEqual([action.kind, typeof fields.learned_unavailable, "learned_action" in fields], ["proceed", "string", false]);
  }
  assert.match(String((await ruleWithLearnedJudge(lesson, old(says("low")), { ...at, prompt: undefined }, never)).fields.learned_unavailable), /prompt/);
});

const ruling = (n: number, mine: string, before: string) =>
  ({ step: "risk_judge.decision", pr_number: n, head_sha: head(n), learned: "limit 0.6", learned_round: 3, learned_action: mine, old_action: before });
const label = (n: number, value: string, by = "main_check") => ({ step: "risk_judge.stop_checked", pr_number: n, head_sha: head(n), label: value, decided_by: by });
/** Stops of the old judge that were looked at, the last of them this many days ago. */
const labelledStops = (count: number, days = 1, value = "false_alarm") =>
  Array.from({ length: count }, (_, i) => [ruling(500 + i, "proceed", "escalate"), { ...label(500 + i, value), ts: ago(days + i) }]).flat();
const pairs = (count: number) => Array.from({ length: count }, (_, i) => ruling(i + 1, "proceed", "proceed"));

test("W1-T19191 criterion 2: a trial with too little evidence ends with the old judge back", () => {
  const review = (days: number, count: number) => reviewLearnedJudge(learned({ since: ago(days) }), [...pairs(count - TRIAL_MIN_LABELS), ...labelledStops(TRIAL_MIN_LABELS)], NOW);
  assert.equal(review(13, 200).result, "stays");
  assert.equal(review(14, TRIAL_MIN_PAIRS).result, "ends-well");
  assert.equal(review(27, TRIAL_MIN_PAIRS - 1).result, "stays");
  const few = review(28, TRIAL_MIN_PAIRS - 1);
  assert.deepEqual([few.result, few.bar], ["goes-back", false]);
  assert.match(few.reason, /too little evidence in four weeks: 19 of 20 changes/);
  // One head ruled on twice is one change, and rows of another round are not this one's.
  assert.equal(reviewLearnedJudge(learned(), [...pairs(5), ...pairs(5), { ...ruling(9, "proceed", "proceed"), learned_round: 2 }], NOW).counts.ruled_by_both, 5);
});

test("W1-T19755 criterion 1: a trial does not end well while its stops get no labels, or got the last one long ago", () => {
  const review = (days: number, stops: ReturnType<typeof labelledStops>) => reviewLearnedJudge(learned({ since: ago(days) }), [...pairs(200), ...stops], NOW);
  for (const [stops, why] of [
    [[], /^0 of 5 stops labelled/], [labelledStops(TRIAL_MIN_LABELS - 1), /^4 of 5 stops labelled/],
    [labelledStops(TRIAL_MIN_LABELS, 4), /no stop labelled in the last three days/],
    // A label on a change that no judge stopped shows nothing about stops.
    [Array.from({ length: 9 }, (_, i) => ({ ...label(i + 1, "false_alarm"), ts: ago(1) })), /^0 of 5/],
  ] as const) {
    const stays = review(14, [...stops] as ReturnType<typeof labelledStops>);
    assert.deepEqual([stays.result, why.test(stays.reason)], ["stays", true], stays.reason);
    // The old judge comes back in the end, and the change may be tried again.
    const back = review(28, [...stops] as ReturnType<typeof labelledStops>);
    assert.deepEqual([back.result, back.bar], ["goes-back", false]);
    assert.match(back.reason, /^too little evidence in four weeks/);
  }
  // A label that could settle nothing still shows that somebody looked.
  const good = review(14, labelledStops(TRIAL_MIN_LABELS, 3, "unproven"));
  assert.deepEqual([good.result, good.counts.stops_labelled], ["ends-well", TRIAL_MIN_LABELS]);
  assert.match(good.reason, /205 changes ruled on by both, 5 stops labelled/);
});

test("W1-T19755 criterion 2: a trial does not end well before the known faults were asked again", () => {
  const review = (provenAt: string) => reviewLearnedJudge(learned({ since: ago(20), provenAt }), [...pairs(200), ...labelledStops(9)], NOW);
  assert.deepEqual([review(ago(20)).result, review(ago(20)).reason], ["stays", "the known faults not asked again since it began"]);
  assert.equal(review(ago(13)).result, "ends-well");
});

test("W1-T19191 criterion 3: after the trial one in ten go-aheads is still held by the old judge's stop", async () => {
  const live = learned({ phase: "live" });
  const kinds = await Promise.all(Array.from({ length: 100 }, (_, i) => ruleWithLearnedJudge(live, old(says("low", 0.62)), { headSha: head(i), prompt: "P" }, never)));
  assert.equal(kinds.filter((r) => r.action.kind === "escalate" && r.fields.learned_held === true).length, 10);
  assert.equal(kinds.filter((r) => r.action.kind === "proceed").length, 90);
  assert.match(kinds[1]!.action.reason, /limit 0\.6, learned/);
  // Its own stop stands, and nothing learned takes back a STOP.
  assert.equal((await ruleWithLearnedJudge(live, old(says("low", 0.55)), { headSha: head(1), prompt: "P" }, never)).action.kind, "escalate");
  const stop = await ruleWithLearnedJudge(live, old({ ...says("low", 0.62), gateConsequence: "STOP" }), { headSha: head(1), prompt: "P" }, never);
  assert.deepEqual([stop.action.kind, stop.fields], ["escalate", {}]);
});

test("W1-T19191 criterion 4: a missed confirmed fault or more false alarms brings the old judge back by itself", () => {
  const review = (rows: object[]) => reviewLearnedJudge(learned({ phase: "live" }), rows as Record<string, unknown>[], NOW);
  const missed = review([...pairs(30), ruling(40, "proceed", "escalate"), label(40, "confirmed")]);
  assert.deepEqual([missed.result, missed.bar, missed.counts.confirmed_let_go], ["goes-back", true, 1]);
  // The check against main outranks the second model, in either order.
  for (const labels of [[label(40, "confirmed", "second_opinion"), label(40, "false_alarm")], [label(40, "false_alarm"), label(40, "confirmed", "second_opinion")]]) {
    assert.equal(review([ruling(40, "proceed", "escalate"), ...labels]).result, "stays");
  }
  const extra = (count: number) => Array.from({ length: count }, (_, i) => [ruling(50 + i, "escalate", "proceed"), label(50 + i, "false_alarm")]).flat();
  assert.equal(review(extra(4)).result, "stays");
  assert.match(review(extra(5)).reason, /5 false alarms that the old judge did not/);
  assert.equal(review([...extra(5), ruling(60, "proceed", "escalate"), label(60, "false_alarm")]).result, "stays");

  const state: ExamState = { ...emptyExamState(), rounds: 3, learned: learned({ before: learned({ name: "lesson a", setup: LESSON, phase: "live" }) }) };
  const back = withoutLearnedJudge(state, true, ago(0));
  assert.deepEqual([back.learned?.name, back.learned?.provenAt, back.barredLimit], ["lesson a", ago(0), 0.6]);
  assert.deepEqual([withoutLearnedJudge(back, true, ago(0)).learned, withoutLearnedJudge(back, true, ago(0)).barredLimit], [undefined, 0.6]);
  assert.equal(withoutLearnedJudge({ ...state, learned: learned() }, false, ago(0)).barredLimit, undefined);
});

test("W1-T19191 criterion 3: a good trial ends with the learned judge live, and a later week keeps it", async (t) => {
  const { location, store, run } = host(t, { learned: learned() });
  writeFileSync(join(location.stateDir, "ledger.ndjson"), [...pairs(TRIAL_MIN_PAIRS), ...labelledStops(TRIAL_MIN_LABELS)].map((row) => JSON.stringify({ ts: ago(2), ...row }) + "\n").join(""));
  await run(() => HIGH, 95);
  const { learned: now } = store.readState();
  assert.deepEqual([now?.phase, now?.name, now?.since], ["live", "limit 0.6", ago(20)]);
  await run(() => HIGH, 95);
  assert.equal(store.readState().learned?.phase, "live");
});

/** A checkout's store with one learned judge, 48 healthy changes and one confirmed fault. */
function host(t: TestContext, state: Partial<ExamState>) {
  const root = mkdtempSync(join(tmpdir(), "rmd-risk-trial-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const config = { root } as Config;
  const location = { stateDir: join(root, "state"), repoRoot: REPO_ROOT };
  const rows = Array.from({ length: 49 }, (_, i) => {
    const pr = { pr_number: i + 1, head_sha: head(i + 1), input_digest: captureSettledRiskInput(location, prompt(i === 48 ? "fault" : `healthy-${i}`))! };
    const pr_url = `https://github.com/acme/app/pull/${i + 1}`;
    return i === 48 ? [{ step: "risk_judge.stop_checked", ts: ago(20), pull_request: `acme/app#${i + 1}`, label: "confirmed", decided_by: "main_check", ...pr }]
      : [{ step: "risk_judge.decision", ts: ago(20), pr_url, action: "proceed", ...pr }, { step: "pr.terminal", ts: ago(20), pr_url, pr_number: i + 1, state: "merged", merged_at: ago(20) }];
  }).flat();
  updateRiskCases(location, rows, NOW);
  const store = riskExamStore(location);
  store.writeState({ ...emptyExamState(), rounds: 3, lastRoundAt: ago(1), ...state });
  const read = () => readFileSync(ledgerPathFor(config), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const run = async (reply: (text: string) => string, usedPercent = 10) => {
    await examineRiskJudge(config, REPO_ROOT, fixedClock(NOW), {
      spawn: (async (args) => ({ text: reply(args.prompt), costUsd: 0.001, numTurns: 1 })) as RiskExamHost["spawn"],
      usage: async () => ({ weekly: [{ label: "all models", percentUsed: usedPercent }] }) as unknown as Awaited<ReturnType<RiskExamHost["usage"]>>,
    });
    return existsSync(ledgerPathFor(config)) ? read().at(-1) : undefined;
  };
  return { root, location, store, run };
}

function prompt(name: string): string {
  const patch = ["@@ -10,6 +10,10 @@ export function read(path: string) {", "+  const MAX_READ_BYTES = 4_096;", "+  if (size(file) > MAX_READ_BYTES) {",
    "+    throw new Error(\"too big\");", "+  }", "   return file;"].join("\n");
  const view = { files: [{ path: "src/read.ts", additions: 4, deletions: 0, patch }], truncated: false };
  return buildRiskJudgePrompt({
    change: { description: `Change <${name}>`, files: ["src/read.ts"], changeView: view, diff: boundRiskJudgeDiff(view, 50_000) }, gatesState: {}, planContext: {},
  });
}
const HIGH = "RISK_VERDICT: high\nRISK_CONFIDENCE: 0.9";
const UNSURE = "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.62";

test("W1-T19191 criterion 8: invariant:the-gate-is-not-looser-in-a-trial no change is let go that the old judge stops", async () => {
  const answers = (["low", "high"] as const).flatMap((verdict) => [0, 0.5, 0.59, 0.6, 0.69, 0.7, 1].map((confidence) => says(verdict, confidence)));
  for (const setup of [LIMIT, LESSON, { limit: 0.5, lesson: LESSON.lesson! }]) {
    for (const before of answers) for (const mine of answers) for (const n of [1, 10]) {
      const { action } = await ruleWithLearnedJudge(learned({ setup }), old(before), { headSha: head(n), prompt: "P" }, async () => mine);
      if (old(before).action.kind === "escalate") assert.equal(action.kind, "escalate", JSON.stringify([setup, before, mine]));
    }
  }
});

test("W1-T19191 criterion 4: the known faults are asked again each week, and a lost one brings the old judge back", async (t) => {
  const due = { learned: learned({ since: ago(8), provenAt: ago(7) }) };
  const held = host(t, due);
  const row = await held.run(() => HIGH);
  assert.deepEqual([row?.step, row?.result, held.store.readState().learned?.provenAt], ["risk_judge.learned_checked", "held", ago(0)]);

  for (const lost of ["Change <fault>", "Change <healthy-1"]) {
    const { run, store } = host(t, due);
    const changed = await run((text) => (text.includes(lost) ? UNSURE : HIGH));
    assert.deepEqual([changed?.step, changed?.to, changed?.now_rules], ["risk_judge.learned_changed", "back", "policy"], lost);
    assert.deepEqual([store.readState().learned, store.readState().barredLimit], [undefined, 0.6]);
  }
  // No room in the subscription, or no answer, proves nothing and changes nothing.
  const busy = host(t, due);
  assert.equal((await busy.run(() => HIGH, 95))?.result, "none");
  assert.equal((await busy.run(() => "chatter"))?.result, "none");
  assert.equal(busy.store.readState().learned?.provenAt, ago(7));
});

test("W1-T19191 criterion 5: four weeks with no weekly result bring the old judge back", async (t) => {
  assert.equal(reviewLearnedJudge(learned({ phase: "live", provenAt: ago(27) }), pairs(30), NOW).result, "stays");
  const { run, store, location } = host(t, { learned: learned({ phase: "live", since: ago(90), provenAt: ago(28) }) });
  // The live gate does not wait for a measurement to say so: that may be what stopped.
  const inForce = (days: number) => learnedJudgeInForce(location, BASIS, DEFAULT_RISK_POLICY, NOW - days * DAY)?.name;
  assert.deepEqual([inForce(1), inForce(0)], ["limit 0.6", undefined]);
  const row = await run(() => HIGH, 95);
  assert.match(String(row?.reason), /four weeks nothing showed/);
  assert.deepEqual([store.readState().learned, store.readState().barredLimit], [undefined, undefined]);
});

test("W1-T19191 criterion 6: a changed prompt, model or limit, or an unreadable state, switches the learned part off", async (t) => {
  const { location, store, run } = host(t, { learned: learned() });
  const inForce = (basis = BASIS) => learnedJudgeInForce(location, basis, DEFAULT_RISK_POLICY, NOW)?.name;
  assert.equal(inForce(), "limit 0.6");
  for (const other of [{ inputVersion: BASIS.inputVersion + 1 }, { model: "another" }, { policyLimit: 0.8 }]) assert.equal(inForce({ ...BASIS, ...other }), undefined);

  store.writeState({ ...store.readState(), learned: learned({ basis: { ...BASIS, model: "another" } }), barredLimit: 0.55 });
  const row = await run(() => HIGH);
  assert.deepEqual([row?.to, store.readState().learned, store.readState().barredLimit], ["off", undefined, undefined]);

  writeFileSync(join(location.stateDir, "judge-replay", "risk-exam-state-v1.ndjson"), "damaged", { mode: 0o600 });
  t.mock.method(console, "error", () => {});
  assert.equal(inForce(), undefined);
  assert.equal(learnedJudgeInForce({ ...location, stateDir: join(location.stateDir, "none") }, BASIS, DEFAULT_RISK_POLICY, NOW), undefined);
});

/** One live ruling on a change that the old judge is unsure about, over the real store. */
async function gate(location: { stateDir: string; repoRoot: string }, learnedJudge: boolean, reply: string | string[] = HIGH, confidence = 0.62, truncated = false) {
  const rows: Array<Record<string, unknown>> = [];
  const asked: string[] = [];
  const spend = riskJudgeSpendCollector();
  const view = { files: [{ path: "src/read.ts", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n a\n+b" }], truncated };
  const captured: Array<string | undefined> = [];
  const replies = [reply].flat();
  const result = await runRiskJudge({ change: { description: "d" }, gatesState: {}, planContext: {}, headSha: head(1), prNumber: 1 }, {
    judge: async () => says("low", confidence), escalate: () => "url", spend, captureInput: (prompt) => { captured.push(prompt); return "digest"; }, log: (step, extra) => rows.push({ step, ...extra }),
    diffSource: { read: async () => view, inputBudgetChars: () => 50_000 },
    learned: learnedJudgeForHead({
      location, policy: () => ({ ...DEFAULT_RISK_POLICY, learnedJudge }), mount: () => MOUNT, headSha: head(1), prompt: () => prompt("live"), spend,
      spawn: (async (args) => { asked.push(args.prompt); return { text: replies.length > 1 ? replies.shift()! : replies[0]!, costUsd: 0.002, numTurns: 1, servedModel: "the-model" }; }) as RiskExamHost["spawn"],
      at: () => ({ cwd: location.stateDir, settingsFile: "s.json" }), clock: fixedClock(NOW),
    }),
  }, { confidenceThreshold: 0.7 });
  return { action: result.action.kind, row: rows.find((r) => r.step === "risk_judge.decision")!, asked, captured };
}

test("W1-T19191 criterion 1: on trial a stop stands also where the old judge let the change go without its diff", async (t) => {
  const { location, store } = host(t, { learned: learned({ setup: LESSON, name: "lesson a" }) });
  const LOW = "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.9";
  // It objects, looks at the diff as the old judge would, and objects still.
  const stop = await gate(location, true, HIGH, 0.95);
  assert.deepEqual([stop.action, stop.row.verdict, stop.row.old_action, stop.row.learned_action, stop.row.learned_read_diff], ["escalate", "high", "proceed", "escalate", true]);
  assert.deepEqual([stop.asked.length, stop.asked[0]], [2, promptWithLesson(prompt("live"), LESSON.lesson)]);
  assert.match(stop.asked[1]!, /\+b\n/);
  assert.deepEqual([stop.captured, stop.row.cost_usd], [[withoutLesson(stop.asked[1]!)], 0.004], "the prompt kept for a replay is the one that was ruled on");
  // The diff settles its doubt; or it has none; or the diff can't be read, and its stop stands as the old judge's would.
  const settled = await gate(location, true, [HIGH, LOW], 0.95);
  assert.deepEqual([settled.action, settled.asked.length, settled.row.learned_action], ["proceed", 2, "proceed"]);
  const agrees = await gate(location, true, LOW, 0.95);
  assert.deepEqual([agrees.action, agrees.asked.length, agrees.row.learned_read_diff], ["proceed", 1, false]);
  const unread = await gate(location, true, HIGH, 0.95, true);
  assert.deepEqual([unread.action, unread.asked.length, unread.row.learned_read_diff], ["escalate", 1, false]);
  const lost = await gate(location, true, [HIGH, "chatter"], 0.95);
  assert.deepEqual([lost.action, lost.asked.length, lost.row.learned_read_diff, lost.row.learned_diff_unread], ["escalate", 2, false, "its reply held no ruling"]);
  // After the trial, and for a limit, nothing is asked there.
  for (const state of [learned({ setup: LESSON, phase: "live" }), learned()]) {
    store.writeState({ ...store.readState(), learned: state });
    const quiet = await gate(location, true, HIGH, 0.95);
    assert.deepEqual([quiet.action, quiet.asked.length, "learned" in quiet.row], ["proceed", 0, false]);
  }
});

test("W1-T19191 criterion 7: the policy switch turns the learned part off", async (t) => {
  assert.equal(readRiskPolicy(policyPath(REPO_ROOT)).learnedJudge, true);
  assert.equal(parseRiskPolicy({}).learnedJudge, true);
  assert.equal(parseRiskPolicy({ learnedJudge: { value: false, origin: "net-new" } }).learnedJudge, false);

  const { location, store } = host(t, { learned: learned({ phase: "live" }) });
  const on = await gate(location, true);
  assert.deepEqual([on.action, on.row.action, on.row.learned, on.row.old_action], ["proceed", "proceed", "limit 0.6", "escalate"]);
  const off = await gate(location, false);
  assert.deepEqual([off.action, "learned" in off.row], ["escalate", false]);

  // A lesson is asked on the judge's own mount, and its cost is on the row.
  store.writeState({ ...store.readState(), learned: learned({ phase: "live", setup: LESSON, name: "lesson a" }) });
  const lesson = await gate(location, true, "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.9");
  assert.deepEqual([lesson.action, lesson.row.cost_usd, lesson.asked.length], ["proceed", 0.002, 1]);
  assert.equal(lesson.asked[0], promptWithLesson(prompt("live"), LESSON.lesson));
  assert.equal(withoutLesson(lesson.asked[0]!), prompt("live"));
  // A stop by the lesson alone carries its own reasons and the model that gave them: a second model settles it from these.
  store.writeState({ ...store.readState(), learned: learned({ setup: { limit: 0.6, lesson: LESSON.lesson! }, before: learned({ phase: "live" }) }) });
  const stop = await gate(location, true, HIGH);
  assert.deepEqual([stop.action, stop.row.verdict, stop.row.served_model, riskStopFindings(stop.row)?.length], ["escalate", "high", "the-model", 1]);
  assert.match(String((await gate(location, true, "chatter")).row.learned_unavailable), /no ruling/);
});

test("W1-T19191 criterion 9: the weekly part of the daily summary says when a learned judge passed its trial or went back", (t) => {
  const row = (day: number, more: object) => ({ step: "risk_judge.learned_changed", ts: ago(day), learned: "limit 0.6", reason: "why", ...more });
  const live = row(2, { to: "live", now_rules: "limit 0.6" });
  assert.equal(riskLearnedWeekLine([live]), 'safety judge, learned "limit 0.6" passed its trial, since why; now ruling: limit 0.6');
  assert.equal(riskLearnedWeekLine([row(1, { to: "back", now_rules: "policy" }), live]),
    'safety judge, learned "limit 0.6" went back, since why; now ruling: the judge of plan/policy.yaml');
  assert.match(riskLearnedWeekLine([row(1, { to: "off", now_rules: "policy" })])!, /was switched off/);
  assert.equal(riskLearnedWeekLine([{ step: "risk_judge.exam_result", ts: ago(1) }]), undefined);

  const dir = mkdtempSync(join(tmpdir(), "rmd-risk-learned-week-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const ts = new Date().toISOString();
  writeFileSync(ledgerPath, [{ step: "run.start", ts, run_id: "R-1", task_class: "implement" }, { ...live, ts, run_id: "E-1" }].map((r) => JSON.stringify(r) + "\n").join(""));
  const { text } = runDigestCadenceReport({ ledgerPath, sinceIso: ts, deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" } });
  assert.match(text, /^\s*safety judge, learned "limit 0\.6" passed its trial/m);
});
