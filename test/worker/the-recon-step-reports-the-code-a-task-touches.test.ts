// W1-T19589: half of the tasks get a recon that is asked about the code the task touches; the other half keep the brief
// that asks for the repository's remote, history and shape. The trial of orientation-cost.ts decides which one stays.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RECON_MAX_TURNS } from "#src/cli/commands/run-task-verb.js";
import type { Config } from "#src/lib/config.js";
import { ARM_TRIALS, compareTrial, decideTrial, foldTrialRows, isTrialRow, readArmTrial, RECON_BRIEF_TRIAL, reportTrial, trialRow, writeArmTrial,
  type TrialBuild, type TrialState } from "#src/lib/orientation-cost.js";
import { renderReconPrompt } from "#src/lib/prompt-render.js";
import type { GitHub } from "#src/lib/status.js";
import { taskArmWithheld } from "#src/lib/task-arm.js";
import { parseReconReport, resolveDispatchLaneToolBound, type SpawnWorkerArgs, type WorkerResult, type spawnWorker } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runTask } from "#test/helpers/run-task-test.js";

const TASK = { id: "W1-T1", title: "Move the clock" };
const RECORD = "plan/tasks.d/W1-T1-x.yaml";
const ids = Array.from({ length: 1000 }, (_, i) => `W1-T${i}`);
const withheld = (id: string, share = RECON_BRIEF_TRIAL.share): boolean => taskArmWithheld({ taskId: id, ...RECON_BRIEF_TRIAL, share });
const today = renderReconPrompt("PLAN INDEX", "NOTES", TASK, RECORD);
const brief = (codeMap: boolean): string => renderReconPrompt("PLAN INDEX", "NOTES", TASK, RECORD, undefined, { codeMap });

test("W1-T19589 criterion 1: the recon brief asks for the files, importers, tests and the paths the record leaves out", () => {
  const asked = brief(false);
  assert.match(asked, /^1\. CHANGES: every file the task has to change, and which symbol in it\.$/m);
  assert.match(asked, /^2\. IMPORTERS: .*the files that import it or call the symbol\.$/m);
  assert.match(asked, /^3\. TESTS: the tests that cover those files, /m);
  assert.match(asked, /^4\. LEFT OUT: every file from 1 to 3 that has to change with the task and that the record's own `files:` list leaves out/m);
  assert.doesNotMatch(asked, /its remote, its recent commit|shape of the working tree/);
  assert.match(asked, /do not assume a shell/, "a worker without a shell can follow it");

  // The map is named only when the checkout holds one.
  assert.match(brief(true), /The CODE MAP named at the end of this prompt lists every importer/);
  assert.doesNotMatch(asked, /CODE MAP/);

  // What follows the brief is today's text, so the report still reaches the builder through the same parser.
  const rest = today.slice(today.indexOf("Output one report:"));
  assert.ok(rest.includes(RECORD) && rest.includes("PLAN INDEX") && rest.includes("NOTES"));
  assert.ok(asked.endsWith(rest));
  assert.equal(parseReconReport("RECON REPORT\nOBSERVED:\n1. CHANGES: src/a.ts:3 now\n4. LEFT OUT: none\nINFERRED: -\nCOULDN'T-VERIFY: -\n")?.observed,
    "1. CHANGES: src/a.ts:3 now\n4. LEFT OUT: none");
});

test("W1-T19589 criterion 2: the recon brief asks for every cited file, line and symbol to be checked", () => {
  assert.match(brief(false), /^5\. CITED: check every file, line and symbol that the record cites against this checkout\. Name each one that has moved, changed or gone, and where it is now\./m);
});

test("W1-T19589 criterion 3: half of the tasks keep today's brief and the row records which one", async (t) => {
  const share = ids.filter((id) => withheld(id)).length / ids.length;
  assert.ok(share > 0.45 && share < 0.55, String(share));

  const kept = await build(t, ids.find((id) => withheld(id))!);
  assert.ok(kept.recon.prompt.startsWith(today.slice(0, today.indexOf("TASK: "))), "byte for byte the brief of today");
  assert.deepEqual([kept.done.arm, kept.done.arm_unit, kept.done.arm_epoch, kept.done.arm_share], ["withheld", "task", "recon-brief-v1", 0.5]);

  const asked = await build(t, ids.find((id) => !withheld(id))!);
  assert.match(asked.recon.prompt, /^4\. LEFT OUT: /m);
  assert.equal(asked.done.arm, "offered");
  assert.equal(asked.recon.prompt.includes("The CODE MAP named at the end"), asked.recon.prompt.includes("- CODE MAP of this repository"), "the brief points to the map exactly when the prompt names one");

  // A recon that runs out of turns is tried again with the same brief, and both rows name the side.
  const again = await build(t, ids.find((id) => !withheld(id))!, undefined, true);
  assert.deepEqual(again.rows.map((row) => [row.attempt, row.arm, row.arm_epoch]), [[1, "offered", "recon-brief-v1"], [2, "offered", "recon-brief-v1"]]);
  assert.match(again.recon.prompt, /^4\. LEFT OUT: /m);
});

const at = (i: number): string => new Date(Date.parse(RECON_BRIEF_TRIAL.from) + i * 1_000).toISOString();
/** Builds alternating between the sides; `stops` in a hundred of each side's stop for missing scope. */
function builds(n: number, stops: (offered: boolean) => number, tokens: (offered: boolean) => number = () => 100_000): TrialBuild[] {
  return Array.from({ length: n }, (_, i) => {
    const offered = i % 2 === 0;
    const nth = Math.floor(i / 2);
    return { task: `T${i}`, run: `T${i}-1`, at: at(i), offered, provider: "claude", firstReview: "pass", tokens: tokens(offered) * (nth % 2 === 0 ? 2 : 0.5),
      ...(nth % 100 < stops(offered) ? { scopeStop: true } : {}) } as TrialBuild;
  });
}
const state = (own: TrialBuild[]): TrialState => ({ version: 1, epoch: RECON_BRIEF_TRIAL.epoch, readThrough: at(0), builds: own });

test("W1-T19589 criterion 4: the verdict for the brief is written once and the next run follows it", async (t) => {
  assert.ok(ARM_TRIALS.includes(RECON_BRIEF_TRIAL), "the weekly report takes it further");
  const now = new Date(at(100_000));
  const fewer = (offered: boolean): number => (offered ? 4 : 7);
  assert.equal(reportTrial(state(builds(1_799, fewer)), RECON_BRIEF_TRIAL, now).written, undefined);
  const told = reportTrial(state(builds(1_800, fewer)), RECON_BRIEF_TRIAL, now);
  assert.deepEqual([told.row?.step, told.row?.verdict, told.row?.arm_epoch], ["recon_brief.verdict", "keep", "recon-brief-v1"]);
  assert.match(told.lines[0]!, /^the recon brief about the task's code: VERDICT keep after 1800 first builds/);
  assert.doesNotMatch(told.lines.join("\n"), /the spread found asks for/, "the number of builds was sized for scope stops, not for tokens");
  assert.equal(reportTrial(told.state, RECON_BRIEF_TRIAL, now).written, undefined, "a second report writes no second verdict");

  // Fewer tokens are no reason to keep it, and more of them are one to drop it.
  const verdict = (own: TrialBuild[]): string => decideTrial(compareTrial(own, RECON_BRIEF_TRIAL), RECON_BRIEF_TRIAL).verdict;
  assert.equal(verdict(builds(1_800, () => 7, (offered) => (offered ? 50_000 : 100_000))), "remove");
  assert.equal(verdict(builds(1_800, fewer, (offered) => (offered ? 130_000 : 100_000))), "remove");

  // Its side is on the row that ends a recon, and a second recon of the same run changes nothing.
  const own = { run_id: "W1-T5-1", task_id: "W1-T5" };
  const rows = [
    { ts: at(1), step: "recon.done", ...own, arm: "offered", arm_unit: "task", arm_epoch: "recon-brief-v1", provider: "codex", session_id: "thread-1" },
    { ts: at(2), step: "recon.done", ...own, arm: "offered", arm_unit: "task", arm_epoch: "recon-brief-v1", provider: "claude", session_id: "s1" },
    { ts: at(3), step: "implement.done", ...own, provider: "claude", session_id: "s2", tokens: { input: 7 }, verdict: "-" },
  ].filter((row) => isTrialRow(row, RECON_BRIEF_TRIAL)).map((row) => trialRow(row, RECON_BRIEF_TRIAL));
  assert.deepEqual(foldTrialRows([], rows, RECON_BRIEF_TRIAL),
    [{ task: "W1-T5", run: "W1-T5-1", at: at(1), offered: true, threads: ["thread-1"], provider: "claude", sessions: ["s2"], tokens: 7 }]);

  // The next run reads the verdict: without it every task is back on today's brief.
  const id = ids.find((each) => !withheld(each))!;
  const after = await build(t, id, (stateDir) => writeArmTrial(stateDir, "recon-brief", { ...state([]), verdict: { verdict: "remove", at: at(9), builds: 1_800, reason: "-" } }));
  assert.doesNotMatch(after.recon.prompt, /LEFT OUT/);
  assert.deepEqual([after.done.arm, after.done.arm_share, after.done.trial_verdict], ["withheld", 1, "remove"]);
  const read = readArmTrial(after.stateDir, RECON_BRIEF_TRIAL);
  assert.ok(read.kind === "read" && read.state.verdict?.verdict === "remove", "a run only reads it");
});

test("W1-T19589 criterion 5: the recon worker keeps its tools and its turn limit", async (t) => {
  assert.equal(RECON_MAX_TURNS, 40);
  for (const id of [ids.find((each) => withheld(each))!, ids.find((each) => !withheld(each))!]) {
    const { recon } = await build(t, id);
    assert.deepEqual([recon.tools, recon.maxTurns], [[...resolveDispatchLaneToolBound("recon", "claude")], 40], id);
    assert.ok(!["Write", "Edit"].some((tool) => recon.tools?.includes(tool)));
    assert.match(recon.prompt, /^You are a RECON worker\. Do NOT modify anything\./);
  }
});

const github: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
const said = (text: string): WorkerResult => ({
  sessionId: "s", costUsd: 0, numTurns: 0, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
  model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

/** One real build of a task with a stand-in worker: how its recon was spawned and the row that ended it. */
async function build(t: TestContext, id: string, before: (stateDir: string) => void = () => {}, failFirst = false) {
  const root = ownedFixtureDir(t, "recon-brief-run").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  before(stateDir);
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, `- {id: ${id}, title: move the clock, repo: remudero, type: implement, verify: auto, risk: medium, files: [src/clock.ts], origin: test, status: queued}\n`);
  const origin = gitRepo({ scope: t, bare: true, kind: "recon-brief-origin" });
  const seed = gitRepo({ scope: t, kind: "recon-brief-seed" });
  mkdirSync(join(seed.dir, "src"));
  writeFileSync(join(seed.dir, "src", "clock.ts"), "export const now = (): number => 1;\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "files");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "HEAD:main");
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "recon-brief-checkout" });
  checkout.git("config", "user.email", "recon-brief@example.invalid");
  checkout.git("config", "user.name", "recon-brief");
  mkdirSync(join(root, "repos"), { recursive: true });
  renameSync(checkout.dir, join(root, "repos", "remudero"));
  const gh = ghShim([
    { when: "/check-runs", stdout: '{"check_runs":[{"name":"ci","status":"completed","conclusion":"failure"}]}' },
    { when: "/status", stdout: '{"state":"failure","statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify({ number: 1, state: "open", merged: false, head: { sha: "deadbee", ref: "run" } }) },
    { when: "body", stdout: '{"body":""}' },
  ], { kind: "recon-brief-gh" }).dir;
  const path = process.env.PATH;
  process.env.PATH = `${gh}:${path}`;
  const spawns: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args: SpawnWorkerArgs) => {
    spawns.push(args);
    if (failFirst && spawns.length === 1) return { ...said("cut off"), subtype: "error_max_turns", isError: true };
    return said(spawns.length === (failFirst ? 2 : 1) ? "RECON REPORT\nOBSERVED: -\nINFERRED: -\nCOULDN'T-VERIFY: -\n" : "REPORT\nnothing to do\n");
  };
  const { withLiveWritesAllowed } = await import("#src/lib/live-write-guard.js");
  try {
    await withLiveWritesAllowed(() => runTask(id, {
      skipGitSync: true, planPath, config: { claudeBin: "/bin/true", root, installRoot: process.cwd() } as Config, github, spawn,
      containmentExec: (token) => Promise.resolve({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: () => Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    }));
  } finally { process.env.PATH = path; }
  // ledger-read-intent: live
  const rows = readFileSync(join(stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.step === "recon.done");
  const done = rows.at(-1);
  assert.ok(done !== undefined, "the recon ran");
  return { recon: spawns[rows.length - 1]!, done, rows, stateDir };
}
