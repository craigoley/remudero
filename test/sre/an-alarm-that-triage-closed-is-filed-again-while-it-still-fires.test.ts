/**
 * W1-T20001 — an alarm of core's own rules that triage closed is filed again while it still fires.
 *
 * Measured 2026-12-30: all eight alarms those rules ever filed were closed as already decided, mostly with the task that
 * built the alarm, and the lane then passed over them for good. The closure texts and merge days below are the real ones.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { stringify } from "yaml";

import { alarmStanding, alarmTriageNote, readAlarmTasks, type AlarmTask } from "#src/lib/alarm-incidents.js";
import { fixedClock } from "#src/lib/clock.js";
import { feedbackEntryPath, readFeedbackEntry, type FeedbackEntry } from "#src/lib/feedback.js";
import { readQueuedFeedbackRecords } from "#src/lib/feedback-landing.js";
import { invariantFindingLedgerLine } from "#src/lib/incident-invariants.js";
import { resolveOwnerRepoAt } from "#src/lib/owner-repo.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import {
  incidentEventFromLedgerRow, incidentFeedbackId, incidentFeedbackOrigin, runSreLanePass, sreLaneAlarmsPath, sreLaneStorePath,
  type IncidentLedgerEvent, type SreLaneInput,
} from "#src/lib/sre-lane.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-30T08:00:00.000Z");
const iso = (ms: number) => fixedClock(ms).iso();
const finding = (ruleId: string, message = `${ruleId} fired`) => ({ ruleId, message }) as Parameters<typeof invariantFindingLedgerLine>[0];
const fingerprintOf = (ruleId: string) => String(invariantFindingLedgerLine(finding(ruleId), NOW).fingerprint);
const CPU = fingerprintOf("serve-cpu-budget");
const CPU_REASON = "W1-T19215, the December 26 serving CPU alarm decision.";
const FLOW = "fc02119ad9d1b7578aad7dbfa1f5d5c4bfdac61d48e0841d268c64847c569034";

const alarm = (over: Partial<FeedbackEntry> = {}, fingerprint = CPU): FeedbackEntry => ({
  id: incidentFeedbackId(fingerprint), ts: "2026-12-19T13:38:52.535Z", raw: "Incident", attachments: [], origin: incidentFeedbackOrigin(fingerprint),
  status: "rejected", reply_to: null, proposal_pr: null, thread_id: null, answered_by: null, settled_reason: CPU_REASON, ...over,
}) as FeedbackEntry;
const merged = (id: string, at: string): AlarmTask => ({ id, state: "merged", atMs: Date.parse(at) });
const T19215 = merged("W1-T19215", "2026-12-27T03:00:00.000Z");

function lane(t: TestContext, entries: FeedbackEntry[], tasks: AlarmTask[] | (() => Promise<AlarmTask[]>) = [T19215]) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}alarm-`));
  const stateRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}alarm-state-`));
  t.after(() => { for (const dir of [root, stateRoot]) rmSync(dir, { recursive: true, force: true }); });
  const stateDir = join(stateRoot, "state");
  for (const dir of [stateDir, join(root, "plan", "feedback")]) mkdirSync(dir, { recursive: true });
  const write = (entry: FeedbackEntry) => writeFileSync(feedbackEntryPath(root, entry.id), stringify(entry));
  entries.forEach(write);
  const rows: Record<string, unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  const asked: string[] = [];
  const fire = (atMs: number, ruleId = "serve-cpu-budget", message?: string) =>
    rows.push({ ts: iso(atMs), ...invariantFindingLedgerLine(finding(ruleId, message), atMs) });
  const pass = (nowMs = NOW, over: Partial<SreLaneInput> = {}) => runSreLanePass({
    stateDir, root, landingStateRoot: stateRoot, mergedLastDay: () => 10, clock: fixedClock(nowMs), detectors: [],
    readFlowRows: async () => [], readRoutingHistory: async () => [], hasOpenTask: () => false, framesFor: () => [], mergedPrsSince: () => [],
    readEvents: () => rows.map((r) => incidentEventFromLedgerRow(r, "core")).filter((e): e is IncidentLedgerEvent => e !== undefined),
    readLandedEntry: () => null,
    alarmTasks: async (entry) => { asked.push(entry.id); return typeof tasks === "function" ? tasks() : tasks; },
    log: (step, extra) => logs.push({ step, ...extra }), ...over,
  });
  const store = () => JSON.parse(readFileSync(sreLaneStorePath(stateDir), "utf8")) as Record<string, Record<string, unknown>>;
  return { root, stateRoot, stateDir, rows, logs, asked, fire, pass, write, store, steps: (step: string) => logs.filter((l) => l.step === step) };
}

test("W1-T20001: an alarm that triage closed and that still fires a day after its cited task merged is filed again under a new id", async (t) => {
  const l = lane(t, [alarm()]);
  l.fire(NOW - HOUR, "serve-cpu-budget", "0.41 cores against 0.3");
  l.fire(NOW - 2 * HOUR, "serve-cpu-budget", "an older finding");
  assert.equal((await l.pass()).filed, CPU);
  const id = `${incidentFeedbackId(CPU)}-r20261230`;
  const queued = readQueuedFeedbackRecords(l.stateRoot).get(`plan/feedback/${id}.yaml`);
  assert.deepEqual([queued?.id, queued?.origin, queued?.status], [id, incidentFeedbackOrigin(CPU), "new"]);
  assert.deepEqual(l.store()[CPU], { ts: iso(NOW), count: 2, id, finding: "0.41 cores against 0.3" }, "the newest finding is kept for triage");
  assert.equal(readFeedbackEntry(l.root, incidentFeedbackId(CPU)).status, "rejected", "the old entry is untouched");

  l.fire(NOW + HOUR);
  assert.equal((await l.pass(NOW + HOUR)).filed, undefined, "the new entry is open");
  assert.equal(l.asked.length, 1, "an open entry asks nothing of main's history");
});

test("W1-T20001: an alarm closed again waits a full day before it is filed once more", async (t) => {
  const id = `${incidentFeedbackId(CPU)}-r20261230`;
  const l = lane(t, [alarm(), alarm({ id, ts: iso(NOW) })]);
  writeFileSync(sreLaneStorePath(l.stateDir), JSON.stringify({ [CPU]: { ts: iso(NOW), count: 1, id, finding: "x" } }));
  l.fire(NOW + 20 * HOUR);
  assert.equal((await l.pass(NOW + 20 * HOUR)).filed, undefined);
  assert.equal((await l.pass(NOW + 21 * HOUR)).filed, undefined);
  assert.deepEqual(l.asked, [id], "judged once a day, by its newest entry");
  l.fire(NOW + 45 * HOUR);
  assert.equal((await l.pass(NOW + 45 * HOUR)).filed, CPU);
  assert.equal(l.store()[CPU].id, `${incidentFeedbackId(CPU)}-r20270101`);
});

test("W1-T20001: an open task keeps the alarm, and the firing is put on record with that task once a day", async (t) => {
  for (const status of ["rejected", "accepted"] as const) {
    const l = lane(t, [alarm({ status })], [T19215, { id: "W1-T20500", state: "open" }]);
    for (const hours of [0, 1, 2]) {
      l.fire(NOW + hours * HOUR);
      assert.equal((await l.pass(NOW + hours * HOUR)).filed, undefined, status);
    }
    const covered = l.steps("sre_lane.alarm_covered");
    assert.deepEqual(covered.map((r) => [r.rule, r.fingerprint, r.covered_by]), [["serve-cpu-budget", CPU, "W1-T20500"]], status);
    await l.pass(NOW + 25 * HOUR);
    assert.equal(l.steps("sre_lane.alarm_covered").length, 2, "and again the next day");
  }
});

test("W1-T20001: an accepted alarm whose tasks have all merged is filed again, and a proposal with no task yet is not", async (t) => {
  const accepted = lane(t, [alarm({ status: "accepted", settled_reason: undefined })]);
  accepted.fire(NOW);
  assert.equal((await accepted.pass()).filed, CPU);
  const proposed = lane(t, [alarm({ status: "proposed", settled_reason: undefined })], []);
  proposed.fire(NOW);
  assert.equal((await proposed.pass()).filed, undefined);
});

test("W1-T20001: a person's closure and a written decision are final", async (t) => {
  const final: Partial<FeedbackEntry>[] = [
    { answered_by: "fb-1" }, { thread_id: "thread-1" }, { settled_reason: undefined }, { settled_reason: "operator approved 2026-12-28: W1-T19215 is enough" },
    { settled_reason: "DECISIONS.md accepts this level, see W1-T19215" }, { settled_reason: "doctrine/serve/cpu.md, W1-T19215" },
  ];
  for (const over of final) {
    const l = lane(t, [alarm(over)]);
    l.fire(NOW);
    assert.equal((await l.pass()).filed, undefined, JSON.stringify(over));
    assert.deepEqual(l.asked, [], "no history is read for it");
    assert.equal(l.steps("sre_lane.declined").length, 1);
  }
});

test("W1-T20001: a fix that merged less than a day before the firing has not failed yet", async () => {
  const standing = (lastFired: string, tasks: AlarmTask[]) => alarmStanding(alarm(), Date.parse(lastFired), async () => tasks);
  assert.deepEqual(await standing("2026-12-28T02:00:00Z", [T19215]), { kind: "closed" });
  assert.deepEqual(await standing("2026-12-28T04:00:00Z", [T19215]), { kind: "returns", merged: ["W1-T19215"] });
  assert.deepEqual(await standing("2026-12-28T04:00:00Z", [T19215, merged("W1-T19300", "2026-12-27T20:00:00Z")]), { kind: "closed" }, "the last merge counts");
  assert.deepEqual(await standing("2026-12-28T04:00:00Z", [{ id: "W1-T1", state: "past" }]), { kind: "returns", merged: [] }, "a withdrawn task ends nothing");
});

test("W1-T20001: when a plan or main's history can't be read, the alarm counts as before and is judged in the next pass", async (t) => {
  for (const [status, declined] of [["rejected", 1], ["accepted", 0]] as const) {
    const l = lane(t, [alarm({ status })], async () => { throw new Error("a plan is unread"); });
    l.fire(NOW);
    writeFileSync(sreLaneAlarmsPath(l.stateDir), "{torn");
    assert.equal((await l.pass()).filed, undefined);
    assert.equal(l.steps("sre_lane.declined").length, declined);
    assert.deepEqual(l.steps("sre_lane.alarm_unjudged").map((r) => r.reason), ["a plan is unread"]);
    assert.equal((await l.pass(NOW + HOUR, { alarmTasks: async () => [T19215] })).filed, CPU, "nothing was stored");
  }
});

const record = (id: string, status: string, more = "") => `- id: ${id}\n  title: "t"\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: low\n`
  + `  files: [src/lib/x.ts]\n  status: ${status}\n  attempts: 0\n${more}  acceptance:\n    - claim: "holds"\n      proof: "grep: holds in src/lib/x.ts"\n`;

test("W1-T20001: an alarm's tasks are the cited ones and those that say they end it, and a commit on main decides that one merged", async (t) => {
  const repo = gitRepo({ scope: t });
  repo.git("commit", "--allow-empty", "-q", "-m", "fix(serve): cut the cost\n\nRemudero-Task: W1-T19215");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const git = async (args: string[]) => execFileSync("git", ["-C", repo.dir, ...args], { encoding: "utf8" });
  const publicPlan = loadPlanFromYaml(record("W1-T19215", "queued") + record("W1-T7", "queued"), "public");
  const plan = loadPlanFromYaml(record("W1-T20500", "queued", `  ends_incidents: ["${CPU.slice(0, 16)}"]\n`) + record("W1-T20501", "blocked"), "ops");
  const entry = alarm({ settled_reason: "W1-T19215, W1-T20501 and W1-T99999" });
  const tasks = await readAlarmTasks(entry, publicPlan, { outcome: "ok", plan }, git);
  assert.deepEqual(tasks.map((task) => [task.id, task.state]), [["W1-T19215", "merged"], ["W1-T20501", "past"], ["W1-T99999", "past"], ["W1-T20500", "open"]]);
  assert.equal(tasks[0].state === "merged" && tasks[0].atMs, Number(await git(["log", "-1", "--format=%ct"])) * 1000);
  assert.deepEqual(await readAlarmTasks(alarm({ settled_reason: "no task" }), publicPlan, { outcome: "ok", plan: publicPlan }, git), []);
  await assert.rejects(readAlarmTasks(entry, publicPlan, { outcome: "unreachable" }, git), /ops catalog: unreachable/);
  await assert.rejects(readAlarmTasks(entry, publicPlan, undefined, git), /not read yet/);
});

/** Run the real `rmd triage` command on one entry in its own Node context; only the paid worker and gh are fixtures. */
async function triageRun(t: TestContext, fingerprint: string, verdicts: string[]) {
  const root = ownedFixtureDir(t, "alarm-triage").dir;
  const home = join(root, "home");
  for (const dir of [join(home, ".config", "remudero"), join(root, "state"), join(root, "repos")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, installRoot: REPO_ROOT, claudeBin: "/usr/bin/true" }));
  writeFileSync(sreLaneStorePath(join(root, "state")), JSON.stringify({ [fingerprint]: { ts: iso(NOW), count: 1, finding: "0.41 cores against 0.3" } }));
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  mkdirSync(join(seed.dir, "plan", "feedback"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), record("W1-T4", "queued") + record("W1-T5", "queued"));
  writeFileSync(join(seed.dir, "MASTER-PLAN.md"), "# fixture\n");
  seed.git("add", "-A"); seed.git("commit", "--quiet", "-m", "chore: seed\n\nRemudero-Task: W1-T4");
  const entry = alarm({ status: "new", settled_reason: undefined, ts: iso(Date.now() + HOUR) }, fingerprint);
  writeFileSync(feedbackEntryPath(seed.dir, entry.id), stringify(entry));
  seed.git("add", "-A"); seed.git("commit", "--quiet", "-m", "chore: file the alarm");
  seed.addRemote("origin", origin.dir); seed.git("push", "--quiet", "origin", "main");
  const clone = gitRepo({ cloneFrom: origin.dir, scope: t });
  clone.git("config", "user.name", "remudero fixture"); clone.git("config", "user.email", "fixture@remudero.invalid");
  clone.git("worktree", "add", "--detach", join(root, "repos", resolveOwnerRepoAt(REPO_ROOT).repo), "main");
  const shim = ghShim([{ when: "pr list", stdout: "[]" }, { when: "pulls?", stdout: "[]" }, { when: "issue list", stdout: "[]" },
    { when: "issue create", stdout: "https://github.com/fixture/public/issues/1" }, { when: "pr create", stdout: "https://github.com/fixture/public/pull/1" }]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const promptsPath = join(root, "prompts.json");
  const child = String.raw`
    import {writeFileSync} from "node:fs";
    import {triageCommand} from "#test/helpers/run-task-test.js";
    import {withLiveWritesAllowed} from "#src/lib/live-write-guard.js";
    const {root,REPO_ROOT,id,verdicts,promptsPath}=JSON.parse(process.env.TRIAGE_CASE_INPUT);
    const prompts=[];
    await withLiveWritesAllowed(()=>triageCommand([id],{
      config:{root,installRoot:REPO_ROOT,claudeBin:"/usr/bin/true"},
      spawn:async(args)=>{
        const worker=(args.tools??[]).length>0;
        const text=worker?verdicts[prompts.push(args.prompt)-1]:"{}";
        writeFileSync(promptsPath,JSON.stringify(prompts));
        return {sessionId:"fixture",costUsd:0,text,blocks:[],stderr:"",subtype:"success",isError:false,apiError:false,model:"fixture",effort:"high",tokens:{input:0,output:0,cacheRead:0,cacheCreation:0},totalCostUsd:0,billingMode:"subscription",verdict:"success",qualitySuspect:false,compactionEvents:[],childEnvKeys:[]};
      }
    }));
  `;
  await promisify(execFile)(process.execPath, ["--import", join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs"), "--input-type=module", "-e", child], {
    cwd: REPO_ROOT, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, HOME: home, PATH: `${shim.dir}:${process.env.PATH}`, TRIAGE_CASE_INPUT: JSON.stringify({ root, REPO_ROOT, id: entry.id, verdicts, promptsPath }) },
  });
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { prompts: JSON.parse(readFileSync(promptsPath, "utf8")) as string[], refused: rows.filter((r) => r.step === "triage.alarm_closure_refused") };
}

test("W1-T20001: triage is asked once more when it closes an alarm with a task that merged before the alarm was filed", async (t) => {
  const [past, open, decided, other] = await Promise.all([
    triageRun(t, CPU, ["ALREADY_DECIDED: W1-T4 covers serve CPU", "ALREADY_DECIDED: W1-T4 covers serve CPU"]),
    triageRun(t, CPU, ["ALREADY_DECIDED: W1-T5 will cut it"]),
    triageRun(t, CPU, ["ALREADY_DECIDED: MASTER-PLAN.md describes the rule", "ALREADY_DECIDED: W1-T5 will cut it"]),
    triageRun(t, FLOW, ["ALREADY_DECIDED: W1-T4 covers it"]),
  ]);
  assert.equal(past.prompts.length, 2, "asked once more, not for ever");
  assert.match(past.prompts[1], /YOUR LAST ANSWER WAS REFUSED[\s\S]*no open task is among W1-T4/);
  assert.match(String(past.refused[0]?.reason), /serve-cpu-budget/);
  assert.match(past.prompts[0], /AN ALARM OF CORE'S OWN RULE "serve-cpu-budget"[\s\S]*<untrusted_external_data source="feedback-entry"[^>]*>\n0\.41 cores against 0\.3/);
  assert.deepEqual([open.prompts.length, open.refused.length], [1, 0]);
  assert.match(decided.prompts[1] ?? "", /you cited no task/);
  assert.deepEqual([other.prompts.length, other.refused.length], [1, 0], "any other incident closes as before");
  assert.doesNotMatch(other.prompts[0], /CORE'S OWN RULE/);
});

test("W1-T20001: an entry that is no alarm gets no note, and an alarm without a kept finding gets the note alone", () => {
  assert.equal(alarmTriageNote("human"), "");
  assert.equal(alarmTriageNote(incidentFeedbackOrigin(FLOW), "x"), "");
  assert.doesNotMatch(alarmTriageNote(incidentFeedbackOrigin(CPU)), /when it was filed:/);
});
