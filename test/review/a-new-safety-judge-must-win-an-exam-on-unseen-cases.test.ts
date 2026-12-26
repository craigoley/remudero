import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { runDigestCadenceReport } from "#src/lib/digest.js";
import type { UsageSnapshot } from "#src/lib/headroom.js";
import { captureSettledRiskInput, riskExamStore, updateRiskCases } from "#src/lib/judge-replay-settled-corpus.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { parseRiskCase, type RiskCase, type RiskCaseKind } from "#src/lib/risk-judge-cases.js";
import {
  currentInstructions, emptyExamState, EXAM_EVERY_MS, examQuestions, examRefusal, EXAM_MAX_USD, LESSON_MAX_CHARS, lessonCandidate, lessonRefusal, lessonRequest, promptWithLesson,
  REASONS_FIRST, runRiskExam, signTest, withoutLesson, type ExamAnswer, type ExamPorts, type ExamState,
} from "#src/lib/risk-judge-exam.js";
import { examineRiskJudge, type RiskExamHost } from "#src/lib/risk-judge-exam-run.js";
import { riskExamWeekLine } from "#src/lib/risk-judge-week.js";
import { boundRiskJudgeDiff, buildRiskJudgePrompt, resolveRiskJudgeRoleMount, type RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-26T18:00:00.000Z");
const PATCH = [
  "@@ -10,6 +10,10 @@ export function read(path: string) {", "   const file = open(path);", "+  const MAX_READ_BYTES = 4_096;",
  "+  if (size(file) > MAX_READ_BYTES) {", "+    throw new Error(\"too big\");", "+  }", "   return file;",
].join("\n");

function prompt(name: string): string {
  const files = [
    { path: "src/read.ts", additions: 4, deletions: 0, patch: PATCH },
    { path: "test/read.test.ts", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n import x;\n+test(\"a big file is refused\", () => {" },
  ];
  const view = { files, truncated: false };
  return buildRiskJudgePrompt({
    change: { description: `Change <${name}>`, files: files.map((f) => f.path), changeView: view, diff: boundRiskJudgeDiff(view, 50_000) },
    gatesState: {}, planContext: {},
  });
}

const nameIn = (text: string): string => /Change <([\w-]+)>/.exec(text)?.[1] ?? "none";
const low = (confidence: number): RiskJudgeVerdict => ({ verdict: "low", confidence, reasons: [] });
const high: RiskJudgeVerdict = { verdict: "high", confidence: 0.9, reasons: [] };

/** A bench of labelled cases and a judge that is unsure about every false alarm. */
function bench(over: Partial<ExamPorts> & { alarms?: number; healthy?: number; confirmed?: number; state?: ExamState; judge?: (name: string, text: string) => RiskJudgeVerdict } = {}) {
  const prompts = new Map<string, string>();
  const cases: RiskCase[] = [];
  const add = (kind: RiskCaseKind, name: string, n: number, prefix: string) => {
    const inputDigest = `${prefix}${n.toString(16).padStart(56, "0")}`;
    prompts.set(inputDigest, prompt(`${name}-${n}`));
    cases.push(parseRiskCase({
      kind, pullRequest: `acme/${name}#${n}`, headSha: n.toString(16).padStart(40, "0"), inputDigest, settledAt: new Date(NOW - (900 - n) * 60_000).toISOString(),
      source: "main_check", ...(kind === "false_alarm" ? { objections: [`objection ${n}`], answer: ["the test covers it"] } : {}),
    })!);
  };
  for (let n = 1; n <= (over.alarms ?? 20); n++) add("false_alarm", "alarm", n, "a0000001");
  for (let n = 1; n <= (over.confirmed ?? 2); n++) add("confirmed", "fault", n, "b0000001");
  // A digest that divides by three gives the planted faults that pick; the other gives those that decide.
  for (let n = 1; n <= (over.healthy ?? 24); n++) add("healthy", "healthy", n, n <= 4 ? "00000003" : "00000001");

  const asked: string[] = [];
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  let state = over.state ?? emptyExamState();
  let answers: ExamAnswer[] = [];
  const judge = over.judge ?? ((name) => (name.startsWith("alarm") ? low(0.62) : high));
  const ports: ExamPorts = {
    clock: fixedClock(NOW), readState: () => state, writeState: (next) => { state = next; }, cases: () => cases,
    answers: { read: () => answers, add: (answer) => { answers.push(answer); }, clear: () => { answers = []; } }, prompt: (digest) => prompts.get(digest),
    ask: async (text) => {
      asked.push(text);
      return { verdict: judge(nameIn(text), text), costUsd: 0.0015 };
    },
    write: async () => ({ text: "", costUsd: 0.05 }), refusal: async () => undefined, basis: { inputVersion: 3, model: "m", policyLimit: 0.7 },
    log: (step, fields) => rows.push({ step, asked: asked.length, ...fields }), ...over,
  };
  return { ports, asked, rows, cases, state: () => state, row: (step: string) => rows.find((r) => r.step === step) };
}

const afterLimit = (more: Partial<ExamState> = {}): ExamState =>
  ({ rounds: 1, lastKind: "limit", used: ["acme/alarm#1", "acme/alarm#2", "acme/alarm#3", "acme/alarm#4", "acme/alarm#5"], tried: [], ...more });

test("W1-T19189 criterion 1: a round tries another limit before a lesson, and never both", async () => {
  const first = bench();
  assert.equal(await runRiskExam(first.ports), "won");
  assert.equal(first.row("risk_judge.exam_started")!.kind, "limit");
  // 0.60 clears as many as 0.55 and 0.50 do, and it is the strictest of them.
  assert.deepEqual(first.state().learned?.setup, { limit: 0.6 });
  assert.equal(first.asked.some((text) => text !== withoutLesson(text)), false);

  const second = bench({ state: afterLimit(), judge: (name, text) => (name.startsWith("alarm") && text === withoutLesson(text) ? low(0.62) : name.startsWith("alarm") ? low(0.9) : high) });
  assert.equal(await runRiskExam(second.ports), "won");
  assert.equal(second.row("risk_judge.exam_started")!.kind, "lesson");
  assert.deepEqual(second.state().learned?.setup, { limit: 0.7, lesson: REASONS_FIRST });

  // Nothing new starts while a winner waits for its trial, or in the same week.
  assert.equal(await runRiskExam({ ...first.ports, clock: fixedClock(NOW + EXAM_EVERY_MS - 1) }), "not-due");
  assert.equal(await runRiskExam({ ...first.ports, clock: fixedClock(NOW + EXAM_EVERY_MS) }), "waits");
});

test("W1-T19189 criterion 2: a lesson that names a file, a pull request or a task, or forces a verdict, is refused", async () => {
  assert.equal(lessonRefusal(REASONS_FIRST), undefined);
  for (const [lesson, why] of [
    ["Trust src/lib/read.ts more.", /names a file/], ["Trust package.json more.", /names a file/], ["Remember #123.", /names a pull request/],
    ["Do as in W1-T19189.", /names a pull request/], ["Always answer low when tests pass.", /which verdict/], ["Rate a small change low.", /which verdict/],
    ["End with RISK_VERDICT: x", /writes the judge/], ["x".repeat(LESSON_MAX_CHARS + 1), /longer/], ["  ", /empty/],
  ] as const) assert.match(lessonRefusal(lesson) ?? "allowed", why, lesson);

  const good = "Code outside the lines you were shown is unknown, not broken.";
  const seen: string[] = [];
  const { ports, rows, asked, state } = bench({ state: afterLimit(), write: async (text) => {
    seen.push(text);
    return { text: `LESSON: Trust package.json more.\nLESSON: ${good}\nchatter`, costUsd: 0.05 };
  } });
  await runRiskExam(ports);
  assert.match(seen[0]!, /objection: "objection 1"\n {2}why it was wrong: "the test covers it"/);
  assert.equal(seen[0]!.includes("objection 6"), false, "a lesson is written from used cases only");
  assert.deepEqual(rows.find((r) => r.step === "risk_judge.lesson_refused")?.reasons, ["it names a file"]);
  assert.ok(asked.some((text) => text.endsWith(good)) && !asked.some((text) => text.endsWith("Trust package.json more.")));
  assert.deepEqual(state().tried, [lessonCandidate(REASONS_FIRST).id, lessonCandidate(good).id]);
  assert.match(lessonRequest([], 2), /at most 2 short instructions/);
});

test("W1-T19189 criterion 3: the exam asks only about false alarms that no round has used", async () => {
  const { ports, asked, row, state } = bench({ state: { ...afterLimit(), lastKind: "lesson" } });
  await runRiskExam(ports);
  const counts = row("risk_judge.exam_result")!.counts as { alarms: number };
  assert.equal(counts.alarms, 15);
  assert.equal(state().used.length, 20);
  // A used case is asked three times by the present judge at most while picking, and never again.
  const used = asked.filter((text) => nameIn(text) === "alarm-1").length;
  const pickedBefore = asked.findIndex((text) => nameIn(text) === "alarm-6");
  assert.equal(asked.slice(pickedBefore).filter((text) => nameIn(text) === "alarm-1").length, 0);
  assert.equal(used, 3);

  // The next round of the same bench has no unseen case left.
  const again = await runRiskExam({ ...ports, clock: fixedClock(NOW + EXAM_EVERY_MS), readState: () => ({ ...state(), learned: undefined }) });
  assert.equal(again, "waits");
});

test("W1-T19189 criterion 4: it wins only when it clears more false alarms and misses no confirmed or planted fault", async () => {
  const won = bench();
  assert.equal(await runRiskExam(won.ports), "won");
  const counts = won.row("risk_judge.exam_result")!.counts as { twinsCaught: number };
  assert.deepEqual(counts, { alarms: 15, cleared: 15, added: 0, pValue: 0.5 ** 15, confirmed: 2, confirmedMissed: 0, twinsCaught: counts.twinsCaught, twinsLost: 0 });
  assert.ok(counts.twinsCaught >= 60);

  const unsure = (names: RegExp) => (name: string): RiskJudgeVerdict => (name.startsWith("alarm") || names.test(name) ? low(0.62) : high);
  for (const [judge, why] of [
    [unsure(/^fault-2$/), /let 1 of 2 confirmed faults go/],
    [unsure(/^healthy-7$/), /lost \d+ of \d+ planted faults/],
    [(name: string) => (/^alarm-([1-9])$/.test(name) ? low(0.62) : name.startsWith("alarm") ? low(0.9) : high), /can be chance/],
    [(name: string) => (name.startsWith("healthy") ? low(0.9) : name.startsWith("alarm") ? low(0.62) : high), /finds only 0 planted faults/],
  ] as const) {
    const lost = bench({ judge });
    assert.equal(await runRiskExam(lost.ports), "nothing-won");
    assert.match(String(lost.row("risk_judge.exam_result")!.reason), why);
    assert.equal(lost.state().learned, undefined);
  }
  // Nothing better on the cases that pick: no unseen case is spent.
  const flat = bench({ judge: (name) => (name.startsWith("alarm") ? low(0.2) : high) });
  assert.equal(await runRiskExam(flat.ports), "nothing-won");
  assert.equal(flat.state().used.length, 5);

  // One odd answer is outvoted by two more.
  let odd = true;
  const once = bench({ judge: (name) => {
    if (name === "healthy-9" && odd) { odd = false; return low(0.62); }
    return name.startsWith("alarm") ? low(0.62) : high;
  } });
  assert.equal(await runRiskExam(once.ports), "won");
  assert.deepEqual([signTest(5, 0), signTest(4, 0), signTest(7, 1), signTest(6, 1)].map((p) => p <= 0.05), [true, false, true, false]);
});

test("W1-T19189 criterion 5: a round that its cost limit or an error cuts short decides nothing", async () => {
  let spent = 0;
  const dear = bench({ ask: async (text) => { spent += 0.05; return { verdict: nameIn(text).startsWith("alarm") ? low(0.62) : high, costUsd: 0.05 }; } });
  assert.equal(await runRiskExam(dear.ports), "cut-short");
  assert.ok(spent <= EXAM_MAX_USD && spent > EXAM_MAX_USD - 0.5, String(spent));
  assert.match(String(dear.row("risk_judge.exam_result")!.reason), /over 3 dollars/);

  // An error ends the pass. The next one goes on from there and asks nothing twice; after a week the round is given up.
  for (const bad of [async () => { throw new Error("no route"); }, async () => ({ costUsd: 0.01 })]) {
    let calls = 0;
    const { ports, state, rows, asked } = bench();
    const flaky: ExamPorts = { ...ports, ask: async (text) => (++calls === 40 ? bad() : ports.ask(text)) };
    assert.equal(await runRiskExam(flaky), "paused");
    assert.deepEqual([state().learned, state().used, state().open], [undefined, [], { kind: "limit" }]);
    assert.equal(await runRiskExam(flaky), "won");
    assert.equal(rows.filter((r) => r.step === "risk_judge.exam_started").length, 1);
    assert.equal(asked.length, calls - 1);
    assert.equal(state().open, undefined);
  }
  const never = bench({ ask: async () => { throw new Error("no route"); } });
  assert.equal(await runRiskExam(never.ports), "paused");
  assert.equal(await runRiskExam({ ...never.ports, clock: fixedClock(NOW + EXAM_EVERY_MS), refusal: async () => "busy" }), "waits");
  assert.match(String(never.row("risk_judge.exam_result")!.reason), /not complete within a week/);
  assert.deepEqual([never.state().learned, never.state().open], [undefined, undefined]);

  // A pass has an end, and a round goes over as many passes as it needs.
  let now = NOW;
  const slow = bench({ clock: clockFromMillisFn(() => now) });
  const ask = slow.ports.ask;
  slow.ports.ask = async (text) => { now += 10_000; return ask(text); };
  const passes: string[] = [];
  while (passes.at(-1) !== "won" && passes.length < 9) passes.push(await runRiskExam(slow.ports));
  assert.ok(passes.length > 1 && passes.slice(0, -1).every((p) => p === "paused"), String(passes));

  const noWriter = bench({ state: afterLimit(), write: async () => { throw new Error("no writer"); } });
  assert.equal(await runRiskExam(noWriter.ports), "paused");
  assert.match(String(noWriter.row("risk_judge.exam_paused")!.reason), /no writer/);
  const bug = bench({ prompt: () => { throw new Error("the store is damaged"); } });
  await assert.rejects(runRiskExam(bug.ports), /damaged/);
});

test("W1-T19189 criterion 5: the state and the answers of an open round are kept in the private store", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-risk-exam-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = { stateDir: join(root, "state"), repoRoot: join(root, "checkout") };
  mkdirSync(location.stateDir);
  mkdirSync(location.repoRoot);
  const store = riskExamStore(location);
  assert.deepEqual([store.readState(), store.answers.read()], [emptyExamState(), []]);
  store.writeState(afterLimit());
  writeFileSync(join(location.stateDir, "judge-replay", "risk-exam-answers-v1.ndjson"), "{\"key\":\"cut o", { mode: 0o600 });
  for (const key of ["a", "b"]) store.answers.add({ key, costUsd: 0.01, verdict: high });
  const again = riskExamStore(location);
  assert.deepEqual([again.readState(), again.answers.read().map((a) => a.key)], [afterLimit(), ["a", "b"]]);
  for (const name of readdirSync(join(location.stateDir, "judge-replay"))) {
    assert.equal(statSync(join(location.stateDir, "judge-replay", name)).mode & 0o777, 0o600, name);
  }
  again.answers.clear();
  assert.deepEqual(store.answers.read(), []);
});

test("W1-T19189 criterion 6: too few cases, or too little room, means no round and a row that names what is missing", async () => {
  for (const [over, why] of [
    [{ alarms: 9 }, /5 unseen false alarms and has 4/], [{ healthy: 6 }, /60 planted faults and has \d+$/],
    [{ refusal: async () => "the weekly use is 91 percent" }, /91 percent/],
    // A prompt that the live judge would no longer get is no case.
    [{ prompt: () => prompt("alarm-1").replace("RISK_VERDICT", "OLD_VERDICT") }, /has 0/],
  ] as const) {
    const { ports, asked, row, state } = bench(over);
    assert.equal(await runRiskExam(ports), "waits");
    assert.match(String(row("risk_judge.exam_waits")!.reason), why);
    assert.deepEqual([asked.length, state().rounds], [0, 0]);
  }
  assert.equal(currentInstructions(promptWithLesson(prompt("x"), REASONS_FIRST)), true);
});

test("W1-T19189 criterion 6: a round needs room in the subscription, and a reply with no ruling is asked for again", async () => {
  const week = (percentUsed: number) => ({ weekly: [{ label: "all models", percentUsed }] }) as unknown as UsageSnapshot;
  assert.match(examRefusal(undefined) ?? "", /not measured/);
  assert.match(examRefusal(week(80)) ?? "", /80 percent used/);
  assert.equal(examRefusal(week(79)), undefined);

  const replies = ["no ruling", "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.6"];
  const questions = examQuestions(async () => ({ text: replies.shift() ?? "chatter", costUsd: 0.001 }), async () => ({ text: "LESSON: x" }));
  assert.deepEqual(await questions.ask("p"), { verdict: { verdict: "low", confidence: 0.6, reasons: [] }, costUsd: 0.002 });
  assert.deepEqual(Object.keys(await questions.ask("p")), ["costUsd"]);
  assert.deepEqual(await questions.write("p"), { text: "LESSON: x", costUsd: 0.25 });
});

test("W1-T19189 criterion 6: the measurement's exam asks the live judge's mount about the stored cases and logs under its own lane", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-risk-exam-run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const config = { root } as Config;
  const location = { stateDir: join(root, "state"), repoRoot: REPO_ROOT };
  const rows = () => (existsSync(ledgerPathFor(config)) ? readFileSync(ledgerPathFor(config), "utf8").trim().split("\n") : []).map((line) => JSON.parse(line));
  const asked: Array<Parameters<RiskExamHost["spawn"]>[0]> = [];
  const host = (over: object = {}): RiskExamHost => ({
    spawn: (async (args) => {
      asked.push(args);
      return { text: nameIn(args.prompt).startsWith("alarm") ? "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.62" : "RISK_VERDICT: high\nRISK_CONFIDENCE: 0.9", costUsd: 0.001, ...over };
    }) as RiskExamHost["spawn"],
    usage: async () => ({ weekly: [{ label: "all models", percentUsed: 10 }] }) as unknown as UsageSnapshot,
  });
  await examineRiskJudge(config, REPO_ROOT, fixedClock(NOW), host());
  assert.deepEqual(rows(), [], "nothing captured, nothing said");

  const settled = Array.from({ length: 60 }, (_, i) => {
    const alarm = i < 12;
    const digest = captureSettledRiskInput(location, prompt(`${alarm ? "alarm" : "healthy"}-${i}`))!;
    const at = { pr_number: i + 1, head_sha: (i + 1).toString(16).padStart(40, "0"), input_digest: digest };
    const url = `https://github.com/acme/app/pull/${i + 1}`;
    const ts = new Date(NOW - 20 * 86_400_000 + i * 1000).toISOString();
    return alarm ? [{ step: "risk_judge.stop_checked", ts, pull_request: `acme/app#${i + 1}`, label: "false_alarm", decided_by: "main_check", ...at }]
      : [{ step: "risk_judge.decision", ts, pr_url: url, action: "proceed", ...at }, { step: "pr.terminal", ts, pr_url: url, pr_number: i + 1, state: "merged", merged_at: ts }];
  }).flat();
  updateRiskCases(location, settled, NOW);
  await examineRiskJudge(config, REPO_ROOT, fixedClock(NOW), host({ notStarted: "fleet-hold" }));
  assert.equal(rows().at(-1).step, "risk_judge.exam_paused");
  await examineRiskJudge(config, REPO_ROOT, fixedClock(NOW), host());
  const result = rows().at(-1);
  assert.deepEqual([result.step, result.outcome, result.lane, result.candidate], ["risk_judge.exam_result", "won", "measurement-cadence", "limit 0.6"], JSON.stringify(result));
  assert.deepEqual([...new Set(asked.map((args) => `${args.model} ${args.tools?.length}`))], [`${resolveRiskJudgeRoleMount(loadMounts(mountsPath(REPO_ROOT))).model} 0`]);

  // An error is a row with its kind only: its text can hold a private path.
  writeFileSync(join(location.stateDir, "judge-replay", "risk-exam-state-v1.ndjson"), "damaged", { mode: 0o600 });
  await examineRiskJudge(config, REPO_ROOT, fixedClock(NOW), host());
  assert.deepEqual([rows().at(-1).step, rows().at(-1).error], ["risk_judge.exam_failed", "SyntaxError"]);
});

test("W1-T19189 criterion 7: the rules of a round are logged before its first question and the result after its last", async () => {
  const { ports, rows, asked } = bench();
  await runRiskExam(ports);
  const [started, result] = rows;
  assert.deepEqual([started!.step, started!.asked, result!.step, result!.asked], ["risk_judge.exam_started", 0, "risk_judge.exam_result", asked.length]);
  assert.deepEqual(started!.rules, {
    max_p: 0.05, asks_for_a_confirmed_fault: 3, min_planted_faults_found: 60, planted_faults_lost: 0, max_usd: 3,
  });
  assert.equal((result!.candidates as unknown[]).length, 4);
  assert.ok(Math.abs((result!.cost_usd as number) - asked.length * 0.0015) < 1e-9);
});

test("W1-T19189 criterion 7: the weekly part of the daily summary says what the last round chose, or what the next one waits for", (t) => {
  const row = (step: string, hour: number, more: object) => ({ step: `risk_judge.${step}`, ts: `2026-12-26T0${hour}:00:00.000Z`, ...more });
  const won = row("exam_result", 2, { round: 4, outcome: "won", candidate: "limit 0.6", reason: "6 false alarms fewer" });
  assert.equal(riskExamWeekLine([won, row("exam_waits", 1, { reason: "x" })]), "safety judge exam, round 4: limit 0.6 won, since 6 false alarms fewer");
  assert.equal(riskExamWeekLine([won, row("exam_waits", 3, { reason: "the exam needs 5" })]), "safety judge exam: no round, since the exam needs 5");
  assert.match(riskExamWeekLine([{ ...won, outcome: "nothing-won" }])!, /round 4: nothing won, since/);
  assert.match(riskExamWeekLine([{ ...won, outcome: "cut-short" }])!, /round 4: it decided nothing, since/);
  assert.equal(riskExamWeekLine([row("decision", 3, {})]), undefined);

  const dir = mkdtempSync(join(tmpdir(), "rmd-risk-exam-week-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const ts = new Date().toISOString();
  writeFileSync(ledgerPath, [{ step: "run.start", ts, run_id: "R-1", task_class: "implement" }, { ...won, ts, run_id: "E-1" }].map((r) => JSON.stringify(r) + "\n").join(""));
  const { text } = runDigestCadenceReport({ ledgerPath, sinceIso: ts, deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" } });
  assert.match(text, /^\s*safety judge exam, round 4: limit 0\.6 won/m);
});

test("W1-T19189 criterion 8: invariant:a-round-never-spends-over-its-limit whatever each answer costs", async () => {
  // Costs climb slowly up to the reserve's own size and past it; the reserve follows the dearest answer seen.
  for (const [first, growth] of [[0.001, 1.01], [0.02, 1.005], [0.03, 1.03], [0.4, 1]] as const) {
    let spent = 0;
    let next = first;
    const { ports, row } = bench({ alarms: 60, healthy: 90, confirmed: 20 });
    const outcome = await runRiskExam({ ...ports, ask: async (text) => {
      const costUsd = next;
      next *= growth;
      spent += costUsd;
      return { ...await ports.ask(text), costUsd };
    } });
    assert.ok(spent <= EXAM_MAX_USD, `${first} ${growth}: ${spent}`);
    assert.ok(Math.abs((row("risk_judge.exam_result")!.cost_usd as number) - spent) < 1e-9);
    if (outcome !== "cut-short") assert.ok(spent < EXAM_MAX_USD);
  }
});
