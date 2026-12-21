import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import type { Config } from "#src/lib/config.js";
import { buildEvalCard, protocolHash, twoProportionSampleSize, type EvalCardTrial } from "#src/lib/eval-card.js";
import { FIX_LEARNINGS_FLOOR, fixLearningsInjection, fixLearningsShadowFields, summarizeFixLearningsInjection } from "#src/lib/fix-learnings-shadow.js";
import { buildLearningsIndex, computeCorpusChurn, DEFAULT_KNOWLEDGE_BUDGET_CHARS, loadLearningsCorpus,
  renderMatchedLearnings, VERIFY_FIRST_NOTE } from "#src/lib/learnings.js";
import { loadProposalRegistry, updateProposalRegistry } from "#src/lib/inbox.js";
import { SKILL_ARM_EPOCH, taskArmWithheld } from "#src/lib/task-arm.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { harnessCommitForShellLessWorker, runFixRung } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
const CHECK = { name: "parseConfig", logTail: "parse failure 14139" };
const FACT = "Inspect the installed parseConfig schema before changing the call.";
const EPOCH = "fix-learnings-shadow-v1";
const DAY = 86_400_000;
const arm = (taskId: string) => taskArmWithheld({ taskId, unit: "fix-learnings", share: 0.25, epoch: EPOCH }) ? "withheld" : "offered";
const taskFor = (want: string) => Array.from({ length: 100 }, (_, i) => `W1-T${i}`).find(id => arm(id) === want)!;

function history(now: number, count = FIX_LEARNINGS_FLOOR * 4): Row[] {
  return Array.from({ length: count }, (_, i) => ({ ts: new Date(now - DAY).toISOString(), step: "fix.learnings_shadow",
    task_id: `W1-T${10000 + i}`, round_id: `round-${i}`, arm: arm(`W1-T${10000 + i}`), selection: "observed",
    matches: [{ id: "parse-schema", kinds: ["symbol", "error"] }] }));
}

function fixture(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "matched-fix-learnings" });
  const now = Date.now();
  const project = join(repo.dir, "repos", "fixture", "learnings");
  mkdirSync(project, { recursive: true });
  const entry = { id: "parse-schema", subsystem: "ci", files: ["schema.ts"], symbols: [CHECK.name],
    fact: FACT, src: "fixture", cited: new Date(now - 2 * DAY).toISOString().slice(0, 10) };
  writeFileSync(join(project, "ci.yaml"), stringify([entry]));
  writeFileSync(join(project, "index.json"), JSON.stringify(buildLearningsIndex(project)));
  const config = { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config;
  const input = { taskId: taskFor("offered"), config, repo: "fixture", failures: [CHECK], review: undefined,
    worktreePath: repo.dir, skillsPart: "", nowMs: now, rows: history(now) };
  const protocol = () => JSON.parse(readFileSync(join(repo.dir, "state", "fix-learnings-protocol.json"), "utf8")) as EvalCardTrial;
  const prepare = () => fixLearningsInjection({ ...input, nowMs: now - 2000 });
  return { repo, now, project, config, input, protocol, prepare };
}

test("W1-T14139 criterion 1: unreachable per-arm floor keeps injection off and names the 28-day reason", async t => {
  const f = fixture(t);
  await f.prepare();
  const low = history(f.now, 1);
  const result = await fixLearningsInjection({ ...f.input, rows: low });
  assert.equal(result.text, "");
  assert.equal(result.fields.injection_enabled, false);
  assert.deepEqual(result.fields.injected_ids, []);
  assert.equal(result.fields.injected_chars, 0);
  assert.match(result.fields.injection_reason, /floor unreachable within 28 days/);
  assert.equal(result.fields.injection_summary?.reachable, false);
  assert.equal(summarizeFixLearningsInjection([...low, ...low, ...low], f.now).matchingTasks, 1);
  assert.equal(summarizeFixLearningsInjection(history(f.now - 30 * DAY), f.now).reachable, false);
  const unobserved = summarizeFixLearningsInjection([], f.now);
  assert.equal(unobserved.projectedWithheld, null);
  assert.match(unobserved.reason, /no observed match rate/);
  const unmatched = history(f.now).map(row => ({ ...row, matches: [] }));
  assert.equal(summarizeFixLearningsInjection(unmatched, f.now).reachable, false);
  const shadow = fixLearningsShadowFields({ run_id: "fixture", task_id: f.input.taskId, pr_number: 42,
    pr_url: "https://github.com/acme/fixture/pull/42", round_id: "fixture:1", attempt: 1, round: "fresh", head_sha: null }, f.input);
  assert.ok(shadow.selection === "observed");
  assert.deepEqual(shadow.matches, [{ id: "parse-schema", kinds: ["symbol"] }]);
});

test("W1-T14139 criterion 2: reachable offered rounds inject matched facts and withheld rounds carry none", async t => {
  const f = fixture(t);
  await f.prepare();
  for (const want of ["offered", "withheld"]) {
    const result = await fixLearningsInjection({ ...f.input, taskId: taskFor(want) });
    assert.equal(result.fields.injection_enabled, true);
    assert.equal(result.fields.arm, want);
    assert.equal(result.fields.injected_chars, result.text.length);
    assert.deepEqual(result.fields.injected_ids, want === "offered" ? ["parse-schema"] : []);
    assert.equal(result.text.includes(FACT), want === "offered");
  }
  const budget = await fixLearningsInjection({ ...f.input, skillsPart: "s".repeat(DEFAULT_KNOWLEDGE_BUDGET_CHARS) });
  assert.equal(budget.text, "");
  assert.deepEqual(budget.fields.injected_ids, []);
  const missing = await fixLearningsInjection({ ...f.input, failures: [{ name: "other", logTail: "unmatched" }] });
  assert.equal(missing.text, "");
  const [entry] = loadLearningsCorpus(f.project);
  writeFileSync(join(f.project, "ci.yaml"), stringify([
    { ...entry, id: "a-large", fact: "large fact ".repeat(700) },
    { ...entry, id: "z-small", fact: "small fact ".repeat(150) },
  ]));
  writeFileSync(join(f.project, "index.json"), JSON.stringify(buildLearningsIndex(f.project)));
  const shared = await fixLearningsInjection({ ...f.input, skillsPart: "s".repeat(DEFAULT_KNOWLEDGE_BUDGET_CHARS - 2000) });
  assert.deepEqual(shared.fields.injected_ids, ["z-small"], "a large fact must not crowd out one that fits beside skills");
  assert.ok(shared.text.includes("small fact"));
});

test("W1-T14139 criterion 3: changed cited source files add the verify-first note inside the shared budget", async t => {
  const f = fixture(t);
  f.repo.git("config", "core.hooksPath", "/dev/null");
  writeFileSync(join(f.repo.dir, "schema.ts"), "export const schema = 2;\n");
  f.repo.git("add", "schema.ts");
  f.repo.git("commit", "--quiet", "-m", "change cited schema");
  await f.prepare();
  const result = await fixLearningsInjection(f.input);
  assert.match(result.text, new RegExp(VERIFY_FIRST_NOTE));
  const entries = loadLearningsCorpus(f.project);
  assert.equal(computeCorpusChurn(entries, f.repo.dir)["parse-schema"], 1);
  assert.equal(renderMatchedLearnings(entries, { "parse-schema": 1 }), result.text);
  assert.match(renderMatchedLearnings(entries, new Map([["parse-schema", " (existing note)"]])), /existing note/);
  const skill = "procedure\n";
  const limited = await fixLearningsInjection({ ...f.input,
    skillsPart: skill.repeat(Math.floor((DEFAULT_KNOWLEDGE_BUDGET_CHARS - result.text.length - 2) / skill.length)) });
  assert.match(limited.text, new RegExp(VERIFY_FIRST_NOTE));
  assert.ok(limited.text.length + 2 <= DEFAULT_KNOWLEDGE_BUDGET_CHARS -
    skill.length * Math.floor((DEFAULT_KNOWLEDGE_BUDGET_CHARS - result.text.length - 2) / skill.length));
  assert.equal(result.fields.injected_chars, result.text.length);
});

function experimentalRows(now: number, hash: string, metric: "green" | "rounds", harmful = true): Row[] {
  return Array.from({ length: 80 }, (_, i) => {
    const id = `W1-T${i}`;
    const offered = arm(id) === "offered";
    const outcome = metric === "green" && offered && harmful ? "red" : "green";
    return [{ ts: new Date(now - 1000).toISOString(), step: "fix.learnings_shadow", task_id: id,
      round_id: `experimental-${i}`, arm: arm(id), selection: "observed", matches: [{ id: "parse-schema", kinds: ["symbol"] }],
      injection_enabled: true, injected_ids: offered ? ["parse-schema"] : [], protocol_hash: hash },
    { step: "fix.learnings_outcome", task_id: id, round_id: `experimental-${i}`, outcome,
      ...(outcome === "green" ? { rounds_to_green: metric === "rounds" && offered && harmful ? 6 : 1 } : {}) }];
  }).flat();
}

test("W1-T14139 criterion 4: either harm estimand stops injection durably and stages one gardener finding", async t => {
  for (const metric of ["green", "rounds"] as const) {
    const f = fixture(t);
    await f.prepare();
    const hash = f.protocol().registeredProtocolHash!;
    const healthy = await fixLearningsInjection({ ...f.input,
      rows: [...f.input.rows, ...experimentalRows(f.now, hash, metric, false)] });
    assert.equal(healthy.fields.injection_enabled, true);
    const noisy = experimentalRows(f.now, hash, metric, false);
    const one = noisy.find(row => row.step === "fix.learnings_outcome" && arm(String(row.task_id)) === "offered")!;
    if (metric === "green") one.outcome = "red";
    else one.rounds_to_green = 2;
    const noise = await fixLearningsInjection({ ...f.input, rows: [...f.input.rows, ...noisy] });
    assert.equal(noise.fields.injection_enabled, true, "a difference within two standard errors keeps injection on");
    const rows = [...f.input.rows, ...experimentalRows(f.now, hash, metric)];
    for (const evidence of [rows, rows, f.input.rows]) {
      const result = await fixLearningsInjection({ ...f.input, rows: evidence });
      assert.equal(result.text, "");
      assert.equal(result.fields.injection_enabled, false);
      assert.deepEqual(result.fields.injected_ids, []);
      assert.match(result.fields.injection_reason, /harm:/);
      assert.match(result.fields.injection_reason, metric === "green" ? /next-head green rate/ : /rounds to green/);
    }
    const findings = loadProposalRegistry(join(f.repo.dir, "state", "inbox-proposals.json"));
    assert.equal(findings.filter(p => p.id === "fix-learnings-harm").length, 1);
    assert.match(findings[0]!.summary, /standard error/);
    updateProposalRegistry(join(f.repo.dir, "state", "inbox-proposals.json"), () => []);
    const handled = await fixLearningsInjection(f.input);
    assert.equal(handled.fields.injection_enabled, false);
    assert.deepEqual(loadProposalRegistry(join(f.repo.dir, "state", "inbox-proposals.json")), []);
  }
});

test("W1-T14139 criterion 5: task-keyed quarter remains withheld and eval-card registration predates injection", async t => {
  const f = fixture(t);
  const first = await f.prepare();
  assert.equal(first.text, "");
  assert.match(first.fields.injection_reason, /waiting for a later round/);
  const protocolText = readFileSync(join(f.repo.dir, "state", "fix-learnings-protocol.json"), "utf8");
  const trial = f.protocol();
  assert.equal(trial.preRegisteredAt, new Date(f.now - 2000).toISOString());
  assert.equal(trial.randomizationUnit, "task");
  assert.deepEqual(trial.plannedAllocation, { offered: 0.75, withheld: 0.25 });
  assert.equal(trial.registeredProtocolHash, protocolHash(trial.protocolText!));
  assert.equal(FIX_LEARNINGS_FLOOR, Math.ceil(twoProportionSampleSize(0.5, 0.6, 0.05, 0.8)));
  let withheld = 0;
  for (let i = 0; i < 32; i++) {
    const taskId = `W1-T${i}`;
    const result = await fixLearningsInjection({ ...f.input, taskId });
    assert.equal(result.fields.injection_enabled, true);
    assert.equal(result.fields.arm, arm(taskId));
    if (result.fields.arm === "withheld") {
      withheld++;
      assert.equal(result.text, "");
    }
    assert.ok(Date.parse(result.fields.pre_registered_at!) < f.now);
  }
  assert.ok(withheld >= 3 && withheld <= 14, `withheld ${withheld}/32`);
  assert.equal(readFileSync(join(f.repo.dir, "state", "fix-learnings-protocol.json"), "utf8"), protocolText);
  const card = buildEvalCard(trial, { assignments: [{ unitId: f.input.taskId, taskId: f.input.taskId,
    arm: "offered", assignedAt: new Date(f.now).toISOString() }], outcomes: [], reviewRows: [], deviations: [] });
  assert.equal(card.preRegistration.precedesFirstAssignment, true);
  assert.equal(card.preRegistration.protocolHash, trial.registeredProtocolHash);
});

test("the production fix lane delivers the selected facts after skills and records the same characters", async t => {
  const f = fixture(t);
  await f.prepare();
  writeFileSync(join(f.repo.dir, "state", "ledger.ndjson"), f.input.rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const skillsDir = join(f.repo.dir, "approved-skills");
  const skillName = ["inspect-schema", "check-schema", "read-schema"].find(name => !taskArmWithheld({
    taskId: f.input.taskId, unit: name, epoch: SKILL_ARM_EPOCH, share: 0.25 }))!;
  mkdirSync(join(skillsDir, skillName), { recursive: true });
  writeFileSync(join(skillsDir, skillName, "SKILL.md"),
    `---\nname: ${skillName}\ndescription: inspect schemas\napplies-to: fix\n---\nInspect the current schema.\n`);
  const rows = [...f.input.rows];
  mkdirSync(join(f.repo.dir, "state"), { recursive: true });
  writeFileSync(join(f.repo.dir, "state", "ledger.ndjson"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  await fixLearningsInjection({ ...f.input, nowMs: f.now - 2000, protocolInGitMetadata: true });
  const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };
  const head = f.repo.git("rev-parse", "HEAD");
  const pushed = "b".repeat(40);
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "", floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "failure" };
  let prompt = "";
  await withGhShim([{ when: "", stdout: "{}" }], () => runFixRung({
    taskId: f.input.taskId, runId: "injection-production", task: { id: f.input.taskId, title: "repair parseConfig", files: ["schema.ts"] },
    prUrl: "https://github.com/acme/fixture/pull/42", branch: `run-${f.input.taskId}-1`, worktreePath: f.repo.dir,
    initialSessionId: "fixture", mount, settingsFile: join(f.repo.dir, "settings.json"), config: f.config,
    budgetUsd: 10, strikeCap: 1, initialReview: review, ciFailures: [CHECK],
    reviewBase: { owner: "acme", repo: "fixture", headCheckoutDir: f.repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      spawn: async args => { prompt = args.prompt; return { text: "FIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(ci): repair schema",
        sessionId: "fixture", costUsd: 0, numTurns: 1, blocks: [], stderr: "", subtype: "success", isError: false,
        apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
        compactionEvents: [], qualitySuspect: false } satisfies WorkerResult; },
      push: () => {}, readRemoteBranchHead: async () => pushed,
      waitForCiGreen: async () => ({ state: "green", sha: pushed }),
      runReview: async () => ({ ...review, state: "success" }), fetchPrBody: async () => "REPORT",
      fetchPrDiffFiles: async () => ["schema.ts"], fetchCiFailures: async () => [],
      issues: { create: () => "https://github.com/acme/fixture/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(f.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ ts: new Date().toISOString(), task_id: f.input.taskId, step, ...extra }); },
      say: () => {}, account: result => result, approvedSkillsDir: skillsDir,
      worktreeHasUncommittedChanges: () => true,
      harnessCommitForShellLessWorker: input => harnessCommitForShellLessWorker(input, {
        commit: () => ({ committed: true, sha: pushed, undeclared: [] }), ahead: () => 1 }),
    },
  }));
  assert.ok(prompt.includes(FACT));
  assert.ok(prompt.indexOf(`## skill: ${skillName}`) >= 0);
  assert.ok(prompt.indexOf(FACT) > prompt.indexOf(`## skill: ${skillName}`));
  const recorded = rows.find(row => row.step === "fix.learnings_shadow" && row.injection_enabled === true);
  assert.ok(recorded);
  assert.deepEqual(recorded.injected_ids, ["parse-schema"]);
  assert.equal(recorded.injected_chars, FACT.length + "-  [src: learnings#parse-schema]".length);
});

test("the default history reader uses persisted shadow rows and unavailable inputs fail closed", async t => {
  const f = fixture(t);
  await f.prepare();
  writeFileSync(join(f.repo.dir, "state", "ledger.ndjson"), f.input.rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const live = await fixLearningsInjection({ ...f.input, rows: undefined });
  assert.equal(live.fields.injection_enabled, true);
  assert.ok(live.text.includes(FACT));
  writeFileSync(join(f.project, "ci.yaml"), "[invalid");
  const invalid = await fixLearningsInjection(f.input);
  assert.equal(invalid.text, "");
  assert.match(invalid.fields.injection_reason, /selection unavailable/);
  writeFileSync(join(f.repo.dir, "state", "fix-learnings-protocol.json"), "{}");
  const changed = await fixLearningsInjection(f.input);
  assert.equal(changed.fields.injection_enabled, false);
  assert.match(changed.fields.injection_reason, /protocol unavailable or changed/);
});

test("unreadable registration, incomplete history and an unreadable harm latch withhold learning text", async t => {
  const locked = fixture(t);
  const missingRoot = await fixLearningsInjection({ ...locked.input, config: {} as Config });
  assert.equal(missingRoot.fields.injection_enabled, false);
  assert.match(missingRoot.fields.injection_reason, /injection unavailable:/);
  const state = join(locked.repo.dir, "state");
  mkdirSync(state, { recursive: true });
  symlinkSync("/proc/kcore", join(state, "fix-learnings-protocol.json"));
  const refused = await fixLearningsInjection(locked.input);
  assert.equal(refused.fields.injection_enabled, false);
  assert.match(refused.fields.injection_reason, /injection unavailable:.*EACCES/);
  const torn = fixture(t);
  await torn.prepare();
  writeFileSync(join(torn.repo.dir, "state", "ledger.ndjson"), '{"step":"fix.learnings_shadow"\n');
  const incomplete = await fixLearningsInjection({ ...torn.input, rows: undefined });
  assert.equal(incomplete.text, "");
  assert.match(incomplete.fields.injection_reason, /history incomplete/);
  mkdirSync(join(torn.repo.dir, "state", "fix-learnings-harm.json"));
  const latch = await fixLearningsInjection(torn.input);
  assert.equal(latch.text, "");
  assert.match(latch.fields.injection_reason, /injection unavailable:.*EISDIR/);
});

test("a failed gardener staging still latches harm before a later attempt retries the finding", async t => {
  const f = fixture(t);
  await f.prepare();
  const inbox = join(f.repo.dir, "state", "inbox-proposals.json");
  mkdirSync(inbox);
  const rows = [...f.input.rows, ...experimentalRows(f.now, f.protocol().registeredProtocolHash!, "green")];
  const stopped = await fixLearningsInjection({ ...f.input, rows });
  assert.equal(stopped.fields.injection_enabled, false);
  assert.equal(stopped.text, "");
  assert.match(stopped.fields.injection_reason, /injection unavailable:/);
  assert.match(readFileSync(join(f.repo.dir, "state", "fix-learnings-harm.json"), "utf8"), /harm:/);
  rmdirSync(inbox);
  const retried = await fixLearningsInjection(f.input);
  assert.equal(retried.fields.injection_enabled, false);
  assert.equal(loadProposalRegistry(inbox).filter(p => p.id === "fix-learnings-harm").length, 1);
});
