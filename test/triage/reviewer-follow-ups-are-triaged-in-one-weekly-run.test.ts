import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";

import { FOLLOW_UP_BATCH_ID, autoTriageMarkerPath, decideAutoTriage, readAutoTriageMarker, recordAutoTriageFire, recordFollowUpBatch, withFollowUpBatch } from "#src/lib/auto-triage.js";
import { fixedClock } from "#src/lib/clock.js";
import { feedbackLandingSweepRungs, LANDING_BRANCH, LANDING_COMPANY_WAIT_MS, queuedFeedbackLandings } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { FOLLOW_UP_BATCH_TOOLS, sortFollowUps } from "#src/lib/triage.js";
import { loadPolicy, policyPath, type Policy } from "#src/lib/policy.js";
import type { FeedbackEntry } from "#src/lib/feedback.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { autoTriageCheck, runFeedbackDocketRung, triageCommand } from "#test/helpers/run-task-test.js";

const note = (n: number): string => `review-follow-up-fixture-core-pr${n}-c1`;
const INCIDENT = "incident-0000000000000001";
const DAY = 86_400_000;
const NOW = new Date("2026-12-23T12:00:00.000Z");
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY);

/** The shipped policy with the triage rung on and the two bounds this suite drives. */
function policyWith(maxPerDay: number): Policy {
  const shipped = loadPolicy(policyPath(REPO_ROOT));
  return { ...shipped, values: { ...shipped.values, autoTriage: { enabled: true, minIntervalMinutes: 60, maxPerDay } } };
}

function entryText(id: string, ts: string, status = "new"): string {
  return `id: ${id}\nts: '${ts}'\nraw: the reviewer saw something in ${id}\nattachments: []\norigin: cli\nstatus: ${status}\nproposal_pr: null\n`;
}

/** Run the real rung decision over a checkout that holds `ids`, oldest first. */
async function decide(t: TestContext, ids: string[], lastBatch: Date | undefined, o: { maxPerDay?: number; fires?: Date[]; lockPid?: number } = {}) {
  const { dir: root } = ownedFixtureDir(t, "follow-up-batch-decision");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  ids.forEach((id, at) => writeFileSync(join(root, "plan", "feedback", `${id}.yaml`), entryText(id, new Date(ago(20).getTime() + at * 1000).toISOString())));
  for (const at of o.fires ?? []) recordAutoTriageFire(autoTriageMarkerPath(root), at, DAY);
  if (lastBatch) recordFollowUpBatch(autoTriageMarkerPath(root), lastBatch);
  if (o.lockPid) writeFileSync(join(root, "state", "triage.lock"), JSON.stringify({ pid: o.lockPid, startedAt: NOW.toISOString() }));
  const claimReserver = { mintAnchor: () => "a", attempt: () => "created", claimedIds: () => new Map() } as never;
  return autoTriageCheck({ config: { root, claudeBin: "/bin/true" } as never, feedbackRoot: root, now: NOW,
    policy: policyWith(o.maxPerDay ?? 50),
    deferralPending: true, dispatchCount: 1, laneBudget: 1, claimReserver, readRefusalRows: () => [] });
}

function workerResult(text: string): WorkerResult {
  return { sessionId: "T18218", costUsd: 0, numTurns: 1, text, blocks: [text], stderr: "", subtype: "success", isError: false, apiError: false,
    model: "fixture", effort: "low", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, totalCostUsd: 0,
    billingMode: "subscription", verdict: "success", qualitySuspect: false, compactionEvents: [], childEnvKeys: [] } as unknown as WorkerResult;
}

/** The real `rmd triage review-follow-up-batch`: real git, claim, queue and landing. Only the paid worker and gh are doubles. */
function fixture(t: TestContext, notes: string[]) {
  const { dir: root } = ownedFixtureDir(t, "follow-up-batch");
  const home = join(root, "home");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  const config = { root, installRoot: REPO_ROOT, claudeBin: "/usr/bin/true" };
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify(config));
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: "fixture/private-ops", kinds: ["feedback"] }));
  const origin = (files: Record<string, string>) => {
    const bare = gitRepo({ bare: true, scope: t });
    const seed = gitRepo({ scope: t });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(seed.dir, path, ".."), { recursive: true });
      writeFileSync(join(seed.dir, path), text);
    }
    seed.git("add", "-A"); seed.git("commit", "--quiet", "-m", "chore: seed");
    seed.addRemote("origin", bare.dir); seed.git("push", "--quiet", "origin", "main");
    return bare;
  };
  const task = "- id: W1-T4\n  title: seed\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  status: queued\n  attempts: 0\n";
  const core = origin({ "plan/tasks.yaml": task, "MASTER-PLAN.md": "# fixture\n", "src/fixture.ts": "export const fixture = 1;\n" });
  const ops = origin({ "plan/tasks.yaml": "[]\n",
    ...Object.fromEntries([...notes, INCIDENT].map((id) => [`plan/feedback/${id}.yaml`, entryText(id, "2026-12-20T00:00:00.000Z")])) });
  mkdirSync(join(root, "repos"), { recursive: true });
  for (const [bare, name] of [[core, "remudero"], [ops, "private-ops"]] as const) {
    const clone = gitRepo({ cloneFrom: bare.dir, scope: t });
    clone.git("config", "user.name", "fixture"); clone.git("config", "user.email", "fixture@remudero.invalid");
    clone.git("worktree", "add", "--detach", join(root, "repos", name), "main");
  }
  const shim = ghShim([{ when: "pr list", stdout: "[]" }, { when: "pulls?", stdout: "[]" }, { when: "issue list", stdout: "[]" },
    { when: "pr create", stdout: "https://github.com/fixture/private-ops/pull/7" }]);
  const asked: Array<{ prompt: string; tools: string[] }> = [];
  const inEnv = async <T>(fn: () => Promise<T>): Promise<T> => {
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
    process.env.HOME = home; process.env.PATH = `${shim.dir}:${saved.PATH}`;
    try { return await withLiveWritesAllowed(fn); } finally { Object.assign(process.env, saved); }
  };
  const run = (answer: (prompt: string) => string | Partial<WorkerResult>) => inEnv(() => triageCommand([FOLLOW_UP_BATCH_ID], { config: config as never,
    spawn: (async (args: { prompt: string; tools?: string[] }) => {
      if ((args.tools ?? []).length === 0) return workerResult("{}");
      asked.push({ prompt: args.prompt, tools: args.tools! });
      const said = answer(args.prompt);
      return typeof said === "string" ? workerResult(said) : { ...workerResult(""), ...said };
    }) as never }));
  /** The daemon's pass an hour on, when closures have waited their time for company. */
  const sweep = () => inEnv(() => feedbackLandingSweepRungs(join(root, "repos", "remudero"),
    { stateRoot: root, planDestinationStateDir: join(root, "state"), clock: fixedClock(Date.now() + LANDING_COMPANY_WAIT_MS) }).perPoll());
  const ledger = () => readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const marker = () => readAutoTriageMarker(autoTriageMarkerPath(root));
  return { root, ops, core, run, sweep, ledger, marker, asked, shim };
}

const queuedIds = (root: string): string[] => queuedFeedbackLandings(root).map((path) => basename(path, ".yaml"));

test("a due weekly batch takes every waiting reviewer follow-up in one fire", async (t) => {
  const waiting = [note(1), INCIDENT, note(2), "fb-1797000000000-abcdef", note(3)];
  for (const last of [undefined, ago(7)]) {
    const decision = await decide(t, waiting, last);
    assert.equal(decision.fire && decision.feedbackId, FOLLOW_UP_BATCH_ID, decision.reason);
    assert.match(decision.reason, /a week has passed since the last batch of reviewer follow-ups/);
    assert.match(decision.reason, /waiting by class operator=1 evidence=0 incident=1 review-follow-up=3/);
  }
  const f = fixture(t, [note(1), note(2), note(3)]);
  assert.equal(await f.run(() => [1, 2, 3].map((n) => `KEEP ${note(n)}: not sure`).join("\n")), 0);
  assert.equal(f.asked.length, 1, "one worker reads the whole batch");
  for (const n of [1, 2, 3]) assert.ok(f.asked[0]!.prompt.includes(`note: ${note(n)}\n`), `the worker is given ${note(n)}`);
  assert.ok(!f.asked[0]!.prompt.includes(INCIDENT), "an incident is not a reviewer follow-up");
  assert.equal(f.asked[0]!.prompt.match(/<untrusted_external_data source="feedback-entry"/g)?.length, 3, "each note has its own envelope");
  assert.deepEqual(f.asked[0]!.tools, [...FOLLOW_UP_BATCH_TOOLS], "the worker has no tool that writes");
  const started = f.marker();
  assert.ok(started.kind === "ok" && started.marker.followUpBatchAt !== undefined, "the week starts at this batch");
  assert.equal(f.core.git("for-each-ref", "refs/rmd-triage/").trim(), "", "the claim is given back");
});

test("a reviewer follow-up is never triaged alone between batches", async (t) => {
  const between = await decide(t, [note(1), INCIDENT, note(2)], ago(6.9));
  assert.equal(between.fire && between.feedbackId, INCIDENT, between.reason);
  const alone = await decide(t, [note(1), note(2)], ago(1));
  assert.equal(alone.fire, false, "follow-ups alone fire nothing until the week is over");
  assert.match(alone.reason, /no feedback/);
  assert.deepEqual(withFollowUpBatch([INCIDENT], { kind: "absent" }, NOW), [INCIDENT], "no batch is due when no follow-up waits");
});

test("a batch closes only the notes its verdict names and keeps the rest new", async (t) => {
  const f = fixture(t, [1, 2, 3, 4, 5, 6].map(note));
  const code = await f.run((prompt) => prompt.includes("You are sorting 6 reviewer follow-up notes") ? [
    `CLOSE ${note(1)}: fixed on main, see src/fixture.ts`,
    `CLOSE ${note(2)}: a passing run, no defect`,
    `KEEP ${note(3)}: could not tell`,
    `CLOSE ${note(4)}:   `,
    `FILE ${note(5)}: src/fixture.ts returns the wrong value`,
    `CLOSE ${INCIDENT}: not a follow-up`,
  ].join("\n") : "ALREADY_DECIDED: W1-T4 already covers it");
  assert.equal(code, 0);
  assert.deepEqual(queuedIds(f.root).sort(), [note(1), note(2)], "a note with no line, an unknown id and an empty reason close nothing");
  assert.equal(f.asked.length, 2, "the picked note takes one ordinary triage run");
  assert.ok(f.asked[1]!.prompt.includes(`(plan/feedback/${note(5)}.yaml)`));
  const fires = f.marker();
  assert.equal(fires.kind === "ok" && fires.marker.fires.length, 1, "the filing run is recorded as a fire of its own");
  const [row] = f.ledger().filter((l) => l.step === "triage.follow_up_batch");
  assert.deepEqual([row!.read, row!.closed, row!.filed, row!.kept, row!.unruled], [6, 2, 1, 3, 2]);

  await f.sweep();
  assert.equal(f.ops.git("rev-list", "--count", `main..${LANDING_BRANCH}`).trim(), "1", "every closure lands in one commit");
  assert.deepEqual(f.ops.git("diff", "--name-only", "main", LANDING_BRANCH).trim().split("\n").map((path) => basename(path, ".yaml")),
    [note(1), note(2), note(5)], "the two closures, beside the picked note's own outcome");
  const landed = (id: string): string => f.ops.git("show", `${LANDING_BRANCH}:plan/feedback/${id}.yaml`);
  assert.match(landed(note(1)), /status: rejected[\s\S]*settled_reason: fixed on main, see src\/fixture\.ts/);
  assert.match(landed(note(2)), /status: rejected/);
  for (const n of [3, 4, 6]) assert.match(landed(note(n)), /status: new/);
});

test("a batch that fails or gives no ruling closes nothing and is due again", async (t) => {
  for (const answer of ["I looked at the notes and they seem fine.", { notStarted: "budget" } as never]) {
    const f = fixture(t, [note(1)]);
    await assert.rejects(f.run(() => answer));
    assert.deepEqual(queuedIds(f.root), []);
    const after = f.marker();
    assert.equal(after.kind === "ok" && after.marker.followUpBatchAt, undefined, "the failed batch does not use up the week");
    assert.equal(f.ledger().filter((l) => l.step === "triage.error").length, 1, "the failed-fire backoff can see it");
  }
});

test("a note the batch cannot save or file stays new and does not stop the others", async (t) => {
  const f = fixture(t, [1, 2, 3, 4].map(note));
  // A directory where the queue would put the note's closure, so that one closure cannot be saved.
  mkdirSync(join(f.root, "state", "feedback-landing-pending", "plan", "feedback", `${note(1)}.yaml`), { recursive: true });
  const code = await f.run((prompt) => {
    if (prompt.includes("You are sorting 4 reviewer follow-up notes")) return [`CLOSE ${note(1)}: done`, `CLOSE ${note(2)}: done`, `FILE ${note(3)}: a defect`, `FILE ${note(4)}: a defect`].join("\n");
    if (prompt.includes(`(plan/feedback/${note(3)}.yaml)`)) throw new Error("the worker crashed");
    return "ALREADY_DECIDED: W1-T4 already covers it";
  });
  assert.equal(code, 0);
  assert.deepEqual(queuedIds(f.root), [note(2)]);
  const [row] = f.ledger().filter((l) => l.step === "triage.follow_up_batch");
  assert.deepEqual([row!.closed, row!.filed, row!.kept], [1, 2, 1], "only a saved closure is counted");
  assert.ok(f.asked.some(({ prompt }) => prompt.includes(`(plan/feedback/${note(4)}.yaml)`)), "the next pick still runs");
});

test("a batch files at most the limit, and two different rulings on one note are none", () => {
  const entries = [1, 2, 3, 4, 5].map((n) => ({ id: note(n), ts: NOW.toISOString(), raw: "r", status: "new" }) as FeedbackEntry);
  const sorted = sortFollowUps(entries, [`CLOSE ${note(1)}: done`, ...[2, 3, 4].map((n) => `FILE ${note(n)}: a defect`), `CLOSE ${note(5)}: a`, `KEEP ${note(5)}: b`].join("\n"), 2);
  assert.deepEqual([sorted.close.map((c) => c.entry.id), sorted.file.map((e) => e.id), sorted.unruled], [[note(1)], [note(2), note(3)], 1]);
});

test("a closed reviewer follow-up never enters the feedback docket", (t) => {
  const { dir: root } = ownedFixtureDir(t, "follow-up-docket");
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  const at = ago(1).toISOString();
  for (const n of [1, 2, 3]) writeFileSync(join(root, "plan", "feedback", `${note(n)}.yaml`), entryText(note(n), at, "rejected"));
  const rows: Array<Record<string, unknown>> = [];
  runFeedbackDocketRung({ root } as never, join(root, "state", "ledger.ndjson"), "run", (step, extra) => { rows.push({ step, ...extra }); },
    { root, noteStore: root as never, now: () => NOW });
  assert.ok(rows.some((r) => r.step === "feedback_docket.empty") && !rows.some((r) => r.step === "feedback_docket.published"), "a week of closed follow-ups is no operator feedback");
  // Control: an operator's own rejected entry in the same window does enter.
  const other = ownedFixtureDir(t, "follow-up-docket-control").dir;
  mkdirSync(join(other, "plan", "feedback"), { recursive: true }); mkdirSync(join(other, "state"), { recursive: true });
  writeFileSync(join(other, "plan", "feedback", "fb-1.yaml"), entryText("fb-1", at, "rejected"));
  rows.length = 0;
  runFeedbackDocketRung({ root: other } as never, join(other, "state", "ledger.ndjson"), "run", (step, extra) => { rows.push({ step, ...extra }); },
    { root: other, noteStore: other as never, now: () => NOW });
  assert.ok(rows.some((r) => r.step === "feedback_docket.published"), JSON.stringify(rows));
});

test("a batch is one fire under the daily cap, the interval and the lock", async (t) => {
  const refused = async (o: Parameters<typeof decide>[3]): Promise<string> => {
    const decision = await decide(t, [note(1), INCIDENT], undefined, o);
    assert.equal(decision.fire, false);
    return decision.reason;
  };
  assert.match(await refused({ maxPerDay: 1, fires: [new Date(NOW.getTime() - 2 * 3_600_000)] }), /daily cap reached/);
  assert.match(await refused({ fires: [new Date(NOW.getTime() - 60_000)] }), /since the last fire/);
  assert.match(await refused({ lockPid: process.pid }), /triage lock held/);
  // One recorded fire is what the next decision counts, and it keeps the batch's own date.
  const path = join(ownedFixtureDir(t, "follow-up-marker").dir, "state", "marker.json");
  recordFollowUpBatch(path, NOW);
  const marker = recordAutoTriageFire(path, NOW, DAY);
  assert.deepEqual(marker, { fires: [NOW.toISOString()], followUpBatchAt: NOW.toISOString() });
  writeFileSync(path, JSON.stringify({ fires: [], followUpBatchAt: "soon" }));
  assert.equal(readAutoTriageMarker(path).kind, "corrupt", "an unreadable date fails closed");
  recordFollowUpBatch(path, NOW);
  assert.equal(readAutoTriageMarker(path).kind, "corrupt", "and is never overwritten by a batch");
  assert.equal(decideAutoTriage({ policy: { enabled: true, minIntervalMinutes: 60, maxPerDay: 5 }, deferralPending: true, dispatchCount: 0, laneBudget: 1,
    lockHeld: false, marker: readAutoTriageMarker(path), now: NOW, candidates: [FOLLOW_UP_BATCH_ID] }).fire, false);
});
