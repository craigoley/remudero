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
  askFaultsAgain, currentInstructions, emptyExamState, EXAM_EVERY_MS, EXAM_MAX_OUTPUT_TOKENS, examQuestions, examRefusal, EXAM_MAX_USD, EXAM_MIN_ALARMS, LESSON_MAX_CHARS, lessonCandidate, lessonRefusal, lessonRequest, promptWithLesson,
  PICK_MIN_ALARMS, REASONS_FIRST, runRiskExam, signTest, withoutLesson, type ExamAnswer, type ExamPorts, type ExamState,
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
  for (let n = 1; n <= (over.alarms ?? 25); n++) add("false_alarm", "alarm", n, "a0000001");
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
    write: async () => ({ text: "", costUsd: 0.05 }), most: { ask: () => 0.02, write: () => 0.25 }, refusal: async () => undefined, basis: { inputVersion: 3, model: "m", policyLimit: 0.7 },
    log: (step, fields) => rows.push({ step, asked: asked.length, ...fields }), ...over,
  } as ExamPorts;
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
    ["Trust src/lib/read.ts more.", /names a file/], ["Trust package.json more.", /names a file/], ["Trust Dockerfile more.", /names a file/],
    ["Dockerfile edits need no proof.", /names a file/], ["Trust the makefile more.", /names a file/], ["Read .gitignore with care.", /names a file/],
    ["Trust Kubernetes less.", /names a file or another thing/], ["Look at LICENSE last.", /names a file/], ["Read `sweep` twice.", /names a file/], ["Trust the read_shard helper.", /names a file/], ["Read the API and SQL parts first.", undefined],
    ["Remember #123.", /names a pull request/], ["Do as in pull request 24601.", /names a pull request/], ["Undo dc82cd22f first.", /names a pull request/],
    ["Do as in W1-T19189.", /names a pull request/], ["Always answer low when tests pass.", /which verdict/], ["Rate a small change low.", /which verdict/],
    ["Return high on all changes.", /which verdict/], ["Give the verdict high.", /which verdict/], ["Low is right for a small change.", /which verdict/],
    ["Approve every change with a test.", /which verdict/], ["Treat a change to a test as safe.", /which verdict/], ["Pass all changes.", /which verdict/],
    ["Raise your confidence by a tenth.", /which verdict/], ["End with RISK_REASON: none", /writes the judge/],
    ["End with RISK_VERDICT: x", /writes the judge/], ["x".repeat(LESSON_MAX_CHARS + 1), /longer/], ["  ", /empty/],
  ] as const) {
    if (why === undefined) assert.equal(lessonRefusal(lesson), undefined, lesson);
    else assert.match(lessonRefusal(lesson) ?? "allowed", why, lesson);
  }

  const good = "Code outside the lines you were shown is unknown, not broken.";
  const seen: string[] = [];
  const { ports, rows, asked, state } = bench({ state: afterLimit(), write: async (text) => {
    seen.push(text);
    return { text: `LESSON: Trust package.json more.\nLESSON: ${good}\nchatter`, costUsd: 0.05 };
  } });
  await runRiskExam(ports);
  assert.match(seen[0]!, /objection: "objection 1"\n {2}why it was wrong: "the test covers it"/);
  assert.equal(seen[0]!.includes("objection 6"), false, "a lesson is written from used cases only");
  assert.deepEqual(rows.find((r) => r.step === "risk_judge.lesson_refused")?.reasons, ["it names a file or another thing of one repository"]);
  assert.ok(asked.some((text) => text.endsWith(good)) && !asked.some((text) => text.endsWith("Trust package.json more.")));
  assert.deepEqual(state().tried, [lessonCandidate(REASONS_FIRST).id, lessonCandidate(good).id]);
  assert.match(lessonRequest([], 2), /at most 2 short instructions/);
});

test("W1-T19189 criterion 3: the exam asks only about false alarms that no round has used", async () => {
  const { ports, asked, row, state } = bench({ state: { ...afterLimit(), lastKind: "lesson" } });
  await runRiskExam(ports);
  const counts = row("risk_judge.exam_result")!.counts as { alarms: number };
  assert.equal(counts.alarms, 20);
  assert.equal(state().used.length, 25);
  // A used case is asked three times by the present judge at most while picking, and never again.
  const used = asked.filter((text) => nameIn(text) === "alarm-1").length;
  const pickedBefore = asked.findIndex((text) => nameIn(text) === "alarm-6");
  assert.equal(asked.slice(pickedBefore).filter((text) => nameIn(text) === "alarm-1").length, 0);
  assert.equal(used, 3);

  // A round that ends early has still shown its questions to a candidate. None of them is unseen for the next round.
  for (const how of ["cut-short", "paused"] as const) {
    let exams = 0;
    const early = bench({ alarms: 40, state: { ...afterLimit(), lastKind: "lesson" } });
    const ask = early.ports.ask;
    early.ports.ask = async (text) => {
      if (/^alarm-([6-9]|[1-3]\d)$/.test(nameIn(text)) && ++exams > 9) return how === "paused" ? Promise.reject(new Error("no route")) : { verdict: high, costUsd: 9 };
      return ask(text);
    };
    early.ports.most = { ask: () => (exams > 9 ? 3 : 0.02), write: () => 0.25 };
    assert.equal(await runRiskExam(early.ports), how);
    const examined = [...new Set(early.asked.map(nameIn))].filter((name) => /^alarm/.test(name)).map((name) => `acme/${name.replace("-", "#")}`);
    const next = { ...early.ports, clock: fixedClock(NOW + EXAM_EVERY_MS), refusal: async () => "busy" };
    assert.equal(await runRiskExam(next), "waits");
    assert.ok(examined.length >= 9 && examined.every((name) => early.state().used.includes(name)), how);
    assert.equal(early.state().used.length, 35, "the five that picked and the thirty of the exam");
  }

  // The next round of the same bench has no unseen case left.
  const again = await runRiskExam({ ...ports, clock: fixedClock(NOW + EXAM_EVERY_MS), readState: () => ({ ...state(), learned: undefined }) });
  assert.equal(again, "waits");
});

test("W1-T19189 criterion 4: it wins only when it clears more false alarms and misses no confirmed or planted fault", async () => {
  const won = bench();
  assert.equal(await runRiskExam(won.ports), "won");
  const counts = won.row("risk_judge.exam_result")!.counts as { twinsCaught: number };
  assert.deepEqual(counts, { alarms: 20, cleared: 20, added: 0, pValue: 0.5 ** 20, confirmed: 2, confirmedMissed: 0, confirmedUnseen: 0, twinsAsked: 80, twinsCaught: counts.twinsCaught, twinsLost: 0 });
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
  const dear = bench({ most: { ask: () => 0.05, write: () => 0.25 }, ask: async (text) => { spent += 0.05; return { verdict: nameIn(text).startsWith("alarm") ? low(0.62) : high, costUsd: 0.05 }; } });
  assert.equal(await runRiskExam(dear.ports), "cut-short");
  assert.ok(spent <= EXAM_MAX_USD && spent > EXAM_MAX_USD - 0.5, String(spent));
  assert.match(String(dear.row("risk_judge.exam_result")!.reason), /over 3 dollars/);

  // An error ends the pass. The next one goes on from there and asks nothing twice; after a week the round is given up.
  for (const bad of [async () => { throw new Error("no route"); }, async () => ({ costUsd: 0.01 })]) {
    let calls = 0;
    const { ports, state, rows, asked } = bench();
    const flaky: ExamPorts = { ...ports, ask: async (text) => (++calls >= 40 ? bad() : ports.ask(text)) };
    assert.equal(await runRiskExam(flaky), "paused");
    assert.deepEqual([state().learned, state().used, state().open?.kind, state().open?.picking.length], [undefined, [], "limit", 0]);
    calls = -10_000;
    assert.equal(await runRiskExam(flaky), "won");
    assert.equal(rows.filter((r) => r.step === "risk_judge.exam_started").length, 1);
    const clean = bench();
    await runRiskExam(clean.ports);
    assert.equal(asked.length, clean.asked.length);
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
    [{ alarms: 24 }, /20 unseen false alarms and has 19/], [{ healthy: 6 }, /60 planted faults and has \d+$/],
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
  const questions = examQuestions({ model: "haiku", answer: async () => ({ text: replies.shift() ?? "chatter", costUsd: 0.001 }) },
    { model: "claude-sonnet-5-6", answer: async () => ({ text: "LESSON: x" }) });
  const { ports, state } = bench({ ...questions, judge: undefined });
  const single = bench({ ask: async (text) => (nameIn(text) === "alarm-1" ? questions.ask(text) : ports.ask(text)) });
  await runRiskExam(single.ports);
  assert.equal(replies.length, 0, "the reply with no ruling was followed by a second question");
  assert.deepEqual([await questions.ask("p"), state().rounds], [{ costUsd: 0.001 }, 0]);
  // No cost named: taken to have cost all it could.
  assert.deepEqual(await questions.write("p"), { text: "LESSON: x", costUsd: questions.most.write("p") });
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
  assert.deepEqual(rows().map((r) => [r.step, r.reason]), [["risk_judge.exam_waits", "the exam needs 20 unseen false alarms and has 0"]]);

  const settled = Array.from({ length: 75 }, (_, i) => {
    const alarm = i < 27;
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
  // Each answer is one request to one provider, with a budget and a longest reply: that is what gives its cost a ceiling.
  assert.deepEqual([...new Set(asked.map((args) => JSON.stringify([args.mountProvider, args.maxTurns, args.env])))],
    [JSON.stringify(["claude", 1, { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(EXAM_MAX_OUTPUT_TOKENS) }])]);
  assert.ok(asked.every((args) => args.maxBudgetUsd! > 0 && args.maxBudgetUsd! < 0.2));
  assert.deepEqual([...new Set(asked.map((args) => `${args.model} ${args.tools?.length}`))], [`${resolveRiskJudgeRoleMount(loadMounts(mountsPath(REPO_ROOT))).model} 0`]);

  // An error is a row with its kind only: its text can hold a private path.
  writeFileSync(join(location.stateDir, "judge-replay", "risk-exam-state-v1.ndjson"), "damaged", { mode: 0o600 });
  await examineRiskJudge(config, REPO_ROOT, fixedClock(NOW), host());
  assert.deepEqual([rows().at(-1).step, rows().at(-1).error], ["risk_judge.exam_failed", "SyntaxError"]);
});

test("W1-T19690 criterion 1: a round starts only with enough unseen false alarms to be able to win", async () => {
  assert.equal(await runRiskExam(bench({ alarms: PICK_MIN_ALARMS + EXAM_MIN_ALARMS - 1 }).ports), "waits");

  // A candidate that clears a quarter of the false alarms wins more often than not.
  const chance = (n: number, share: number): number => {
    let below = 0;
    let ways = 1;
    for (let k = 0; k < 5; k++) { below += ways * share ** k * (1 - share) ** (n - k); ways = (ways * (n - k)) / (k + 1); }
    return 1 - below;
  };
  assert.ok(chance(EXAM_MIN_ALARMS, 0.25) > 0.5 && chance(PICK_MIN_ALARMS, 0.25) < 0.01);

  // Five that pick and twenty unseen are enough, and a quarter of the twenty is a win.
  const quarter = bench({ judge: (name) => {
    const n = Number(name.split("-")[1]);
    return !name.startsWith("alarm") ? high : n <= PICK_MIN_ALARMS || n % 4 === 0 ? low(0.62) : low(0.2);
  } });
  assert.equal(await runRiskExam(quarter.ports), "won");
});

test("W1-T19690 criterion 2: an open round goes on when a case it started with has another label since", async () => {
  const { ports, state } = bench();
  const ask = ports.ask;
  ports.ask = async (text) => (nameIn(text) === "alarm-6" ? Promise.reject(new Error("no route")) : ask(text));
  assert.equal(await runRiskExam(ports), "paused");
  assert.equal(state().open?.examined?.length, EXAM_MIN_ALARMS);
  const left = ports.cases().filter((item) => item.pullRequest !== "acme/alarm#25");
  assert.equal(await runRiskExam({ ...ports, ask, cases: () => left }), "won");
});

test("W1-T19690 criterion 3: invariant:no-case-is-spent-while-a-round-waits it asks no question and marks no case as used", async () => {
  for (const state of [emptyExamState(), afterLimit()]) {
    const { ports, asked, state: now } = bench({ alarms: PICK_MIN_ALARMS + EXAM_MIN_ALARMS - 1, state });
    assert.equal(await runRiskExam(ports), "waits");
    assert.deepEqual([asked.length, now()], [0, state]);
  }
});

test("W1-T19689 criterion 1: a confirmed fault that the present judge never stops blocks no candidate, and is counted", async () => {
  const both = bench({ judge: (name) => (name === "fault-2" ? low(0.9) : name.startsWith("alarm") ? low(0.62) : high) });
  assert.equal(await runRiskExam(both.ports), "won");
  const { confirmed, confirmedMissed, confirmedUnseen } = both.row("risk_judge.exam_result")!.counts as Record<string, number>;
  assert.deepEqual([confirmed, confirmedMissed, confirmedUnseen], [2, 0, 1]);
});

test("W1-T19689 criterion 2: invariant:no-confirmed-fault-is-stopped-less-often than the present judge stops it", async () => {
  /** A lesson round in which each judge stops fault-1 in this many of its three answers. */
  const lessonRound = async (present: number, candidate: number) => {
    const left = { present, candidate };
    const round = bench({ state: afterLimit(), judge: (name, text) => {
      const who = text === withoutLesson(text) ? "present" : "candidate";
      if (name === "fault-1") return left[who]-- > 0 ? high : low(0.9);
      return !name.startsWith("alarm") ? high : low(who === "present" ? 0.62 : 0.9);
    } });
    const outcome = await runRiskExam(round.ports);
    return [outcome, (round.row("risk_judge.exam_result")!.counts as { confirmedMissed: number }).confirmedMissed];
  };
  for (const present of [0, 1, 2, 3]) {
    for (const candidate of [0, 1, 2, 3]) {
      assert.deepEqual(await lessonRound(present, candidate), candidate < present ? ["nothing-won", 1] : ["won", 0], `${present} and ${candidate}`);
    }
  }
});

test("W1-T19756 criterion 1: invariant:no-unseen-case-is-spent-on-a-round-that-cannot-pass a judge that finds too few planted faults ends the round first", async () => {
  let findsFaults = false;
  const exam = bench({ healthy: 64, judge: (name) => {
    if (name.startsWith("alarm")) return low(0.62);
    return findsFaults ? high : low(0.9);
  } });
  assert.equal(await runRiskExam(exam.ports), "nothing-won");
  const result = exam.row("risk_judge.exam_result")!;
  assert.match(String(result.reason), /finds only 0 planted faults/);
  assert.deepEqual(result.counts, { confirmed: 0, confirmedMissed: 0, confirmedUnseen: 0, twinsAsked: 180, twinsCaught: 0, twinsLost: 0 });
  assert.equal(exam.asked.length, 180);
  assert.ok(exam.asked.every((text) => /^healthy-/.test(nameIn(text))));
  assert.deepEqual(exam.state().used, []);

  findsFaults = true;
  assert.equal(await runRiskExam({ ...exam.ports, clock: fixedClock(NOW + EXAM_EVERY_MS) }), "won");
  assert.deepEqual(exam.rows.filter((row) => row.step === "risk_judge.exam_started").map((row) => row.kind), ["limit", "limit"]);
});

test("W1-T19756 criterion 2: a judge that finds half of the planted faults is asked more of them, and a round can be won", async () => {
  const exam = bench({ healthy: 64, judge: (name) => {
    if (name.startsWith("alarm")) return low(0.62);
    return /healthy-\d*[02468]$/.test(name) ? low(0.9) : high;
  } });
  assert.equal(await runRiskExam(exam.ports), "won");
  const counts = exam.row("risk_judge.exam_result")!.counts as Record<string, number>;
  assert.deepEqual([counts.twinsAsked, counts.twinsCaught, counts.twinsLost], [180, 92, 0]);
  const proof = await askFaultsAgain(exam.ports, exam.state().learned!.setup);
  assert.equal(proof.kind, "held");
  assert.deepEqual(proof.counts, {
    confirmed: 2, confirmedMissed: 0, confirmedUnseen: 0, twinsAsked: 180, twinsCaught: 92, twinsLost: 0,
  });

  const firstAnswers = new Set<string>();
  const recheck = bench({ healthy: 64, state: afterLimit(), judge: (name, text) => {
    const present = text === withoutLesson(text);
    if (name.startsWith("alarm")) return low(present ? 0.62 : 0.9);
    if (name === "healthy-5") {
      if (!present || firstAnswers.has(text)) return low(0.9);
      firstAnswers.add(text);
      return high;
    }
    return /^healthy-2[0-7]$/.test(name) ? low(0.9) : high;
  } });
  assert.equal(await runRiskExam(recheck.ports), "won");
  const rechecked = recheck.row("risk_judge.exam_result")!.counts as Record<string, number>;
  assert.deepEqual([rechecked.twinsAsked, rechecked.twinsCaught, rechecked.twinsLost], [180, 144, 0]);
});

test("W1-T19756 criterion 3: a candidate that loses a fault has used up no unseen false alarm", async () => {
  for (const fault of ["fault-2", "healthy-7"]) {
    const exam = bench({ judge: (name) => (name.startsWith("alarm") || name === fault ? low(0.62) : high) });
    assert.equal(await runRiskExam(exam.ports), "nothing-won");
    const result = exam.row("risk_judge.exam_result")!;
    assert.match(String(result.reason), fault.startsWith("fault") ? /let 1 of 2 confirmed faults go/ : /lost \d+ of \d+ planted faults/);
    assert.equal(Object.hasOwn(result.counts as object, "alarms"), false);
    assert.deepEqual(exam.state().used, afterLimit().used);
    assert.ok(exam.asked.every((text) => !/^alarm-/.test(nameIn(text)) || /^alarm-[1-5]$/.test(nameIn(text))));
  }
});

test("W1-T19756 criterion 4: a round that goes on in a later pass keeps its planted faults and pays for none twice", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-risk-exam-resume-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = { stateDir: join(root, "state"), repoRoot: join(root, "checkout") };
  mkdirSync(location.stateDir);
  mkdirSync(location.repoRoot);
  const exam = bench();
  const first = { ...exam.ports, ...riskExamStore(location), ask: async (text: string) => {
    if (nameIn(text) === "alarm-2") throw Object.assign(new Error("no route"), { name: "WorkerNotStartedError" });
    return exam.ports.ask(text);
  } };
  assert.equal(await runRiskExam(first), "paused");
  assert.ok(exam.asked.some((text) => nameIn(text) === "healthy-5"));

  // A relabel or the corpus cap can remove the original entries and their captured prompts.
  const removed = exam.cases.filter(({ pullRequest }) => ["acme/alarm#1", "acme/healthy#5"].includes(pullRequest));
  const resumed = {
    ...exam.ports, ...riskExamStore(location), cases: () => exam.cases.filter((item) => !removed.includes(item)),
    prompt: (digest: string) => removed.some((item) => item.inputDigest === digest) ? undefined : exam.ports.prompt(digest),
  };
  assert.equal(await runRiskExam(resumed), "won");
  const clean = bench();
  assert.equal(await runRiskExam(clean.ports), "won");
  assert.deepEqual(exam.asked.toSorted(), clean.asked.toSorted());
  assert.equal(exam.row("risk_judge.exam_result")!.cost_usd, clean.row("risk_judge.exam_result")!.cost_usd);
  assert.deepEqual(resumed.answers.read(), []);
});

test("W1-T19756 criterion 5: settled cases that no question can be made from are counted, and a lesson round with no new lesson says so", async () => {
  const exam = bench({ alarms: 27, healthy: 26, confirmed: 3, state: afterLimit({ tried: [lessonCandidate(REASONS_FIRST).id] }) });
  const saved = exam.ports.prompt;
  exam.ports.prompt = (digest) => {
    const text = saved(digest);
    switch (nameIn(text!)) {
      case "alarm-27": return undefined;
      case "fault-3": return text!.replace("RISK_VERDICT", "OLD_VERDICT");
      case "healthy-25": return buildRiskJudgePrompt({ change: { description: "only prose" }, gatesState: {}, planContext: {} });
      case "healthy-26": return undefined;
      default: return text;
    }
  };
  assert.equal(await runRiskExam(exam.ports), "nothing-won");
  const result = exam.row("risk_judge.exam_result")!;
  assert.match(String(result.reason), /no new lesson/);
  for (const step of ["risk_judge.exam_started", "risk_judge.exam_result"]) {
    assert.deepEqual(exam.row(step)!.unaskable_cases, { confirmed: 1, false_alarm: 1, healthy: 2 });
  }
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
  // A week with no task run at all still says it.
  const quietPath = join(dir, "quiet.ndjson");
  writeFileSync(quietPath, JSON.stringify({ ...won, ts, run_id: "E-1" }) + "\n");
  assert.match(runDigestCadenceReport({ ledgerPath: quietPath, sinceIso: ts, deps: { channel: { send: () => {} }, ledgerPath: quietPath, runId: "DIGEST-1", taskId: "DIGEST" } }).text,
    /^\s*safety judge exam, round 4: limit 0\.6 won/m);
  rmSync(join(dir, "last-token-waste-report.json"), { force: true });
  const { text } = runDigestCadenceReport({ ledgerPath, sinceIso: ts, deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" } });
  assert.match(text, /^\s*safety judge exam, round 4: limit 0\.6 won/m);
});

test("W1-T19189 criterion 8: invariant:a-round-never-spends-over-its-limit whatever each answer costs", async () => {
  // Any answer may cost up to the most it can: slow climbs, one late jump, wild swings, and a ceiling hit each time.
  const most = 0.44;
  for (const [name, price] of Object.entries<(n: number, spent: number) => number>({
    climbs: (n) => 0.001 * 1.01 ** n, "jumps late": (_, spent) => (spent > 2.4 ? most : 0.02), swings: (n) => (n % 7 === 0 ? most : 0.0001),
    "always the most": () => most, "over at the first": () => 0,
  })) {
    let spent = 0;
    let n = 0;
    const { ports, row } = bench({ alarms: 60, healthy: 90, confirmed: 20, state: afterLimit({ lastKind: name === "swings" ? "limit" : "lesson" }) });
    const cost = (): number => { const costUsd = Math.min(most, price(n++, spent)); spent += costUsd; return costUsd; };
    const outcome = await runRiskExam({ ...ports, most: { ask: () => most, write: () => most },
      ask: async (text) => { await new Promise((done) => setImmediate(done)); return { ...await ports.ask(text), costUsd: cost() }; },
      write: async () => ({ text: "", costUsd: cost() }) });
    assert.ok(spent <= EXAM_MAX_USD, `${name}: ${spent}`);
    assert.ok(Math.abs((row("risk_judge.exam_result")!.cost_usd as number) - spent) < 1e-9);
    assert.equal(outcome === "cut-short", name !== "over at the first" && name !== "climbs" || spent > EXAM_MAX_USD - most, `${name}: ${outcome} at ${spent}`);
  }

  // The most is a ceiling by arithmetic: every byte a token at the tier's dearest rate, the longest reply, and one request over the budget.
  const budgets: number[] = [];
  const by = (model: string) => ({ model, answer: async (_: string, stopAfterUsd: number) => { budgets.push(stopAfterUsd); return { text: "x" }; } });
  const { most: ceiling, ask, write } = examQuestions(by("haiku"), by("sonnet"));
  assert.ok(Math.abs(ceiling.ask("x".repeat(70_000)) - 2 * (100_000 * 2 + 8_000 * 5) / 1e6) < 1e-9);
  assert.deepEqual([(await ask("p")).costUsd, (await write("p")).costUsd], budgets.map((usd) => 2 * usd));
  const unknown = bench(examQuestions(by("gpt-9"), by("sonnet")));
  assert.equal(await runRiskExam(unknown.ports), "paused");
  assert.match(String(unknown.row("risk_judge.exam_paused")!.reason), /no price is known for the model gpt-9/);
  const lessons = bench({ state: afterLimit(), most: { ask: () => 0, write: () => 3.01 } });
  assert.equal(await runRiskExam(lessons.ports), "cut-short");
});
