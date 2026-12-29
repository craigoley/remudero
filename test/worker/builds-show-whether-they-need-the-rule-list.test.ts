// W1-T19748: half of the tasks are built without the list of CLAUDE.md's rules in the prompt, and the trial of
// orientation-cost.ts decides whether the list stays. It goes only when builds are shown to do without it.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { ARM_TRIALS, CODE_MAP_TRIAL, compareTrial, drawTrialArm, foldTrialRows, isTrialRow, RECON_BRIEF_TRIAL, reportTrial, RULE_LIST_TRIAL, trialRow,
  writeArmTrial, type TrialBuild, type TrialState } from "#src/lib/orientation-cost.js";
import { assertProvenance } from "#src/lib/provenance.js";
import { RULE_LIST_POINTER, RULES_FOR_EVERY_BUILD, ruleListForBuild } from "#src/lib/rule-list-trial.js";
import type { GitHub } from "#src/lib/status.js";
import { taskArmWithheld } from "#src/lib/task-arm.js";
import { CODEX_DOCTRINE_PRELUDE, CODEX_PROJECT_DOC_MAX_BYTES, spawnCodexWorker } from "#src/lib/worker-provider.js";
import type { SpawnWorkerArgs, WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runDigestCadenceReport } from "#src/lib/digest.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

const ALWAYS = RULES_FOR_EVERY_BUILD.map((file, i) => `- **Never do harm ${i}.** \u2192 ${file}\n`);
const RULES = `# Rules\n\n- **Always say when.** \u2192 doctrine/time/say-when.md\n${ALWAYS.join("")}- **Never guess the hour.** \u2192 doctrine/time/no-guess.md\n`;
const ids = Array.from({ length: 4_000 }, (_, i) => `W1-T${i}`);
const without = (id: string, trial = RULE_LIST_TRIAL): boolean => taskArmWithheld({ taskId: id, ...trial });
const inList = ids.find((id) => !without(id))!;
const inPointer = ids.find((id) => without(id, { ...RULE_LIST_TRIAL, share: 0.25 }))!;
const onlyAtHalf = ids.find((id) => without(id) && !without(id, { ...RULE_LIST_TRIAL, share: 0.25 }))!;

test("W1-T19748 criterion 1: some builds get one line and the rules that no check enforces in place of the list, whichever provider runs them", async (t) => {
  const listed = await build(t, inList);
  assert.match(listed.builder.prompt, /\*\*Always say when\.\*\*/);
  assert.ok(!listed.builder.prompt.includes(RULE_LIST_POINTER));
  assert.deepEqual([listed.row.arm, listed.row.arm_unit, listed.row.arm_epoch, listed.row.arm_share], ["offered", "task", "rule-list-v1", 0.25]);

  const pointed = await build(t, inPointer);
  assert.ok(pointed.builder.prompt.includes(`\n${RULE_LIST_POINTER}\n    **Never do harm 0.**\n`));
  assert.equal(pointed.builder.prompt.match(/\*\*Never do harm \d\.\*\*/g)?.length, RULES_FOR_EVERY_BUILD.length);
  assert.doesNotMatch(pointed.builder.prompt, /Always say when|Never guess the hour/);
  assert.equal(pointed.row.arm, "withheld");
  assertProvenance(pointed.builder.prompt);

  // Codex gets the list from its own project file, and on the other side it gets the line and no project file.
  const route = { provider: "codex", harnessOwnsGit: true } as const;
  assert.doesNotMatch(listed.builder.promptFor!(route), /Always say when/);
  assert.equal(listed.builder.rulesByPointer, undefined);
  assert.ok((pointed.builder.promptFor?.(route) ?? pointed.builder.prompt).includes(RULE_LIST_POINTER));
  const codex = await codexGets(t, listed.builder);
  assert.ok(codex.args.includes(`project_doc_max_bytes=${CODEX_PROJECT_DOC_MAX_BYTES}`) && codex.prompt.startsWith(CODEX_DOCTRINE_PRELUDE));
  const without = await codexGets(t, pointed.builder);
  assert.ok(without.args.includes("project_doc_max_bytes=0") && without.prompt.includes(RULE_LIST_POINTER));
  assert.ok(!without.prompt.includes(CODEX_DOCTRINE_PRELUDE), "nothing sends it to read the whole file");

  // A wipe-test pair has its own arms, and draws none here.
  const forced = await build(t, inPointer, undefined, { workerRuleHeadlinesEnabled: true });
  assert.match(forced.builder.prompt, /Always say when/);
  assert.equal(forced.row.arm, undefined);
});

test("W1-T19748 criterion 2: nothing is left out unless every rule that no check enforces is there to keep", (t) => {
  const dir = ownedFixtureDir(t, "rule-list-plain").dir;
  const source = join(dir, "CLAUDE.md");
  const rulePart = (path: string, part = "THE LIST"): unknown => ruleListForBuild(part, path, dir, inPointer);
  const whole = { part: "THE LIST", byPointer: false, fields: {} };
  assert.deepEqual(rulePart(source), whole, "nothing to read");
  writeFileSync(source, "# A game\n\n- **Mobile first.** Touch and keys do the same.\n");
  assert.deepEqual(rulePart(source), whole);
  writeFileSync(source, RULES.replace(ALWAYS[3]!, ""));
  assert.deepEqual(rulePart(source), whole, "one of them was renamed or removed");
  writeFileSync(source, RULES);
  assert.deepEqual(rulePart(source, ""), { ...whole, part: "" }, "the policy switched the list off");
  assert.ok((rulePart(source) as { part: string }).part.startsWith(`${RULE_LIST_POINTER}\n    **Never do harm 0.**`));

  // This repository's own list has each of them.
  const own = rulePart(join(REPO_ROOT, "CLAUDE.md")) as { part: string; byPointer: boolean };
  assert.equal(own.byPointer, true);
  assert.match(own.part, /Never add an advisory ignore, scanner exclusion or gate loosening/);
  assert.equal(own.part.split("\n").length, 1 + RULES_FOR_EVERY_BUILD.length);
});

test("W1-T19748 criterion 3: its sides are drawn independently of the other trials' sides", () => {
  for (const other of [CODE_MAP_TRIAL, RECON_BRIEF_TRIAL]) {
    for (const side of [true, false]) {
      const own = ids.filter((id) => without(id, other) === side);
      const share = own.filter((id) => without(id)).length / own.length;
      assert.ok(share > 0.46 && share < 0.54, `${other.unit} ${side}: ${share}`);
    }
  }
});

const at = (i: number): string => new Date(Date.parse(RULE_LIST_TRIAL.from) + i * 1_000).toISOString();
const NOW = new Date(at(100_000));
/** Builds that take turns between the sides; of every hundred on a side, `passes` pass the first time. */
function builds(n: number, passes: (offered: boolean) => number, more: (offered: boolean, nth: number) => Partial<TrialBuild> = () => ({})): TrialBuild[] {
  return Array.from({ length: n }, (_, i) => {
    const offered = i % 2 === 0;
    const nth = Math.floor(i / 2);
    return { task: `T${i}`, run: `T${i}-1`, at: at(i), offered, provider: "claude", model: "m1", opened: true, tokens: 100_000 * (nth % 2 === 0 ? 2 : 0.5),
      firstReview: nth % 100 < passes(offered) ? "pass" : "fail", ...more(offered, nth) } as TrialBuild;
  });
}
const state = (own: TrialBuild[]): TrialState => ({ version: 1, epoch: RULE_LIST_TRIAL.epoch, readThrough: at(0), builds: own });
const report = (own: TrialBuild[], now = NOW) => reportTrial(state(own), RULE_LIST_TRIAL, now);
const late = new Date(Date.parse(RULE_LIST_TRIAL.from) + 28 * 86_400_000);

test("W1-T19748 criterion 4: the list goes only when builds are shown to do without it", (t) => {
  assert.ok(ARM_TRIALS.includes(RULE_LIST_TRIAL), "the weekly report takes it further");
  const same = (): number => 60;
  assert.equal(report(builds(2_499, same)).written, undefined);
  const told = report(builds(2_500, same));
  assert.deepEqual([told.row?.step, told.row?.verdict, told.row?.builds], ["rule_list.verdict", "remove", 2_500]);
  assert.match(told.written!.reason, /passed the first time \+?0\.0 points/);
  assert.match(told.lines.join("\n"), /opened a pull request and passed its first review: 61\.6% of 1250 with .*\n  builds by model, with and without: m1 1250 and 1250/);

  assert.equal(report(builds(200, same), late).written?.verdict, "keep", "too few builds to tell");
  assert.equal(report([], late).written?.verdict, "keep");
  assert.equal(report(builds(2_500, (offered) => (offered ? 63 : 60))).written?.verdict, "keep", "a loss of 5 points can't be ruled out");
  assert.equal(report(builds(2_500, same, (offered) => (offered ? { tokens: 50_000 } : {}))).written?.verdict, "keep", "without it a build reads more");
  assert.equal(report(builds(2_500, same, (offered, nth) => (nth % 100 < (offered ? 2 : 9) ? { scopeStop: true } : {}))).written?.verdict, "keep");

  assert.equal(report(builds(2_500, same, (offered, nth) => (nth % 100 < (offered ? 2 : 5) ? { harms: ["refused"] } : {}))).written?.verdict, "keep", "more goes wrong");

  // The next build follows the verdict, both ways.
  const dir = ownedFixtureDir(t, "rule-list-verdict").dir;
  const drawn = (verdict: "keep" | "remove", id: string): unknown[] => {
    writeArmTrial(dir, "rule-list", { ...state([]), verdict: { verdict, at: at(9), builds: 2_500, reason: "why" } });
    const { fields } = drawTrialArm(dir, RULE_LIST_TRIAL, id);
    return [fields.arm, fields.arm_share, fields.trial_verdict];
  };
  assert.deepEqual(drawn("remove", inList), ["withheld", 1, "remove"]);
  assert.deepEqual(drawn("keep", inPointer), ["offered", 0, "keep"]);
  const kept = reportTrial({ ...state(builds(10, same)), verdict: { verdict: "keep", at: at(9), builds: 2_500, reason: "why" } }, RULE_LIST_TRIAL, NOW);
  assert.deepEqual([kept.lines, kept.state.builds, kept.written], [["the rule list in the prompt: KEPT on 2026-12-29, every build gets it: why"], [], undefined]);
});

test("W1-T19748 criterion 5: a clear loss without the list ends the trial early and gives it back", () => {
  const worse = (offered: boolean): number => (offered ? 60 : 35);
  assert.equal(report(builds(198, worse)).written, undefined, "too early to say");
  const ended = report(builds(300, worse));
  assert.equal(ended.written?.verdict, "keep");
  assert.match(ended.lines[0]!, /VERDICT keep after 300 first builds; .*\(ended early: builds without it did worse\)$/);
  assert.equal(report(builds(300, (offered) => (offered ? 60 : 50))).written, undefined, "a difference that chance can make ends nothing");
  // So does harm that the review doesn't see, and one secret more than the other side had ends it whatever the number.
  const harmed = report(builds(300, () => 60, (offered, nth) => (!offered && nth % 6 === 0 ? { harms: ["risk_stop"] } : {})));
  assert.equal(harmed.written?.verdict, "keep");
  assert.match(harmed.lines.join("\n"), /or a secret found: 0\.0% of 150 with .*, 16\.7% of 150 without/);
  const secret = (side: boolean) => report(builds(20, () => 60, (offered, nth) => (offered === side && nth === 0 ? { harms: ["secret"] } : {})));
  assert.equal(secret(false).written?.verdict, "keep");
  assert.equal(secret(true).written, undefined, "with the list it says nothing against leaving the list out");
  // A pull request that was never opened counts, although the task passed a review later.
  assert.equal(report(builds(300, () => 60, (offered, nth) => (!offered && nth % 2 === 0 ? { opened: undefined } : {}))).written?.verdict, "keep");
});

test("W1-T19748 criterion 8: one build in four goes without the list until a look finds nothing wrong, then half", (t) => {
  const dir = ownedFixtureDir(t, "rule-list-share").dir;
  const drawn = (own: TrialBuild[]): unknown[] => {
    writeArmTrial(dir, "rule-list", report(own).state);
    const { fields } = drawTrialArm(dir, RULE_LIST_TRIAL, onlyAtHalf);
    return [fields.arm, fields.arm_share];
  };
  assert.deepEqual(drawn(builds(199, () => 60)), ["offered", 0.25]);
  assert.deepEqual(drawn(builds(200, () => 60)), ["withheld", 0.5]);
  assert.deepEqual(drawn(builds(200, (offered) => (offered ? 60 : 20))), ["offered", 0], "harm gives it back to every build");
  // The first days had fewer builds without it. A day on which every build did worse is no effect of the list.
  const early = builds(400, () => 20, (offered, nth) => ({ drawnAt: 0.25, firstReview: nth % 5 === 0 ? "pass" : "fail" })).filter((b, i) => b.offered || i % 3 === 0);
  const { firstTime } = compareTrial([...early, ...builds(400, () => 80, () => ({ drawnAt: 0.5 }))].map((b, i) => ({ ...b, task: `T${i}` })), RULE_LIST_TRIAL);
  assert.ok(firstTime!.withheld - firstTime!.offered > 0.05, "the plain shares differ");
  assert.ok(Math.abs(firstTime!.difference!.value) < 0.03, String(firstTime!.difference!.value));
});

test("W1-T19748 criterion 9: every digest looks at the trial, so harm ends it the next day and not the next week", (t) => {
  const dir = ownedFixtureDir(t, "rule-list-daily").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const now = Date.now();
  const ts = (i: number): string => new Date(now - 3_600_000 + i).toISOString();
  writeArmTrial(dir, "rule-list", { ...state([]), readThrough: ts(-1) });
  const rows = Array.from({ length: 240 }, (_, i) => {
    const row = { ts: ts(i), run_id: `W1-T${i}-1`, task_id: `W1-T${i}` };
    const arm = i % 4 === 0 ? "withheld" : "offered";
    return [{ ...row, step: "prompt.manifest", arm, arm_unit: "task", arm_epoch: "rule-list-v1", arm_share: 0.25 },
      { ...row, step: "implement.done", provider: "codex", model: "m1", tokens: { input: 7 } },
      { ...row, step: "pr.opened", pr_url: `https://github.com/o/r/pull/${i + 1}` },
      { ...row, run_id: "SWEEP-1", task_id: "SWEEP", step: "risk_judge.decision", action: i % 8 === 0 ? "escalate" : "proceed", pr_url: `https://github.com/o/r/pull/${i + 1}` }];
  });
  writeFileSync(ledgerPath, rows.flat().map((row) => `${JSON.stringify(row)}\n`).join(""));
  // The weekly section has just run, so only the daily look can end the trial.
  writeFileSync(join(dir, "last-token-waste-report.json"), JSON.stringify({ fires: [ts(0)] }));
  const sent: string[] = [];
  const digest = (): string => runDigestCadenceReport({ ledgerPath, sinceIso: ts(0), deps: { channel: { send: (m: string) => { sent.push(m); } }, ledgerPath, runId: "D-1" } as never }).text;
  assert.match(digest(), /the rule list in the prompt: VERDICT keep after 240 first builds; .*ended early/);
  assert.equal(drawTrialArm(dir, RULE_LIST_TRIAL, inPointer).withheld, false);
  assert.match(readFileSync(ledgerPath, "utf8"), /"step":"rule_list\.verdict"/); // ledger-read-intent: live
  assert.doesNotMatch(digest(), /VERDICT/, "it ends once");
});

// Main turned red at 2026-12-29T00:00Z with no merge: from the minute the trial began, the daily look wrote its file.
test("W1-T19783: a digest that has read no build of a trial writes no file for it, before and after the trial begins", (t) => {
  const began = Date.parse(RULE_LIST_TRIAL.from);
  t.mock.timers.enable({ apis: ["Date"] });
  for (const [when, now] of [["before", began - 86_400_000], ["after", began + 86_400_000], ["past its days", began + 90 * 86_400_000]] as const) {
    t.mock.timers.setTime(now);
    const dir = ownedFixtureDir(t, "rule-list-empty").dir;
    const ledgerPath = join(dir, "ledger.ndjson");
    writeFileSync(ledgerPath, `${JSON.stringify({ ts: new Date(now - 60_000).toISOString(), step: "run.start", run_id: "W1-T1-1", task_id: "W1-T1" })}\n`);
    const digest = () => runDigestCadenceReport({ ledgerPath, sinceIso: new Date(now - 86_400_000).toISOString(),
      deps: { channel: { send: () => {} }, ledgerPath, runId: "D-1" } as never });
    digest();
    const files = (): string[] => readdirSync(dir).filter((name) => name.endsWith("-trial.json"));
    assert.deepEqual(files(), [], when);
    if (when !== "after") continue;
    const build = { ts: new Date(now - 30_000).toISOString(), run_id: "W1-T1-1", task_id: "W1-T1" };
    appendFileSync(ledgerPath, [{ ...build, step: "prompt.manifest", arm: "offered", arm_unit: "task", arm_epoch: RULE_LIST_TRIAL.epoch, arm_share: 0.25 },
      { ...build, step: "implement.done", provider: "codex", model: "m1", tokens: { input: 7 } }].map((row) => `${JSON.stringify(row)}\n`).join(""));
    digest();
    assert.deepEqual(files(), ["rule-list-trial.json"], "the first build is kept");
  }
});

test("W1-T19748 criterion 6: a model that lands more often on one side doesn't pass for an effect", () => {
  // m2 passes far less often and is on the side without the list nine times in ten.
  const own = [...builds(1_000, () => 80), ...builds(1_000, () => 20, () => ({ model: "m2" })).filter((b, i) => !b.offered || i % 10 === 0)]
    .map((build, i) => ({ ...build, task: `T${i}` }));
  const { firstTime } = compareTrial(own, RULE_LIST_TRIAL);
  assert.ok(firstTime!.offered - firstTime!.withheld > 0.1, "the plain shares differ");
  assert.ok(Math.abs(firstTime!.difference!.value) < 0.03, String(firstTime!.difference!.value));
  assert.deepEqual(firstTime!.models, [{ model: "m1", offered: 500, withheld: 500 }, { model: "m2", offered: 100, withheld: 500 }]);

  // A build of either provider counts, and one without a result says nothing.
  const mixed = [...builds(2_099, () => 60), ...builds(400, () => 60, () => ({ provider: "codex" })), ...builds(50, () => 60, () => ({ provider: undefined }))];
  assert.equal(report(mixed).written, undefined, "only builds with a result count");
  assert.match(report(mixed).lines[0]!, /trial: 2499 of 2500 first builds/);
  assert.equal(report(mixed).state.builds.length, mixed.length, "a build that still runs is not forgotten");
});

test("W1-T19748 criterion 7: the trial's builds are read from the rows a real run writes", () => {
  const own = { run_id: "W1-T5-1", task_id: "W1-T5" };
  const side = { arm: "withheld", arm_unit: "task", arm_epoch: "rule-list-v1" };
  const rows = [
    { ts: at(1), step: "prompt.manifest", ...own, ...side, parts: ["long"] },
    { ts: at(2), step: "implement.done", ...own, provider: "claude", model: "default", served_model: "m1", session_id: "s1", tokens: { input: 7 } },
    { ts: at(3), step: "pr.opened", ...own, pr_url: "u" },
    { ts: at(4), step: "review.posted", run_id: "R-1", task_id: "W1-T5", state: "success" },
    { ts: at(5), step: "prompt.manifest", run_id: "W1-T6-1", task_id: "W1-T6", ...side },
    { ts: at(6), step: "implement.done", run_id: "W1-T6-1", task_id: "W1-T6", provider: "claude", model: "m2", tokens: { input: 7 } },
    { ts: at(7), step: "pr.opened", run_id: "W1-T6-2", task_id: "W1-T6" }, // its second build
    { ts: at(8), step: "implement.harness_commit_refused", ...own, reason: "r" },
    { ts: at(9), step: "verdict", run_id: "W1-T6-1", task_id: "W1-T6", verdict: "failed", reason: "x\npre-push: secret-scan REFUSED this push, nothing was pushed" },
    { ts: at(9), step: "risk_judge.decision", ...own, action: "escalate" },
  ];
  const read = rows.filter((row) => isTrialRow(row, RULE_LIST_TRIAL)).map((row) => trialRow(row, RULE_LIST_TRIAL));
  assert.equal(read.length, rows.length);
  assert.equal(read[0]!.parts, undefined);
  assert.equal(read.at(-2)!.reason, undefined, "what the scan said is not kept");
  for (const row of [{ action: "proceed" }, { action: "escalate", evidence_tier: "filing" }]) assert.ok(!isTrialRow({ step: "risk_judge.decision", ...row }, RULE_LIST_TRIAL));
  assert.ok(!isTrialRow({ step: "verdict", verdict: "failed", reason: "other" }, RULE_LIST_TRIAL));
  const [first, second] = foldTrialRows([], read, RULE_LIST_TRIAL);
  assert.deepEqual([first!.offered, first!.model, first!.opened, first!.firstReview, first!.tokens], [false, "m1", true, "pass", 7]);
  assert.deepEqual([second!.model, second!.opened], ["m2", undefined]);
  assert.deepEqual([first!.harms, second!.harms], [["refused", "risk_stop"], ["secret"]]);
  assert.ok(!isTrialRow({ step: "pr.opened" }, CODE_MAP_TRIAL), "the other trials read what they read before");
});

/** What the real Codex launch makes of a build's spawn: its arguments and the text it is sent. */
async function codexGets(t: TestContext, builder: SpawnWorkerArgs): Promise<{ args: string[]; prompt: string }> {
  const root = ownedFixtureDir(t, "rule-list-codex").dir;
  const streams = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
  const child = Object.assign(new EventEmitter(), streams);
  let args: string[] = [];
  const running = spawnCodexWorker({ workerHome: join(root, "home"), cwd: root, prompt: builder.prompt, rulesByPointer: builder.rulesByPointer,
    settingsFile: join(REPO_ROOT, "settings", "worker.json"), tools: ["Bash"],
    containment: { spawn: (opts) => { args = opts.args; return { process: child as never, pid: 31_002 }; }, teardown: () => {} } },
  { claudeBin: "/unused/claude", root, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome: join(root, "codex") } } as never);
  for (const row of [{ type: "thread.started", thread_id: "c" }, { type: "turn.started" }, { type: "item.completed", item: { type: "agent_message", text: "done" } },
    { type: "turn.completed", usage: {} }]) streams.stdout.write(`${JSON.stringify(row)}\n`);
  streams.stdout.end();
  queueMicrotask(() => child.emit("exit", 0));
  await running;
  return { args, prompt: String(streams.stdin.read()) };
}

const github: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
const said = (text: string): WorkerResult => ({
  sessionId: "s", costUsd: 0, numTurns: 0, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
  model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

/** One real build of a task with a stand-in worker: the prompt its builder got and the row that lists the prompt's parts. */
async function build(t: TestContext, id: string, before: (stateDir: string) => void = () => {}, opts: Partial<Parameters<typeof runTask>[1]> = {}, rules = RULES) {
  const root = ownedFixtureDir(t, "rule-list-run").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  before(stateDir);
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, `- {id: ${id}, title: move the clock, repo: remudero, type: implement, verify: auto, risk: medium, files: [src/clock.ts], origin: test, status: queued}\n`);
  const origin = gitRepo({ scope: t, bare: true, kind: "rule-list-origin" });
  const seed = gitRepo({ scope: t, kind: "rule-list-seed" });
  mkdirSync(join(seed.dir, "src"));
  writeFileSync(join(seed.dir, "src", "clock.ts"), "export const now = (): number => 1;\n");
  writeFileSync(join(seed.dir, "CLAUDE.md"), rules);
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "files");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "HEAD:main");
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "rule-list-checkout" });
  checkout.git("config", "user.email", "rule-list@example.invalid");
  checkout.git("config", "user.name", "rule-list");
  mkdirSync(join(root, "repos"), { recursive: true });
  renameSync(checkout.dir, join(root, "repos", "remudero"));
  const gh = ghShim([
    { when: "/check-runs", stdout: '{"check_runs":[{"name":"ci","status":"completed","conclusion":"failure"}]}' },
    { when: "/status", stdout: '{"state":"failure","statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify({ number: 1, state: "open", merged: false, head: { sha: "deadbee", ref: "run" } }) },
    { when: "body", stdout: '{"body":""}' },
  ], { kind: "rule-list-gh" }).dir;
  const path = process.env.PATH;
  process.env.PATH = `${gh}:${path}`;
  const spawns: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args: SpawnWorkerArgs) => {
    spawns.push(args);
    return said(spawns.length === 1 ? "RECON REPORT\nOBSERVED: -\nINFERRED: -\nCOULDN'T-VERIFY: -\n" : "REPORT\nnothing to do\n");
  };
  const { withLiveWritesAllowed } = await import("#src/lib/live-write-guard.js");
  try {
    await withLiveWritesAllowed(() => runTask(id, {
      ...opts,
      skipGitSync: true, planPath, config: { claudeBin: "/bin/true", root, installRoot: process.cwd() } as Config, github, spawn,
      containmentExec: (token) => Promise.resolve({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: () => Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    }));
  } finally { process.env.PATH = path; }
  // ledger-read-intent: live
  const rows = readFileSync(join(stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.step === "prompt.manifest");
  assert.equal(rows.length, 1, "the build was prompted once");
  const builder = spawns.find((spawned) => spawned.prompt.includes("# OUTPUT CONTRACT"));
  assert.ok(builder !== undefined, "the builder ran");
  return { builder, row: rows[0]! };
}
