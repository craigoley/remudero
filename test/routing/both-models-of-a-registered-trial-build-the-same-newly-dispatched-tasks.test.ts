/** A trial with `"pairedBuilds": true` has both its models build each newly dispatched task in sealed copies that cannot read the live build. */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { evaluateModelTrial, modelTrialPublication, MODEL_TRIAL_BUILD_STEP, MODEL_TRIAL_RESULT_STEP, parseModelTrials, type ModelTrial } from "#src/lib/model-trial.js";
import { availableMemoryMib, buildingTrial, runTrialBuildPair, trialBuildDispatcher, trialBuildOrder, trialBuildSettings, type TrialBuildInput } from "#src/lib/model-trial-builds.js";
import { gradeHeadOffLoop, type PairedAttemptRequest, type PairedAttemptResult } from "#src/lib/paired-trial.js";
import type { AcceptanceCriterion, Task } from "#src/lib/plan.js";
import { providerEligibility, type ProviderCapacity } from "#src/lib/worker-provider.js";
import { startWorkerEgressProxy, CONSOLE_HOST, workerHeadroomTiming, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "balanced", pairedBuilds: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2026-04-11" },
};
const HOUR = 3_600_000;
const START = Date.parse("2026-03-01T00:00:00.000Z");
const NOW = START + 20 * 24 * HOUR;
const CRITERIA: AcceptanceCriterion[] = [{ claim: "the marker ships", proof: "grep: BUILT in notes.txt" }];
const READY: ProviderCapacity = { provider: "claude", readable: true, windows: [{ name: "weekly", usedPercent: 10 }] };

const built = (n: number, baseline: string, candidate: string, cost: [number, number] = [1, 1]): Row => ({
  ts: new Date(START + n * 1000).toISOString(), step: MODEL_TRIAL_BUILD_STEP, trial_id: TRIAL.id, task_id: `W1-T${n}`, outcome: "paired", prompt: "live",
  arms: { baseline: { outcome: baseline, cost_usd: cost[0], minutes: 10 }, candidate: { outcome: candidate, cost_usd: cost[1], minutes: 20 } } });
const pairs = (count: number, from: number, baseline: string, candidate: string, cost?: [number, number]): Row[] =>
  Array.from({ length: count }, (_, i) => built(from + i, baseline, candidate, cost));
const evaluate = (rows: Row[]) => evaluateModelTrial(rows, TRIAL, NOW);

/** One pair's ports over a temp state dir, with an attempt that serves its pinned model. */
function ports(t: TestContext, over: Partial<TrialBuildInput> = {}, attempt: Partial<PairedAttemptResult> = {}) {
  const stateDir = join(ownedFixtureDir(t, "trial-builds").dir, "state");
  const asked: PairedAttemptRequest<string>[] = [], logged: Row[] = [], cleaned: string[] = [];
  const input: TrialBuildInput = {
    task: { id: "W1-T7", type: "implement", acceptance: CRITERIA }, stateDir, capacity: async () => READY,
    settings: () => ({ effort: "high", reservePercent: 5, memoryFloorMib: 1000 }),
    availableMib: () => 2000, clock: fixedClock(START + HOUR), trials: () => [TRIAL], log: (step, fields) => { logged.push({ step, ...fields }); },
    grade: async () => ({ verdict: "pass", reasons: [] }) as never,
    dispatchAttempt: async (request) => {
      asked.push(request);
      return { headDir: "/head", headSha: "a".repeat(40), servedModel: request.pin.model, billingMode: "subscription", costUsd: 0.5,
        pushedRef: null, prUrl: null, breach: null, cleanup: () => { cleaned.push(request.arm); }, ...attempt } as never;
    }, ...over };
  return { asked, logged, cleaned, run: () => withLiveWritesAllowed(() => runTrialBuildPair(input)) };
}

test("both models build a newly dispatched task once, at one effort, and its own proofs grade each copy", async (t) => {
  const p = ports(t);
  assert.equal(await p.run(), "paired");
  assert.deepEqual(p.asked.map((request) => request.arm), [...trialBuildOrder(TRIAL.id, "W1-T7")]);
  assert.deepEqual(new Set(p.asked.map((request) => request.pin.model)), new Set(["claude-old", "claude-new"]));
  assert.ok(p.asked.every((request) => request.pin.effort === "high" && request.isolation.push === false));
  assert.deepEqual(p.cleaned, p.asked.map((request) => request.arm), "each copy is removed before the next one starts");
  const arms = p.logged[0]!.arms as Record<string, Row>;
  assert.deepEqual([arms.baseline!.outcome, arms.candidate!.outcome, arms.candidate!.served_model], ["pass", "pass", "claude-new"]);
  assert.equal(await p.run(), "refused", "a task dispatched again may already have an answer to read");
  assert.equal(p.asked.length, 2);
  const orders = Array.from({ length: 200 }, (_, i) => trialBuildOrder(TRIAL.id, `W1-T${i}`)[0]);
  assert.ok(orders.filter((arm) => arm === "baseline").length > 70 && orders.filter((arm) => arm === "candidate").length > 70);
});

test("a pair waits for headroom and for memory beyond the next live start, and nothing limits how many run", async (t) => {
  const refused = async (over: Partial<TrialBuildInput>) => { const p = ports(t, over); return [await p.run(), p.asked.length]; };
  assert.deepEqual(await refused({ capacity: async () => undefined }), ["refused", 0]);
  assert.deepEqual(await refused({ capacity: async () => ({ ...READY, windows: [{ name: "weekly", usedPercent: 99 }] }) }), ["refused", 0]);
  // An hour before its reset a window's reserve opens to live work, and stays closed to a pair.
  const nearReset = (usedPercent: number): ProviderCapacity => ({ ...READY, windows: [{ name: "weekly", usedPercent, resetsAt: new Date(START + 2 * HOUR).toISOString() }] });
  assert.equal(providerEligibility(nearReset(99), 5, workerHeadroomTiming(START + HOUR)).eligible, true, "setup: live work may spend it");
  assert.deepEqual(await refused({ capacity: async () => nearReset(99) }), ["refused", 0]);
  assert.deepEqual(await refused({ capacity: async () => nearReset(94) }), ["paired", 2]);
  assert.deepEqual(await refused({ availableMib: () => 1999 }), ["refused", 0]);
  const container = (headroomMib: number) => ({ headroomMib, ceilingMib: 8000, workingSetMib: 8000 - headroomMib });
  assert.deepEqual([availableMemoryMib(9000, container(1999)), availableMemoryMib(1500, container(7000)), availableMemoryMib(9000, { unbounded: true }),
    availableMemoryMib(9000, { unread: "no cgroup" })], [1999, 1500, 9000, 0], "the pool with less room decides, and an unread one has none");
  assert.deepEqual(await refused({ dispatchAttempt: undefined }), ["inert", 0]);
  assert.deepEqual(await refused({ trials: () => [{ ...TRIAL, pairedBuilds: false }] }), ["inert", 0]);
  assert.deepEqual(await refused({ task: { id: "W1-T7", type: "recon", acceptance: CRITERIA } }), ["inert", 0]);
  assert.deepEqual(await refused({ task: { id: "W1-T7", type: "implement", acceptance: [] } }), ["inert", 0], "a task with no proof has no grade");
  assert.deepEqual(await refused({ settings: () => { throw new Error("no mounts"); } }), ["refused", 0]);
  assert.deepEqual(await refused({ capacity: async () => { throw new Error("no reading"); } }), ["refused", 0], "a fault never reaches dispatch");
  const many = Array.from({ length: 6 }, (_, i) => ports(t, { task: { id: `W1-T${i + 1}`, type: "implement", acceptance: CRITERIA } }));
  assert.deepEqual(await Promise.all(many.map((p) => p.run())), Array(6).fill("paired"));
});

test("a copy runs at the effort its task's own mount names", (t) => {
  const { dir: root } = ownedFixtureDir(t, "trial-settings");
  const settings = trialBuildSettings({ id: "W1-T7", type: "implement", risk: "low", files: ["src/a.ts"] } as unknown as Task, { claudeBin: "/bin/true", root } as Config, REPO_ROOT, 1500);
  assert.ok(["low", "medium", "high", "xhigh", "max"].includes(settings.effort));
  assert.ok(settings.reservePercent >= 0 && settings.memoryFloorMib === 1500);
});

test("each trial takes an equal share of tasks", (t) => {
  const { dir } = ownedFixtureDir(t, "trial-share");
  const trials = [TRIAL, { ...TRIAL, id: "other", capability: "frontier" as const }];
  const taken = Array.from({ length: 200 }, (_, i) => buildingTrial(`W1-T${i}`, dir, "2026-03-05", trials)!.id);
  assert.ok(taken.filter((id) => id === "other").length > 70 && taken.filter((id) => id === TRIAL.id).length > 70);
  assert.equal(buildingTrial("W1-T1", dir, "2026-02-01", trials), undefined);
});

test("a copy that another model served, that was billed, pushed, or could not run decides nothing", async (t) => {
  const outcome = async (attempt: Partial<PairedAttemptResult>, over: Partial<TrialBuildInput> = {}) => {
    const p = ports(t, over, attempt);
    await p.run();
    const { outcome, reason } = (p.logged[0]!.arms as Record<string, Row>).candidate!;
    return [outcome, reason];
  };
  assert.deepEqual(await outcome({ servedModel: "claude-other" }), ["unmeasurable", "served-by-another-model"]);
  assert.deepEqual(await outcome({ servedModel: null }), ["unmeasurable", "served-model-unknown"]);
  assert.deepEqual(await outcome({ billingMode: "api" }), ["unmeasurable", "billed-to-the-api"]);
  assert.deepEqual(await outcome({ prUrl: "https://github.com/acme/r/pull/1" }), ["unmeasurable", "isolation-breach"]);
  assert.deepEqual(await outcome({ headDir: null }), ["unmeasurable", "no-head-to-grade"]);
  assert.deepEqual(await outcome({}, { grade: async () => ({ verdict: "fail", reasons: ["x", "x"] }) as never }), ["fail", "x"]);
  assert.deepEqual(await outcome({}, { dispatchAttempt: async () => { throw new Error("cut failed"); } }),
    ["unmeasurable", "the attempt could not finish: cut failed"]);
});

test("a sealed copy cannot read the live build of its task", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "sealed-copy");
  const origin = gitRepo({ kind: "trial-build-origin" });
  t.after(origin.cleanup);
  writeFileSync(join(origin.dir, "notes.txt"), "base\n");
  origin.git("add", "-A");
  origin.git("commit", "--quiet", "-m", "base");
  const fleet = gitRepo({ cloneFrom: origin.dir, kind: "trial-build-fleet" });
  t.after(fleet.cleanup);
  // The live build has already committed in the fleet's clone and has not pushed.
  fleet.git("switch", "--quiet", "-c", "run-W1-T7-1");
  writeFileSync(join(fleet.dir, "answer.txt"), "BUILT\n");
  fleet.git("add", "-A");
  fleet.git("commit", "--quiet", "-m", "live build");
  const live = fleet.git("rev-parse", "HEAD"), base = fleet.git("rev-parse", "origin/main");
  // The live worker's transcript is in the store every worker's own home links to; its temporary files are in the host's.
  const home = join(root, "operator"), transcripts = join(home, ".claude-fleet", "projects"), ownHome = join(root, "worker-home-1");
  const transcript = join(transcripts, "live", "session.jsonl"), scratchFile = join(ownedFixtureDir(t, "live-scratch").dir, "answer.txt");
  mkdirSync(dirname(transcript), { recursive: true });
  mkdirSync(join(ownHome, ".claude"), { recursive: true });
  symlinkSync(transcripts, join(ownHome, ".claude", "projects"));
  for (const path of [transcript, scratchFile]) writeFileSync(path, "BUILT\n");
  const answers = [join(fleet.dir, "answer.txt"), transcript, join(ownHome, ".claude", "projects", "live", "session.jsonl"), scratchFile];
  const realHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome; });
  let seen: Row = {};
  const worker = async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
    const git = (...list: string[]) => execFileSync("git", ["-C", args.cwd, ...list], { encoding: "utf8" }).trim();
    seen = { settings: JSON.parse(readFileSync(args.settingsFile, "utf8")), env: args.env, cwd: args.cwd,
      live: spawnSync("git", ["-C", args.cwd, "cat-file", "-e", live]).status, refs: git("for-each-ref", "--format=%(refname) %(objectname)"),
      remotes: git("remote"), alternates: existsSync(join(args.cwd, ".git", "objects", "info", "alternates")), gitDir: git("rev-parse", "--git-common-dir") };
    // The real guard on the file tools, with this copy's own environment.
    const fileTool = (tool_name: string, tool_input: Row) => spawnSync("bash", [join(REPO_ROOT, "hooks", "deny-floor.sh"), "--confine-file-tools"], {
      input: JSON.stringify({ tool_name, tool_input, cwd: args.cwd }), env: { PATH: process.env.PATH, HOME: ownHome, CLAUDE_PROJECT_DIR: args.cwd, TMPDIR: args.env!.TMPDIR } }).status;
    seen.fileTools = { own: fileTool("Read", { file_path: join(args.cwd, "notes.txt") }), ownScratch: fileTool("Read", { file_path: join(args.env!.TMPDIR!, "x") }),
      answers: answers.flatMap((path) => [fileTool("Read", { file_path: path }), fileTool("Grep", { pattern: "BUILT", path: dirname(path) })]) };
    seen.egress = args.egress?.mode;
    seen.scratchMade = existsSync(args.env!.TMPDIR!);
    writeFileSync(join(args.cwd, "notes.txt"), "BUILT\n");
    return { provider: "claude", costUsd: 0.5, text: "REPORT", blocks: [], childEnvKeys: [], servedModel: "claude-new" } as unknown as WorkerResult;
  };
  mkdirSync(join(root, "tmp"), { recursive: true });
  const dispatch = trialBuildDispatcher({ task: { id: "W1-T7", title: "marker", repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low",
    origin: "fixture", files: ["notes.txt"], status: "queued", acceptance: CRITERIA } as unknown as Task,
    config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT } as Config, repoDir: fleet.dir, spawn: worker,
    live: { prompt: "build the marker", base } });
  const attempt = await dispatch({ pilotId: TRIAL.id, pairId: "pair-1", taskId: "W1-T7", arm: "candidate", position: 0,
    pin: { provider: "claude", model: "claude-new", effort: "high", billing: "subscription", stackHash: "" }, revisions: {}, stackEvidence: {},
    isolation: { worktree: "fresh-detached", push: false, openPr: false, merge: false } } as unknown as PairedAttemptRequest<string>);

  assert.notEqual(seen.live, 0, "the live commit is not in the copy's objects");
  assert.deepEqual([seen.refs, seen.remotes, seen.alternates, seen.gitDir], [`refs/remotes/origin/main ${base}`, "", false, ".git"]);
  const { sandbox, permissions } = seen.settings as { sandbox: { network: Record<string, string[]>; filesystem: Record<string, string[]> }; permissions: { deny: string[] } };
  const env = seen.env as Record<string, string>, scratch = env.TMPDIR!;
  // Its shell reads nothing the fleet, the host's home or its temporary directories hold, except what is the copy's own.
  assert.ok([root, join(REPO_ROOT, ".git"), home, tmpdir(), "/tmp"].every((path) => sandbox.filesystem.denyRead!.includes(path)));
  assert.deepEqual(sandbox.filesystem.allowRead, [seen.cwd, "~", scratch, dirname(dirname(process.execPath))]);
  const under = (path: string, roots: readonly string[]) => roots.some((dir) => existsSync(dir) && `${path}/`.startsWith(`${realpathSync(dir)}/`));
  for (const answer of answers) {
    const real = realpathSync(answer);
    assert.ok(under(real, sandbox.filesystem.denyRead!) && !under(real, [seen.cwd as string, ownHome, scratch]), `${answer} is hidden, and no reopened path holds it`);
  }
  assert.deepEqual(seen.fileTools, { own: 0, ownScratch: 0, answers: answers.flatMap(() => [2, 2]) }, "nor can a file tool open one");
  assert.deepEqual([scratch, env.CLAUDE_CODE_TMPDIR, dirname(scratch), seen.scratchMade, existsSync(scratch)], [scratch, scratch, join(root, "tmp"), true, false]);
  assert.equal(seen.egress, "enforce", "a copy whose egress cannot be held to the registry never starts");
  assert.deepEqual(sandbox.network.allowedDomains, ["registry.npmjs.org"]);
  assert.ok(["WebFetch", "WebSearch"].every((tool) => permissions.deny.includes(tool)));
  assert.deepEqual(["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK"].map((key) => env[key]), ["", "", ""]);

  assert.deepEqual([attempt.pushedRef, attempt.prUrl, attempt.breach, attempt.servedModel], [null, null, null, "claude-new"]);
  assert.equal(readFileSync(join(attempt.headDir!, "notes.txt"), "utf8"), "BUILT\n");
  assert.notEqual(attempt.headSha, base);
  const missing = { claim: "another file ships", proof: "grep: ABSENT in notes.txt" };
  assert.deepEqual((await gradeHeadOffLoop([...CRITERIA, { claim: "prose", proof: "it works" }, missing], attempt.headDir!)).reasons,
    ["executed-pass", "proof-not-executable", "executed-fail"]);
  assert.equal((await gradeHeadOffLoop(CRITERIA, attempt.headDir!, async () => { throw new Error("timeout"); })).reasons[0], "proof-reached-no-verdict");
  await attempt.cleanup!();
  assert.deepEqual(readdirSync(join(root, "paired-attempts")), []);
  assert.equal(fleet.git("status", "--porcelain"), "");
});

test("a worker whose settings deny the console cannot reach it through the egress proxy", async (t) => {
  const reached: string[] = [];
  const status = async (network: Row): Promise<string> => {
    const proxy = await startWorkerEgressProxy({ sandbox: { network } }, (host) => { reached.push(host); throw new Error("reached"); });
    t.after(() => proxy.close());
    const { stdout } = await promisify(execFile)("curl", ["-s", "--max-time", "10", "-o", "/dev/null", "-w", "%{http_code}", "--noproxy", "", "-x", `http://127.0.0.1:${proxy.httpProxyPort}`, `http://${CONSOLE_HOST}/`],
      { encoding: "utf8" });
    return stdout.trim();
  };
  assert.equal(await status({ allowedDomains: ["registry.npmjs.org"], deniedDomains: [CONSOLE_HOST] }), "403");
  assert.deepEqual(reached, []);
});

test("paired builds can end the safety stage early or stop the trial, and never make a winner", () => {
  const even = evaluate(pairs(400, 1, "pass", "pass"));
  assert.deepEqual([even.stage, even.default_arm, even.winner], ["holdout", "candidate", null]);
  assert.deepEqual([even.builds!.bothRight, even.builds!.costPairs, even.builds!.medianMinutes.candidate], [400, 400, 20]);
  assert.equal(evaluate(pairs(400, 1, "pass", "pass", [1, 2])).stage, "safety", "twice the cost keeps the safety stage");
  assert.equal(evaluate(pairs(400, 1, "pass", "pass", [0, 0])).stage, "safety", "unpriced pairs prove no cost");
  assert.equal(evaluate(pairs(19, 1, "pass", "pass")).stage, "safety");
  // Live calls of the candidate that another model answered, or that named none, outweigh any number of good copies.
  const live = (served: string | undefined) => ["baseline", "candidate"].flatMap((arm, i) => [
    { ts: new Date(NOW - 5 * 3_600_000).toISOString(), step: "worker.assignment", task_id: `W1-T80000${i}`,
      worker_assignment: { id: `live-${i}`, routing: { model_trial: { id: TRIAL.id, arm, stage: "safety", drawn: true } } } },
    { ts: new Date(NOW - 4 * 3_600_000).toISOString(), step: "worker.attempt", task_id: `W1-T80000${i}`, selection_assignment_id: `live-${i}`, notional_cost_usd: 1,
      served_model: arm === "baseline" ? TRIAL.arms.baseline.modelId : served }]);
  for (const [served, lead] of [[TRIAL.arms.candidate.modelId, "candidate"], [TRIAL.arms.baseline.modelId, "baseline"], [undefined, "baseline"]] as const) {
    assert.equal(evaluate([...live(served), ...pairs(400, 1, "pass", "pass")]).default_arm, lead, String(served));
  }
  const harm = evaluate([...pairs(100, 1, "pass", "fail"), ...pairs(100, 101, "pass", "pass")]);
  assert.deepEqual([harm.default_arm, harm.winner], ["baseline", "baseline"]);
  const { builds } = evaluate([...pairs(2, 1, "pass", "unmeasurable"), built(1, "fail", "fail"), built(9, "fail", "pass")]);
  assert.deepEqual([builds!.ungraded, builds!.onlyCandidate, builds!.neither, builds!.difference], [2, 1, 0, null], "a task counts once, from its first pair");
  assert.equal(evaluateModelTrial(pairs(400, 1, "pass", "pass"), { ...TRIAL, pairedBuilds: false }, NOW).builds, null);
});

test("a trial that waits for another counts as started by its sealed builds, and its candidate leads nothing yet", () => {
  const waiting: ModelTrial = { ...TRIAL, after: "earlier" };
  const result = evaluateModelTrial(pairs(400, 1, "pass", "pass"), waiting, NOW);
  assert.deepEqual([result.stage, result.default_arm, result.winner], ["safety", "baseline", null]);
  const harm = evaluateModelTrial(pairs(200, 1, "pass", "fail"), waiting, NOW);
  assert.deepEqual([harm.status, harm.winner], ["stopped-harm", "baseline"], "harm in the sealed builds still stops it");
  const publish = (rows: Row[]) => modelTrialPublication([{ ts: new Date(NOW).toISOString(), step: MODEL_TRIAL_RESULT_STEP, ...evaluateModelTrial(rows, waiting, NOW) }], waiting, NOW);
  assert.equal(publish(pairs(1, 1, "pass", "unmeasurable")).startedAt, "2026-03-01T00:00:00.000Z");
  assert.equal(publish([]).startedAt, null);
  assert.ok(!("after" in publish([])), "the page gets no field it does not know");
});

test("paired builds are published as their own comparison", () => {
  const result = evaluate([...pairs(30, 1, "pass", "pass"), ...pairs(3, 31, "fail", "pass")]);
  const row = { ts: new Date(NOW).toISOString(), step: MODEL_TRIAL_RESULT_STEP, ...result };
  const comparison = modelTrialPublication([row], TRIAL, NOW).comparisons.find(({ kind }) => kind === "paired-build")!;
  assert.deepEqual(comparison.paired, { bothRight: 30, onlyBaseline: 0, onlyCandidate: 3, neither: 0 });
  assert.deepEqual([comparison.arms.baseline.successes, comparison.arms.candidate.successes, comparison.arms.candidate.costUsd], [30, 33, 33]);
  assert.throws(() => parseModelTrials(JSON.stringify({ version: "model-trials-v1", trials: [{ ...TRIAL, pairedBuilds: "yes" }] })), /pairedBuilds/);
});
