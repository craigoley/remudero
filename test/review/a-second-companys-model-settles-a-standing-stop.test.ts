/**
 * W1-T19179 — a stop that its fix round did not clear held the pull request until a person came. These drive the real sweep, the
 * real settler, the real merge gate and the real machine-filing judge; only the model's words, GitHub and the notes are faked.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { renderDigest, summarize } from "#src/lib/digest.js";
import { MAX_RETAINED_LINES_PER_STEP, rotateLedger, type LedgerLine } from "#src/lib/ledger.js";
import { riskStopDropsOf, runMachineFilingJudge, type MachineJudgePorts } from "#src/lib/machine-filing-judge.js";
import type { OperatorNoteEntry } from "#src/lib/operator-notes.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { RISK_JUDGE_INPUT_VERSION, realRiskJudge, runRiskJudge, type RiskJudgeInput } from "#src/lib/risk-judge.js";
import { riskJudgmentHold } from "#src/lib/risk-judgment-gate.js";
import { newRiskStopCheckLane, RISK_STOP_RETRY_MS } from "#src/lib/risk-stop-check.js";
import { modelCompany, secondOpinionCalls } from "#src/lib/risk-stop-second-opinion.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { runDaemonSweep } from "#test/helpers/daemon-sweeps.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { standingRiskStopSettler } from "#test/helpers/run-task-test.js";
import * as sweep from "#test/helpers/sweep-test.js";
import type { OpenPrView, SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
const TASK = "W1-T500";
const AT = Date.parse("2026-12-26T18:00:00Z");
const iso = (at: number): string => new Date(at).toISOString();
const headOf = (n: number): string => `${n}`.padEnd(40, "a");
const urlOf = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
const LOOP = "  while (true) retry();";
const answer = (...answers: Row[]): string => `STOP_CHECK ${JSON.stringify({ answers: answers.map((a, i) => ({ finding: i + 1, ...a })) })}`;
const REAL = answer({ real: true, why: "it retries for good", path: "src/a.ts", quote: LOOP });
const NO_PLACE = answer({ real: true, why: "it may retry for good" });
const WRONG = answer({ real: false, why: "the caller stops it" });
const view = (n: number, over: Partial<OpenPrView> = {}): OpenPrView => ({ prNumber: n, prUrl: urlOf(n), taskId: TASK, headRefName: `run-${TASK}-1798039666777`,
  reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: iso(AT), headSha: headOf(n), autoMergeArmed: false, ...over });
const passed = (n: number): Row => ({ ts: iso(AT), run_id: "REVIEW", task_id: TASK, step: "review.posted", pr_url: urlOf(n), pr_number: n, head_sha: headOf(n), state: "success", capped: false, plan_only: false });
/** A stop after the pull request's one fix round, which left the head as it was. */
const stopped = (n: number, over: Row = {}): Row[] => [passed(n),
  { ts: iso(AT), run_id: "JUDGE", task_id: TASK, step: "risk_judge.decision", pr_number: n, head_sha: headOf(n), verdict: "high", reasons: ["the retry never ends"], action: "escalate", model: "claude-haiku-5-5", served_model: "claude-haiku-5-5", ...over },
  { ts: iso(AT), run_id: "JUDGE", task_id: TASK, step: "risk_judge.escalated", pr_number: n, head_sha: headOf(n), issue_url: "https://x.test/1", judge_input_version: RISK_JUDGE_INPUT_VERSION },
  { ts: iso(AT), run_id: "OLD", task_id: TASK, step: "parked_pr.remedy", pr_number: n, head_sha: headOf(n), cause: "risk-judge-escalated", remedy: "fix-on-pr", outcome: "taken" },
  { ts: iso(AT), run_id: "OLD", task_id: TASK, step: "fix.dispatch", pr_number: n, head_sha: headOf(n) }];

type Reply = string | Error | { text: string; servedModel?: string };
/** The real sweep and settler over one ledger. `replies` are the second model's answers in turn. */
function harness(t: TestContext, seed: Row[], replies: Reply[], over: { task?: Row; fence?: SweepDeps["withRebuildCloseFence"] | null } = {}) {
  const root = ownedFixtureDir(t, "second-opinion-").dir;
  const lines: Row[] = [...seed];
  const h = { lines, armed: [] as number[], closed: [] as string[], notes: [] as OperatorNoteEntry[], asked: [] as SpawnWorkerArgs[], entries: new Map<string, string>(),
    task: { author_class: "machine", ...over.task } as Row };
  const lane = newRiskStopCheckLane();
  const pass = async (n = 1, at = AT + 60_000, pr = view(n), extra: Partial<SweepDeps> = {}): Promise<string> => {
    const write = (line: Row): void => { lines.push({ ts: iso(at), ...line }); };
    const plan = { tasks: [], byId: new Map(h.task.gone === true ? [] : [[TASK, h.task]]) } as unknown as Plan;
    await sweep.runSweep([pr], {
      arm: (view) => { h.armed.push(view.prNumber); return "armed"; },
      close: (view, reason) => { h.closed.push(`${view.prNumber}: ${reason}`); },
      dispatchFix: () => assert.fail("the one fix round is spent"), escalate: () => {},
      ledgerPath: join(root, "state", "ledger.ndjson"), runId: "SWEEP-1", now: () => at, readLedger: () => lines,
      appendLine: (_path, line) => write(line), log: (step, extra = {}) => write({ run_id: "SWEEP-1", step, ...extra }),
      strikeLadder: { readNotes: () => h.notes, appendNote: (entry) => { h.notes.push(entry); return true; }, readAuthor: async () => undefined, readMergeBase: async () => undefined,
        digest: () => ({ outcome: "hold", reason: "none" }) },
      ...(over.fence === null ? {} : { withRebuildCloseFence: over.fence ?? (async (_pr, _head, before, close) => {
        if (!before()) return { closed: false, reason: "no note" };
        await close();
        return { closed: true };
      }) }),
      settleStandingStop: standingRiskStopSettler({ root, installRoot: process.cwd() } as unknown as Config, plan, join(root, "state", "ledger.ndjson"), "SWEEP-1",
        (step, extra) => write({ run_id: "SWEEP-1", step, ...extra }), {
          lane, clock: fixedClock(at), github: async () => [{ filename: "src/a.ts", additions: 1, deletions: 0, patch: `@@ -1 +1,2 @@\n+${LOOP}` }],
          spawn: (async (args: SpawnWorkerArgs) => {
            h.asked.push(args);
            const reply = replies.shift();
            assert.ok(reply !== undefined, "the second model was asked once too often");
            if (reply instanceof Error) throw reply;
            return { costUsd: 0.05, ...(typeof reply === "string" ? { text: reply, servedModel: "gpt-6.2-sol" } : reply) } as unknown as WorkerResult;
          }) as never,
          ports: {
            main: { commit: async () => headOf(n), read: async (paths) => new Map(paths.includes("src/a.ts") ? [["src/a.ts", `function a() {\n${LOOP}\n}\n`]] : []) },
            feedback: { read: (id) => (h.entries.has(id) ? { raw: h.entries.get(id)!, status: "new" } : undefined), stage: async (id, raw) => { h.entries.set(id, raw); } },
          },
        }),
      ...extra,
    });
    await lane.flight;
    return String(rows("sweep.disposed").at(-1)?.stand_down_reason);
  };
  const rows = (step: string): Row[] => lines.filter((row) => row.step === step);
  return { ...h, pass, rows };
}
const labels = (h: { rows: (step: string) => Row[] }) => h.rows("risk_judge.stop_checked").map((row) => [row.label, row.decided_by, row.judge_model]);

test("W1-T19179 criterion 1: a stop whose fault a second company's model finds not real is lifted and the pull request merges", async (t) => {
  const h = harness(t, stopped(1), [WRONG]);
  const gate = () => riskJudgmentHold(h.lines, { prNumber: 1, prUrl: urlOf(1), headSha: headOf(1) }, false);
  assert.match(gate()!, /the risk judge stopped this head/);
  assert.match(await h.pass(), /a second company's model is asked whether the fault is real/);
  assert.deepEqual(h.armed, [], "the pass that asks never merges");
  assert.deepEqual([h.asked[0]!.mountProvider, h.asked[0]!.tools], ["codex", []]);
  assert.match(h.asked[0]!.prompt, /holds its merge[\s\S]*the retry never ends[\s\S]*while \(true\) retry/);
  assert.deepEqual(labels(h), [["false_alarm", "second_opinion", "gpt-6.2-sol"]]);
  assert.equal(gate(), undefined, "the merge gate itself reads the stop as lifted");
  await h.pass(1, AT + 120_000);
  assert.deepEqual([h.armed, h.closed, h.asked.length], [[1], [], 1]);
});

test("W1-T19179 criterion 2: a confirmed fault sends the task back with the finding, at most twice", async (t) => {
  const h = harness(t, [...stopped(1), ...stopped(2), ...stopped(3)], [REAL, REAL, REAL]);
  await h.pass(1);
  assert.match(h.closed[0]!, /^1: two judges found a fault, so W1-T500 is built again \(1 of 2\):\n- src\/a\.ts:2: it retries for good/);
  assert.deepEqual([h.notes[0]!.author, h.notes[0]!.taskId], ["risk-stop", TASK]);
  assert.match(h.notes[0]!.note, /Build the task again without it, and add a test that fails on it:\n- src\/a\.ts:2/);
  await h.pass(2);
  assert.match(h.closed[1]!, /\(2 of 2\)/);
  await h.pass(3);
  assert.deepEqual([h.closed.length, h.notes.length, h.rows("risk_stop.rebuilt").length], [2, 2, 2], "there is no third rebuild");
  assert.equal(h.rows("risk_stop.drop_asked").length, 1);
  assert.deepEqual(h.armed, []);
});

test("W1-T19179 criterion 3: a fault without a place is asked for once more and only then not real", async (t) => {
  const h = harness(t, [...stopped(1), ...stopped(2)], [NO_PLACE, REAL, NO_PLACE, NO_PLACE]);
  await h.pass(1);
  assert.match(h.asked[1]!.prompt, /Your last answer was refused: the head does not hold the quoted line/);
  assert.equal(labels(h)[0]![0], "confirmed", "named on the second ask, the fault counts");
  await h.pass(2);
  assert.deepEqual([h.asked.length, labels(h)[1]![0]], [4, "false_alarm"]);
});

test("W1-T19179 criterion 3: part of a line that the head holds is a place, so a fault copied short still holds the merge", async (t) => {
  for (const copied of ["(true) retry()", "}"]) {
    const h = harness(t, stopped(1), [REAL.replace("  while (true) retry();", copied)]);
    await h.pass(1);
    assert.deepEqual([h.asked.length, labels(h)[0]![0], h.armed], [1, "confirmed", []], copied);
  }
});

test("W1-T19179 criterion 4: after two rebuilds a machine's task is dropped, and its pull request closes once the record says so", async (t) => {
  const h = harness(t, stopped(3), [REAL]);
  h.notes.push(...[1, 2].map((n) => ({ ts: iso(AT), taskId: TASK, author: "risk-stop", note: `Stopped pull request: ${urlOf(n)}\nfault ${n}` })));
  await h.pass(3);
  const [asked] = h.rows("risk_stop.drop_asked");
  assert.deepEqual([asked!.task_id, asked!.faults, asked!.successor_origin], [TASK, ["src/a.ts:2: it retries for good"], undefined]);
  await h.pass(3, AT + RISK_STOP_RETRY_MS * 2);
  assert.deepEqual([h.closed, h.rows("risk_stop.drop_asked").length, h.asked.length], [[], 1, 1], "open, it keeps the task from being built a fourth time");
  h.task.retirement = "withdrawn";
  await h.pass(3, AT + RISK_STOP_RETRY_MS * 4);
  assert.match(h.closed[0]!, /W1-T500 was dropped after 2 rebuilds/);
  h.task.gone = true;
  assert.equal(h.entries.size, 0);
});

test("W1-T19179 criterion 5: the operator's own task is dropped only when a smaller task replaces it", async (t) => {
  const h = harness(t, stopped(3), [REAL], { task: { author_class: undefined } });
  h.notes.push(...[1, 2].map((n) => ({ ts: iso(AT), taskId: TASK, author: "risk-stop", note: `Stopped pull request: ${urlOf(n)}\nfault ${n}` })));
  await h.pass(3);
  const [[id, raw]] = [...h.entries] as [[string, string]];
  assert.match(raw, /file ONE smaller task[\s\S]*Name W1-T500 as the task it replaces[\s\S]*fault 1[\s\S]*fault 2/);
  const drops = riskStopDropsOf(h.lines);
  assert.equal(drops[0]!.successorOrigin, `feedback#${id}`);

  const root = ownedFixtureDir(t, "risk-stop-drop-").dir;
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  const path = (task: string): string => join(root, "plan", "tasks.d", `${task}-x.yaml`);
  const shard = (task: string, origin: string): string => [`- id: ${task}`, `  title: "Record ${task}"`, "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: auto", "  risk: low",
    "  status: queued", "  attempts: 0", `  origin: "${origin}"`, "  files: [docs/x.md]", "  acceptance:", `    - claim: "${task} is recorded"`, `      proof: "grep: ${task} in docs/x.md"`, ""].join("\n");
  writeFileSync(path(TASK), shard(TASK, "operator"));
  const logs: string[] = [];
  const ports: MachineJudgePorts = { stateDir: join(root, "state"), plan: () => loadPlan(join(root, "plan", "tasks.yaml")), riskJudge: async () => assert.fail("nothing is judged"), writeRoot: root,
    isMerged: () => false, riskStopDrops: async () => drops, stageProposal: () => {}, log: (step, extra) => logs.push(`${step} ${JSON.stringify(extra)}`), clock: fixedClock(AT) };
  assert.equal((await runMachineFilingJudge(ports)).withdrawn, undefined, "no smaller task yet, so it is not dropped");
  writeFileSync(path("W1-T501"), shard("W1-T501", `feedback#${id}`));
  assert.deepEqual((await runMachineFilingJudge(ports)).withdrawn, [TASK], logs.join("\n"));
  const record = readFileSync(path(TASK), "utf8");
  assert.match(record, /retirement: withdrawn {2}# withdrawn after two rebuilds:.*src\/a\.ts:2: it retries for good\. W1-T501 carries the goal on\./);
  assert.match(record, /superseded_by: W1-T501/);
  writeFileSync(path(TASK), shard(TASK, "operator"));
  assert.equal((await runMachineFilingJudge(ports)).withdrawn, undefined, "a record that a person opens again is left alone");
});

test("W1-T19179 criterion 6: only another company's model settles a stop, and without one the stop stands", async (t) => {
  assert.deepEqual([modelCompany("claude-haiku-5-5"), modelCompany("gpt-6.2-sol"), modelCompany("DeepSeek-V4-Flash")], ["anthropic", "openai", "other"]);
  const table = loadMounts(mountsPath(REPO_ROOT));
  const calls = secondOpinionCalls("haiku", table.risk_second_opinion!, table.capabilities);
  assert.deepEqual([...new Set(calls.map((call) => call.provider))], ["codex", "cash"]);
  assert.deepEqual(secondOpinionCalls("gpt-6-luna", table.risk_second_opinion!, table.capabilities), [{ provider: "claude", model: "opus" }]);
  const full = calls.slice(0, -1).map(() => new Error("no room"));
  const h = harness(t, stopped(1), [...full, { text: WRONG, servedModel: "claude-haiku-5-5" }, ...full, { text: WRONG, servedModel: "gpt-6-luna" }]);
  await h.pass();
  assert.deepEqual(h.asked.map((a) => [a.mountProvider, a.model]), calls.map((call) => [call.provider, call.model]));
  assert.deepEqual([labels(h), h.armed], [[], []], "the first judge's own company lifts nothing");
  await h.pass(1, AT + 120_000);
  assert.equal(h.asked.length, calls.length, "asked again only after a while");
  await h.pass(1, AT + RISK_STOP_RETRY_MS * 2);
  assert.deepEqual(labels(h), [["false_alarm", "second_opinion", "gpt-6-luna"]]);

  // Routing served the first judge from OpenAI though its mount says haiku: the second model is then a Claude one.
  const routed = harness(t, stopped(1, { model: "haiku", served_model: "gpt-6-luna" }), [{ text: WRONG, servedModel: "claude-haiku-5-5" }]);
  await routed.pass();
  assert.deepEqual([routed.asked.map((a) => a.mountProvider), labels(routed)], [["claude"], [["false_alarm", "second_opinion", "claude-haiku-5-5"]]]);
  const unnamed = harness(t, stopped(1, { served_model: undefined }), []);
  await unnamed.pass();
  assert.deepEqual([unnamed.asked, unnamed.armed], [[], []], "a stop whose judge nobody can name is not settled");

  const silent = harness(t, stopped(1), ["no line", "no line", "no line", "no line", "no line"]);
  await silent.pass();
  assert.deepEqual([labels(silent), silent.armed, silent.closed], [[], [], []], "an answer nobody can read releases nothing");
});

test("W1-T19179 criterion 6: a stop names the model that answered, not the one its mount asked for", async () => {
  for (const [served, name] of [[{ provider: "codex", servedModel: "gpt-6-luna" }, "gpt-6-luna"], [{ provider: "codex", servedModel: null }, "codex"]] as const) {
    const logged: Row[] = [];
    await runRiskJudge({ change: { description: "a change" }, gatesState: {}, planContext: {} } as unknown as RiskJudgeInput, {
      judge: realRiskJudge({ mount: { model: "haiku", effort: "low", maxTurns: 1, contextBudget: 60_000 } as never, cwd: "/", settingsFile: "s", maxAttempts: 1,
        spawn: (async () => ({ text: "RISK_VERDICT: high\nRISK_CONFIDENCE: 0.9\nRISK_REASON: it retries for good", ...served })) as never }),
      escalate: () => "issue", log: (step, extra) => logged.push({ step, ...extra }),
    });
    assert.equal(logged.find((row) => row.step === "risk_judge.decision")!.served_model, name);
  }
});

test("W1-T19179 criterion 7: the hold, a STOP verdict and a branch no task run owns stay with a person", async (t) => {
  const held = harness(t, [...stopped(1), { ts: iso(AT), run_id: "R", task_id: TASK, step: "automerge.hold_engaged", pr_number: 1, reason: "wait", authority: "interactive-cli", by: "operator" }], []);
  await held.pass();
  const hard = harness(t, stopped(1, { gate_consequence: "STOP" }), []);
  await hard.pass();
  const dry = harness(t, stopped(1), []);
  await dry.pass(1, AT + 60_000, view(1), { dryRun: true });
  assert.deepEqual([held.asked.length, hard.asked.length, dry.asked.length, held.armed.length + hard.armed.length], [0, 0, 0, 0]);

  for (const unowned of [view(1, { headRefName: "feature" }), view(1, { taskId: undefined })]) {
    const other = harness(t, stopped(1), []);
    for (const minutes of [1, 2]) await other.pass(1, AT + minutes * 60_000, unowned);
    assert.deepEqual([other.asked, other.armed, other.closed, other.notes], [[], [], [], []]);
  }

  const unfenced = harness(t, stopped(1), [REAL], { fence: null });
  await unfenced.pass();
  assert.match(await unfenced.pass(1, AT + RISK_STOP_RETRY_MS * 2), /confirms the fault, so the task is built again or dropped/);
  assert.deepEqual([unfenced.closed, unfenced.rows("risk_stop.rebuilt")], [[], []]);
});

test("W1-T19179 criterion 8: the daily summary names each settled stop and each one that held for two hours", async (t) => {
  const h = harness(t, [...stopped(1), ...stopped(2)], [WRONG, REAL]);
  await h.pass(1, AT + 3 * 3_600_000);
  await h.pass(2, AT + 3 * 3_600_000);
  await h.pass(2, AT + 4 * 3_600_000);
  assert.equal(h.rows("risk_stop.overdue").length, 2, "once for each head and day");
  const stop = harness(t, stopped(4, { gate_consequence: "STOP" }), []);
  for (const hours of [1, 3, 20, 28]) await stop.pass(4, AT + hours * 3_600_000);
  assert.deepEqual(stop.rows("risk_stop.overdue").map((row) => row.held_ms), [3 * 3_600_000, 28 * 3_600_000], "a stop only a person may end is named every day");
  const held = harness(t, [...stopped(5), { ts: iso(AT), run_id: "R", task_id: TASK, step: "automerge.hold_engaged", pr_number: 5, reason: "wait", authority: "interactive-cli", by: "operator" }], []);
  await held.pass(5, AT + 3 * 3_600_000);
  assert.deepEqual([held.asked.length, held.rows("risk_stop.overdue").length], [0, 1], "an operator's hold does not hide it");
  for (const blocked of [{ checksState: "red" }, { checksState: "pending" }, { mergeable: "CONFLICTING", mergeState: "dirty" }, { reviewState: "failure" }] as Partial<OpenPrView>[]) {
    const h6 = harness(t, stopped(6), []);
    for (const hours of [1, 3]) await h6.pass(6, AT + hours * 3_600_000, view(6, blocked));
    assert.deepEqual(h6.rows("risk_stop.overdue").map((row) => row.held_ms), [3 * 3_600_000], JSON.stringify(blocked));
  }
  const armed = harness(t, stopped(7), []);
  await armed.pass(7, AT + 3 * 3_600_000, view(7, { autoMergeArmed: true }));
  assert.deepEqual(armed.rows("risk_stop.overdue"), [], "an operator's own arm released it");
  const drop = { ts: iso(AT), step: "risk_stop.drop_asked", task_id: TASK, pr_url: urlOf(3), rebuilds: 2, faults: ["src/a.ts:2: it retries\nfor good"], successor_origin: "feedback#x" };
  const text = renderDigest(summarize([...h.lines, drop] as unknown as LedgerLine[], iso(AT - 1000)));
  assert.match(text, /safety stops: .*pull\/1 still held after 3 hours; .*pull\/1 lifted, no real fault/);
  assert.match(text, /W1-T500 built again after .*pull\/2: src\/a\.ts:2: it retries for good/);
  assert.match(text, /W1-T500 dropped after 2 rebuilds, a smaller task replaces it \(.*pull\/3\): src\/a\.ts:2: it retries for good/);
  assert.doesNotMatch(renderDigest(summarize([], iso(AT))), /safety stops/);
});

test("W1-T19179: a stop the second model lifted is still checked on main once it has merged", async (t) => {
  const h = harness(t, stopped(1), [WRONG]);
  await h.pass();
  assert.deepEqual(labels(h), [["false_alarm", "second_opinion", "gpt-6.2-sol"]]);
  const path = join(ownedFixtureDir(t, "lifted-merged-").dir, "ledger.ndjson");
  const merged = [{ prNumber: 1, prUrl: urlOf(1), state: "merged" as const, at: iso(AT + 60_000) }];
  const save = (rows: Row[]): void => writeFileSync(path, rows.map((row) => `${JSON.stringify({ ...row, pr_url: urlOf(1) })}\n`).join(""));
  save(h.lines);
  assert.deepEqual(sweep.mergedRiskStops(merged, path, fixedClock(AT + 120_000)).map((stop) => [stop.prNumber, stop.findings]), [[1, ["the retry never ends"]]]);
  const own = h.rows("risk_judge.stop_checked")[0]!;
  save([...h.lines, { ...own, decided_by: "main_check" }]);
  assert.deepEqual(sweep.mergedRiskStops(merged, path, fixedClock(AT + 120_000)), [], "main's own label settles it");
});

test("W1-T19179: a request to drop a task outlives a ledger rotation", (t) => {
  const path = join(ownedFixtureDir(t, "drop-rotation-").dir, "ledger.ndjson");
  const asked = { ts: iso(AT), run_id: "R", step: "risk_stop.drop_asked", task_id: TASK, pr_url: urlOf(3), faults: ["f"] };
  const noise = Array.from({ length: MAX_RETAINED_LINES_PER_STEP * 2 }, (_, i) => ({ ts: iso(AT), run_id: "R", task_id: "T", step: "daemon.tick_noise", i }));
  writeFileSync(path, [asked, ...noise].map((row) => `${JSON.stringify(row)}\n`).join(""));
  assert.equal(rotateLedger(path, { ceilingBytes: 10_000, now: () => new Date(AT) }).rotated, true);
  assert.deepEqual(riskStopDropsOf(readLedgerLines(path) as unknown as Row[]), [{ taskId: TASK, prUrl: urlOf(3), faults: ["f"] }]);
});

test("W1-T19179: a ruling says how long its head waited for a judge that could be asked", async () => {
  const pool = sweep.handedOffHeadJudgmentPool();
  assert.equal(pool.unaskedSince.size, 0);
  const seen: Row[] = [];
  const judge = sweep.riskJudgeHandedOffHead(() => ({ input: { change: { description: "a change" }, gatesState: {}, planContext: {} } as never,
    orchestrator: { judge: async () => ({ verdict: "low", availability: "available", confidence: 0.95, reasons: ["fine"] }) as never, escalate: () => "", log: (step, extra) => seen.push({ step, ...extra }) } }));
  await judge(view(1), undefined, { handoff: "pr_open_yield", waitedMs: 90_000 });
  await judge(view(1), undefined, { handoff: "pr_open_yield" });
  assert.deepEqual(seen.filter((r) => r.step === "risk_judge.decision").map((r) => r.judge_waited_ms), [90_000, undefined]);
});

/** A stop that no fix round has seen yet. */
const fresh = (n: number, over: Row = {}): Row[] => stopped(n, over).slice(0, 3);
const UNSURE = { verdict: "low", confidence: 0.6, reasons: ["it could not see the caller"] };
/** The passes of one stopped head, and what each fix round was told. */
function rounds(h: ReturnType<typeof harness>) {
  const told: string[][] = [];
  const dispatchFix = ((_pr: unknown, evidence: { unmetCriteria?: Array<{ reason?: string }> }) => {
    told.push((evidence.unmetCriteria ?? []).map((c) => String(c.reason)));
  }) as unknown as SweepDeps["dispatchFix"];
  let at = AT;
  return { told, pass: () => h.pass(1, (at += 60_000), view(1), { dispatchFix }) };
}

test("W1-T19952: a low-risk stop is asked about before any fix round, and a false alarm is lifted without one", async (t) => {
  const h = harness(t, fresh(1, UNSURE), [WRONG]);
  const r = rounds(h);
  assert.match(await r.pass(), /asked whether the fault is real, before a fix round/);
  assert.deepEqual([labels(h).map(([label]) => label), h.armed], [["false_alarm"], []], "the pass that asks never merges");
  await r.pass();
  assert.deepEqual([r.told, h.armed, h.asked.length, h.closed], [[], [1], 1, []]);
});

test("W1-T19952: a fault that the second model confirms goes to the fix round with its place, and nothing is closed", async (t) => {
  const h = harness(t, fresh(1, UNSURE), [REAL]);
  const r = rounds(h);
  await r.pass();
  assert.deepEqual([labels(h).map(([label]) => label), h.closed, h.notes], [["confirmed"], [], []]);
  await r.pass();
  assert.equal(r.told.length, 1);
  assert.match(r.told[0]![0]!, /src\/a\.ts:2: it retries for good/);
  assert.match(r.told[0]![1]!, /it could not see the caller/);
  assert.deepEqual([h.armed, h.asked.length], [[], 1]);
});

test("W1-T19952: with no usable answer the fix round starts on the next pass", async (t) => {
  for (const replies of [[new Error("no room"), new Error("no room"), new Error("no room")], Array.from({ length: 5 }, () => "I can't tell")] as Reply[][]) {
    const h = harness(t, fresh(1, UNSURE), replies);
    const r = rounds(h);
    await r.pass();
    assert.deepEqual([labels(h).map(([label]) => label), r.told], [["unproven"], []]);
    await r.pass();
    assert.deepEqual([r.told.length, h.armed, h.closed], [1, [], []]);
    assert.match(r.told[0]![0]!, /it could not see the caller/);
  }
});

test("W1-T20658 criterion 1: a high-risk stop is asked about before any fix round, and a false alarm is lifted without one", async (t) => {
  const h = harness(t, fresh(1), [WRONG]);
  const r = rounds(h);
  assert.match(await r.pass(), /asked whether the fault is real, before a fix round/);
  assert.deepEqual([labels(h).map(([label]) => label), h.armed], [["false_alarm"], []], "the pass that asks never merges");
  await r.pass();
  assert.deepEqual([r.told, h.armed, h.asked.length, h.closed], [[], [1], 1, []]);
});

test("W1-T20658 criterion 2: a high-risk fault that the second model confirms goes to the one fix round with its place, and only then back to its task", async (t) => {
  const h = harness(t, fresh(1), [REAL]);
  const r = rounds(h);
  await r.pass();
  assert.deepEqual([labels(h).map(([label]) => label), h.closed, h.notes, r.told], [["confirmed"], [], [], []]);
  await r.pass();
  assert.equal(r.told.length, 1);
  assert.match(r.told[0]![0]!, /src\/a\.ts:2: it retries for good/);
  assert.match(r.told[0]![1]!, /the retry never ends/);
  assert.deepEqual([h.armed, h.asked.length, h.closed], [[], 1, []], "nothing is closed before the round has run");
});

test("W1-T20658 criterion 3: invariant:no-answer-means-the-fix-round — a high-risk stop with no usable answer is not lifted and gets its fix round", async (t) => {
  for (const replies of [[new Error("no room"), new Error("no room"), new Error("no room")], Array.from({ length: 5 }, () => "I can't tell")] as Reply[][]) {
    const h = harness(t, fresh(1), replies);
    const r = rounds(h);
    await r.pass();
    await r.pass();
    assert.deepEqual([r.told.length, h.armed, h.closed], [1, [], []]);
    assert.match(r.told[0]![0]!, /the retry never ends/);
  }
});

test("W1-T19952: a pass with no second model still goes to the fix round first", async (t) => {
  for (const seed of [fresh(1, UNSURE), fresh(1)]) {
    const alone = harness(t, seed, []);
    const told: unknown[] = [];
    await alone.pass(1, AT + 60_000, view(1), { settleStandingStop: undefined, dispatchFix: ((pr: unknown) => { told.push(pr); }) as unknown as SweepDeps["dispatchFix"] });
    assert.deepEqual([told.length, alone.armed], [1, []]);
  }
});

/** One pass of an unsure stop on whose head another fix round runs, and ends while the pass reads the live head (#25560). */
async function passBesideRound(t: TestContext, seed: Row[], replies: Reply[], ends: boolean) {
  const h = harness(t, seed, replies);
  const told: unknown[] = [];
  const runId = `work-fix-dispatch-${TASK}-${ends}-${replies.length}-${seed.length}`;
  sweep.registerChildWork({ runId, kind: "fix-dispatch", taskId: TASK, prNumber: 1, headSha: headOf(1), fixKey: `${TASK}@${headOf(1)}` });
  t.after(() => { sweep.settleChildWork(runId); });
  const extra: Partial<SweepDeps> = {
    dispatchFix: ((pr: unknown) => { told.push(pr); }) as unknown as SweepDeps["dispatchFix"],
    readLiveHeadSha: async () => { if (ends) sweep.settleChildWork(runId); return headOf(1); },
  };
  await h.pass(1, AT + 60_000, view(1), extra);
  return { h, told, end: () => sweep.settleChildWork(runId), next: () => h.pass(1, AT + 120_000, view(1), extra) };
}

test("W1-T20006: an unsure stop gets no fix round when another round on its head ends during the pass", async (t) => {
  const { h, told } = await passBesideRound(t, fresh(1, UNSURE), [WRONG], true);
  assert.deepEqual([told.length, h.rows("parked_pr.remedy").length, h.armed], [0, 0, []]);
});

test("W1-T20006: the second model is asked on the pass after the other round ended", async (t) => {
  const { h, told, end, next } = await passBesideRound(t, fresh(1, UNSURE), [WRONG], false);
  assert.deepEqual([h.asked.length, told.length], [0, 0], "the model is not asked while the other round runs");
  end();
  await next();
  assert.deepEqual([h.asked.length, labels(h).map(([label]) => label), told.length], [1, ["false_alarm"], 0]);
});

test("W1-T20658: a high-risk stop gets no fix round when another round on its head ends during the pass, and is asked about on the next", async (t) => {
  const { h, told, end, next } = await passBesideRound(t, fresh(1), [WRONG], true);
  assert.deepEqual([told.length, h.rows("parked_pr.remedy").length, h.armed], [0, 0, []]);
  end();
  await next();
  assert.deepEqual([h.asked.length, labels(h).map(([label]) => label), told.length], [1, ["false_alarm"], 0]);
});

/** One stopped head through a pass built by the daemon's own hook: what the second model was asked, and the fix rounds started. */
async function daemonPass(t: TestContext, name: "full" | "light", seed: Row[]) {
  const rows = [...seed];
  const asked: Array<[number, boolean | undefined]> = [];
  const fixed: number[] = [];
  await runDaemonSweep(name, { root: ownedFixtureDir(t, `stop-${name}-`).dir, rows, prs: [view(1)], judge: async () => assert.fail("judged again"),
    settleStop: (stop) => { asked.push([stop.prNumber, stop.beforeFix]); },
    dispatchFix: ((pr: OpenPrView) => { fixed.push(pr.prNumber); }) as unknown as SweepDeps["dispatchFix"] });
  return { asked, fixed, taken: rows.filter((row) => row.step === "parked_pr.remedy").length };
}

test("W1-T20022: the light pass asks the second model about an unsure stop before a fix round, as the full pass does", async (t) => {
  for (const name of ["full", "light"] as const) {
    assert.deepEqual(await daemonPass(t, name, fresh(1, UNSURE)), { asked: [[1, true]], fixed: [], taken: 0 }, name);
  }
});

test("W1-T20658: the light pass asks the second model about a high-risk stop before a fix round, as the full pass does", async (t) => {
  for (const name of ["full", "light"] as const) {
    assert.deepEqual(await daemonPass(t, name, fresh(1)), { asked: [[1, true]], fixed: [], taken: 0 }, name);
  }
});

test("W1-T20658 criterion 4: invariant:a-persons-stop-stays-with-a-person — a STOP verdict, an operator's hold and a branch no task run owns are never asked about", async (t) => {
  const hold: Row = { ts: iso(AT), run_id: "R", task_id: TASK, step: "automerge.hold_engaged", pr_number: 1, reason: "wait", authority: "interactive-cli", by: "operator" };
  const cases: Array<[string, Row[], Partial<OpenPrView>]> = [
    ["a STOP verdict", fresh(1, { gate_consequence: "STOP" }), {}],
    ["an operator's hold", [...fresh(1), hold], {}],
    ["a branch no task run owns", fresh(1), { headRefName: "feature/by-hand" }],
  ];
  for (const [label, seed, pr] of cases) {
    const h = harness(t, seed, []);
    await h.pass(1, AT + 60_000, view(1, pr), { dispatchFix: (() => {}) as unknown as SweepDeps["dispatchFix"] });
    assert.deepEqual([h.asked.length, h.armed, h.closed, labels(h)], [0, [], [], []], label);
  }
});
