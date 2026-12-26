import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { daemonDrainedQueueDeps } from "#src/cli/commands/daemon.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { runDaemon, type DaemonDeps, type DaemonOpts } from "#src/lib/daemon.js";
import { buildInstanceGatewayRoutes } from "#src/lib/instance-gateway.js";
import { appendLedger } from "#src/lib/ledger.js";
import { loadPlan } from "#src/lib/plan.js";
import { drainedQueuePlanner } from "#src/lib/product-plan-operation.js";
import {
  buildProductNoteRoutes, PRODUCT_NOTE_LONGEST_RETRY_MS, PRODUCT_NOTE_PR_CHECK_MS, PRODUCT_NOTE_RETRY_MS, PRODUCT_NOTE_TEXT_BYTES,
  PRODUCT_NOTES_DIR, PRODUCT_NOTES_PROGRESS_FILE, productNoteViews, productNotesPlanner, productNotesRunRecorded, readProductNotes, saveProductNote, tasksAnsweringNotes,
  type ProductNotesPlannerOptions, type ProductNotesTick,
} from "#src/lib/product-notes.js";
import { createService } from "#src/lib/service.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const repository = { owner: "craigoley", name: "arcade" };
const PR = "https://github.com/craigoley/arcade/pull/7";
const REPLAY = "The daily puzzle can be played twice, also after its answers were shown.";
type Call = { operationId: string; mode: string; brief: string; repoRoot: string };

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "product-notes").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const ledgerPath = join(stateDir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  let nowMs = Date.now();
  const clock: Clock = { ...fixedClock(0), now: () => nowMs, iso: () => new Date(nowMs).toISOString() };
  const calls: Call[] = [];
  const merged = new Set<string>();
  const planned = new Set<string>();
  let pr: "open" | "merged" | "closed" = "open";
  const row = (step: string, runId: string, taskId: string, extra: Record<string, unknown> = {}) =>
    appendLedger(ledgerPath, { run_id: runId, task_id: taskId, lane: "plan", step, ...extra }, { clock });
  const planner = (over: Partial<ProductNotesPlannerOptions> = {}) => productNotesPlanner({
    repository, stateDir, checkout: join(root, "repos", "arcade"), ledgerPath, clock, prState: () => pr,
    gateway: { async productPlan(call) { calls.push(call); return { outcome: "queued" }; } }, isAlive: () => true, ...over,
  });
  const tick = (over: Partial<ProductNotesTick> = {}): ProductNotesTick =>
    ({ admissionHold: () => undefined, inPlan: (id) => planned.has(id), isMerged: (id) => merged.has(id), ...over });
  /** What the last started plan run leaves on the ledger, in the shape `rmd plan` writes. */
  const finish = (rows: Array<[string, Record<string, unknown>]>, code = 0) => {
    const call = calls.at(-1)!;
    const runId = `run-${calls.length}`;
    row("plan.start", runId, "PLAN-create", { mode: "create", brief: call.brief });
    for (const [step, extra] of rows) row(step, runId, "PLAN-create", extra);
    row("ratify.cli_exited", "gateway", `product-plan:${call.operationId}`, { code });
  };
  let sent = 0;
  const note = (text: string) => {
    const saved = saveProductNote(stateDir, { text, submissionKey: `submission-${++sent}` }, clock);
    assert.equal(saved.state, "saved");
    nowMs += 1000;
    return saved.state === "saved" ? saved.note.id : "";
  };
  const view = (id: string) => productNoteViews(stateDir).find((entry) => entry.id === id)!;
  return { root, stateDir, ledgerPath, clock, calls, merged, planned, planner, tick, finish, note, view, row,
    pass: (ms: number) => { nowMs += ms; }, setPr: (state: typeof pr) => { pr = state; } };
}

test("W1-T18324: a note is planned once, in its own product's repository, and is followed until it is built", async (t) => {
  const f = fixture(t);
  const plan = f.planner();
  assert.deepEqual([(await plan(f.tick())).outcome, productNotesRunRecorded(f.stateDir)], ["none", false], "no note was ever saved here");
  const id = f.note(REPLAY);
  assert.equal(f.view(id).state, "received");
  assert.deepEqual(await plan(f.tick()), { outcome: "started", notes: [id], hold: true });
  assert.deepEqual([f.calls[0]!.mode, f.calls[0]!.repoRoot], ["create", join(f.root, "repos", "arcade")]);
  assert.match(f.calls[0]!.brief, new RegExp(`Operator note ${id}, sent .*:\\n  The daily puzzle can be played twice`));
  assert.deepEqual([f.view(id).state, productNotesRunRecorded(f.stateDir)], ["planning", true]);
  f.row("ratify.cli_started", "gateway", `product-plan:${f.calls[0]!.operationId}`, { pid: 1 });
  // A restarted daemon holds nothing in memory: the saved run and the child's own row still answer.
  assert.deepEqual([(await f.planner()(f.tick())).reason, f.calls.length], ["plan_run_live", 1]);

  f.finish([["plan.verdict", { action: "propose", detail: "one task" }], ["plan.note_tasks", { tasks: [{ id: "ARCADE-T9", notes: [id] }] }], ["pr.opened", { pr_url: PR }]], 1);
  assert.equal((await plan(f.tick())).outcome, "none", "an answered note asks for no second run, whatever the run's own exit code");
  assert.deepEqual([f.view(id).state, f.view(id).prUrl, f.view(id).tasks], ["plan_change_open", PR, ["ARCADE-T9"]]);
  f.planned.add("ARCADE-T9");
  await plan(f.tick());
  assert.equal(f.view(id).state, "planned");
  f.merged.add("ARCADE-T9");
  await plan(f.tick());
  assert.equal(f.view(id).state, "built");
  assert.equal(f.calls.length, 1);
});

test("W1-T18324: one run answers every waiting note, and a note it passed over is planned alone next", async (t) => {
  const f = fixture(t);
  const [first, second, third] = [f.note("one"), f.note("two"), f.note("three")];
  const plan = f.planner();
  assert.deepEqual((await plan(f.tick({ openPrTitles: ["#4 In\nprogress"] }))).notes, [first, second, third]);
  assert.match(f.calls[0]!.brief, /- #4 In progress/);
  f.finish([["plan.verdict", { action: "propose", detail: `add a task; ${second} is covered by ARCADE-T3` }],
    ["plan.note_tasks", { tasks: [{ id: "ARCADE-T9", notes: [first] }] }], ["pr.opened", { pr_url: PR }]]);
  assert.deepEqual((await plan(f.tick())).notes, [third], "only the note the run did not answer is asked again");
  assert.deepEqual([f.view(first).state, f.view(second).state, f.view(third).state], ["plan_change_open", "covered", "planning"]);
  assert.match(f.view(second).detail!, /ARCADE-T3/);
  f.finish([["plan.verdict", { action: "no_action", detail: "already covered by ARCADE-T2" }]]);
  await plan(f.tick());
  assert.deepEqual([f.view(third).state, f.view(third).detail], ["covered", "already covered by ARCADE-T2"]);

  const many = Array.from({ length: 6 }, (_, n) => f.note(`more ${n}`));
  assert.deepEqual((await plan(f.tick())).notes, many.slice(0, 5));
});

test("W1-T18324: a failed run is tried again ever later without a last try, and reads stuck with its reason from the second", async (t) => {
  const f = fixture(t);
  const id = f.note(REPLAY);
  const plan = f.planner();
  let wait = PRODUCT_NOTE_RETRY_MS;
  for (let failures = 1; failures <= 12; failures++) {
    assert.equal((await plan(f.tick())).outcome, "started", `try ${failures}`);
    f.finish([["plan.error", { error: "no PR opened" }]], 1);
    const report = await plan(f.tick());
    assert.deepEqual([report.outcome, report.dueAtMs], ["waiting", f.clock.now() + wait], "only the clock holds it");
    assert.deepEqual([f.view(id).state, f.view(id).detail], [failures < 2 ? "received" : "stuck", "no PR opened"]);
    f.pass(wait);
    wait = Math.min(wait * 2, PRODUCT_NOTE_LONGEST_RETRY_MS);
  }
  assert.equal(wait, PRODUCT_NOTE_LONGEST_RETRY_MS);
  assert.equal((await plan(f.tick())).outcome, "started");
  f.finish([["plan.verdict", { action: "propose", detail: "done" }], ["pr.opened", { pr_url: PR }]]);
  await plan(f.tick());
  assert.equal(f.view(id).state, "plan_change_open", "a late success clears the failures");
});

test("W1-T18324: a failing note never blocks a new one, and every way a run can end names its reason", async (t) => {
  const f = fixture(t);
  const plan = f.planner();
  const bad = f.note("bad");
  await plan(f.tick());
  f.finish([["plan.relint_refused", { violations: ["no files", "no claim"] }]], 1);
  const next = f.note("good");
  assert.deepEqual((await plan(f.tick())).notes, [next]);
  assert.equal(f.view(bad).detail, "the plan check refused it: no files; no claim");
  f.finish([["plan.verdict", { action: "grill", detail: "which button?" }], ["plan.grill_opened", { issue_url: "https://github.com/craigoley/arcade/issues/8" }]]);
  await plan(f.tick());
  assert.deepEqual([f.view(next).state, f.view(next).detail, f.view(next).issueUrl], ["question", "which button?", "https://github.com/craigoley/arcade/issues/8"]);
  f.pass(PRODUCT_NOTE_RETRY_MS);
  await plan(f.tick());
  f.row("ratify.handoff_failed", "gateway", `product-plan:${f.calls.at(-1)!.operationId}`, { reason: "no tree" });
  await plan(f.tick());
  assert.deepEqual([f.view(bad).state, f.view(bad).detail], ["stuck", "the plan run ended and gave no answer"]);
});

test("W1-T18324: a question asked of several notes at once is asked again of each alone", async (t) => {
  const f = fixture(t);
  const ids = [f.note("one"), f.note("two")];
  const plan = f.planner();
  await plan(f.tick());
  f.finish([["plan.verdict", { action: "grill", detail: "which one?" }]]);
  assert.deepEqual((await plan(f.tick())).notes, [ids[0]]);
  assert.equal(f.view(ids[1]!).state, "received");
});

test("W1-T18324: a plan change closed without merging says so, and one merged under other ids counts as planned", async (t) => {
  for (const [state, expected] of [["closed", "closed"], ["merged", "planned"], ["open", "plan_change_open"]] as const) {
    const f = fixture(t);
    const id = f.note(REPLAY);
    const plan = f.planner();
    await plan(f.tick());
    f.finish([["plan.verdict", { action: "propose", detail: "x" }], ["pr.opened", { pr_url: PR }]]);
    f.setPr(state);
    await plan(f.tick());
    assert.equal(f.view(id).state, "plan_change_open", "asked at most once per interval");
    f.pass(PRODUCT_NOTE_PR_CHECK_MS);
    await plan(f.tick());
    assert.equal(f.view(id).state, expected);
  }
});

test("W1-T18324 invariant: a hold, another plan run or an unreadable ledger starts no run", async (t) => {
  const f = fixture(t);
  const id = f.note(REPLAY);
  assert.deepEqual(await f.planner()(f.tick({ admissionHold: () => "governor:cost" })), { outcome: "held", notes: [id], reason: "governor:cost", hold: true });
  assert.equal((await f.planner({ gateway: {} })(f.tick())).reason, "handoff_unavailable");
  const operationId = "c".repeat(64);
  const since = f.clock.iso();
  writeFileSync(join(f.stateDir, "drained-queue-plan.craigoley.arcade.json"), JSON.stringify({ operationId, since, startedAt: since, merged: [] }));
  const other = { inFlight: (taskId: string) => taskId === `product-plan:${operationId}` };
  assert.equal((await f.planner({ otherGateways: [other] })(f.tick())).reason, "another_plan_run_is_live");
  assert.equal(f.calls.length, 0);
  // And the other way round: the drained queue's planner waits for a recorded notes run.
  const checkout = gitRepo({ scope: t, kind: "product-notes-checkout" });
  checkout.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const drained = await drainedQueuePlanner({ repository, stateDir: join(f.root, "elsewhere"), checkout: checkout.dir, ledgerPath: f.ledgerPath,
    findProduct: () => ({ state: "unregistered" }), proposeProduct: async () => { throw new Error("not a product"); }, gateway: {}, expand: {},
    notesRunRecorded: () => true })({ merged: [], admissionHold: () => undefined });
  assert.deepEqual([drained.outcome, drained.reason, drained.hold], ["refused", "notes_plan_run_live", true]);

  assert.equal((await f.planner({ gateway: { productPlan: async () => { throw new Error("rejected"); } } })(f.tick())).outcome, "started");
  const blind = join(f.root, "unlistable");
  writeFileSync(blind, "");
  assert.deepEqual([(await f.planner({ ledgerPath: join(blind, "ledger.ndjson") })(f.tick())).reason], ["ledger_unreadable"]);
});

test("W1-T18324: a finished run's tasks are matched to the notes they answer", (t) => {
  const { dir } = ownedFixtureDir(t, "product-note-tasks");
  const [a, b] = ["note-aaaaaaaaaaaaaaaa", "note-bbbbbbbbbbbbbbbb"];
  mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(dir, "plan", "tasks.d", "one.yaml"), `- id: ARCADE-T1\n  rationale: answers ${a}\n- id: ARCADE-T2\n  rationale: silent\n- note\n`);
  writeFileSync(join(dir, "plan", "tasks.yaml"), "{}\n");
  const files = ["plan/tasks.d/one.yaml", "plan/tasks.yaml", "MASTER-PLAN.md"];
  assert.deepEqual(tasksAnsweringNotes(dir, files, `${a} ${b}`, ["ARCADE-T1", "ARCADE-T2"]), [{ id: "ARCADE-T1", notes: [a] }]);
  assert.deepEqual(tasksAnsweringNotes(dir, files, b, ["ARCADE-T2"]), [{ id: "ARCADE-T2", notes: [b] }], "one note: every filed task answers it");
  assert.equal(tasksAnsweringNotes(dir, files, "Plan the next tasks", ["ARCADE-T2"]), undefined);
});

// ── The route, over HTTP and through the instance gateway ──

async function serve<T>(routes: Parameters<typeof createService>[0]["routes"], use: (call: (method: string, path: string, body?: unknown, token?: string) => Promise<{ status: number; body: Record<string, unknown> }>) => Promise<T>): Promise<T> {
  const server = createService({ routes, tokens: { read: "read-token", write: "write-token" } } as Parameters<typeof createService>[0]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await use(async (method, path, body, token = "write-token") => {
      const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    });
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}

function engine(root: string): string {
  mkdirSync(join(root, "engine", ".remudero"), { recursive: true });
  writeFileSync(join(root, "engine", ".remudero", "managed-repos.json"), JSON.stringify({ repos: ["craigoley/arcade"] }));
  return join(root, "engine");
}

test("W1-T18324: a product takes a note with no product record and no budget, once per send", async (t) => {
  const f = fixture(t);
  const routes = buildProductNoteRoutes({ stateDir: f.stateDir, ledgerPath: f.ledgerPath, repository: "craigoley/arcade", engineRoot: engine(f.root) });
  await serve(routes, async (call) => {
    const send = { text: ` ${REPLAY} `, submissionKey: "phone-0001" };
    const saved = await call("POST", "/v1/product-notes", send);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.replayed, (saved.body.note as { state: string }).state], [false, "received"]);
    assert.equal((await call("POST", "/v1/product-notes", send)).body.replayed, true);
    assert.equal((await call("POST", "/v1/product-notes", { ...send, text: "another" })).status, 409);
    for (const bad of [{}, { ...send, text: "x".repeat(PRODUCT_NOTE_TEXT_BYTES + 1) }, { ...send, text: "a\0b" }, { ...send, submissionKey: "no" }]) {
      assert.equal((await call("POST", "/v1/product-notes", bad)).status, 400);
    }
    assert.equal((await call("POST", "/v1/product-notes", send, "read-token")).status, 403, "the same write scope as the other controls");
    const list = await call("GET", "/v1/product-notes", undefined, "read-token");
    assert.deepEqual([list.body.accepts, (list.body.notes as Array<{ text: string }>).map(({ text }) => text)], [true, [REPLAY]]);
  });
  assert.equal(readFileSync(f.ledgerPath, "utf8").match(/panel\.product_note_saved/g)?.length, 1);
  assert.equal(readProductNotes(f.stateDir).length, 1);
});

test("W1-T18324: only an instance with a plan of its own takes a note, and core's notes stay with its feedback intake", async (t) => {
  const f = fixture(t);
  const engineRoot = engine(f.root);
  const registryPath = join(f.root, "registry.yaml");
  const entry = (name: string, repoName: string) => `  ${name}:\n    repo: ${repoName}\n    project: remudero\n    github_repo: craigoley/${repoName}\n    state_dir: /host/${name}\n`;
  writeFileSync(registryPath, `instances:\n${entry("core", "remudero")}${entry("arcade", "arcade")}${entry("ops", "remudero-ops")}`);
  for (const [name, repoName] of [["arcade", "arcade"], ["ops", "remudero-ops"]] as const) {
    mkdirSync(join(f.root, "instances", name, "state"), { recursive: true });
    mkdirSync(join(f.root, "instances", name, "repos", repoName, "plan"), { recursive: true });
    writeFileSync(join(f.root, "instances", name, "repos", repoName, "plan", "tasks.yaml"), "[]\n");
  }
  await serve(buildInstanceGatewayRoutes([], { registryPath, stateBase: join(f.root, "instances"), engineRoot, inboxSources: () => [] }), async (call) => {
    const send = { text: REPLAY, submissionKey: "phone-0001" };
    assert.equal((await call("POST", "/v1/i/arcade/product-notes", send)).status, 200);
    const ops = await call("POST", "/v1/i/ops/product-notes", send);
    assert.deepEqual([ops.status, ops.body.error], [409, "not_a_product"]);
    assert.equal((await call("POST", "/v1/i/core/product-notes", send)).status, 404);
  });
  assert.equal(readProductNotes(join(f.root, "instances", "arcade", "state")).length, 1);
});

// ── The daemon loop ──

function daemonFixture(t: TestContext) {
  const f = fixture(t);
  const file = join(f.root, "tasks.yaml");
  writeFileSync(file, "- id: ARCADE-T1\n  title: Queued work\n  repo: arcade\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/a.ts]\n");
  const run = async (extra: Partial<DaemonDeps>, ticks = 1, opts: DaemonOpts = {}) => {
    const rows: Array<Record<string, unknown> & { step: string }> = [];
    let slept = 0;
    const summary = await runDaemon(loadPlan(file), {
      ...hostIndependentDaemonDeps(), refreshMerged: () => (id: string) => id === "ARCADE-T1", runOne: async () => { throw new Error("unexpected dispatch"); },
      isCreditIndeterminate: () => false, readLedgerLines: () => [], confirmedOpenPrCount: () => 0, targetRepo: "arcade",
      checkStop: () => slept >= ticks ? "test stop" : undefined, sleep: async () => { slept++; },
      log: (step, fields) => { rows.push({ ...fields, step }); }, ...extra,
    }, opts);
    return { summary, rows };
  };
  return { ...f, run };
}

test("W1-T18324: the daemon plans a note while other tasks are queued, and logs a change once", async (t) => {
  const f = daemonFixture(t);
  const id = f.note(REPLAY);
  let ran = 0;
  const { rows } = await f.run({ planProductNotes: f.planner(), refreshMerged: () => () => false,
    runOne: async () => { ran++; throw new Error("the build is not under test"); } }, 2, { pollIntervalMs: 1 });
  assert.ok(ran > 0, "positive control: the queued task was dispatched in the same loop");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(rows.filter((row) => row.step === "product_notes.plan").map((row) => [row.outcome, row.notes])[0], ["started", [id]]);
});

test("W1-T18324: a note sent while a build runs is planned before that build ends", async (t) => {
  const f = daemonFixture(t);
  let sent = "", plannedDuringBuild = false;
  await f.run({ now: () => new Date(), planProductNotes: f.planner(), refreshMerged: () => (id) => f.merged.has(id),
    sleep: () => new Promise((resolve) => { setTimeout(resolve, 5); }), checkStop: () => f.merged.has("ARCADE-T1") ? "test stop" : undefined,
    runOne: async (taskId) => {
      sent = f.note(REPLAY);
      const until = Date.now() + 5000;
      while (f.calls.length === 0 && Date.now() < until) await new Promise((resolve) => { setTimeout(resolve, 5); });
      plannedDuringBuild = f.calls.length === 1;
      f.merged.add(taskId);
      return { taskId, runId: "build-1", merged: true, costUsd: 0, verdict: "merged" };
    } }, 1, { pollIntervalMs: 5 });
  assert.equal(plannedDuringBuild, true, "the build held the loop, and the note did not wait for it");
  assert.match(f.calls[0]!.brief, new RegExp(sent));
});

test("W1-T18324: an idle daemon stays up under a notes run, and parks until a failed one is due again", async (t) => {
  const f = daemonFixture(t);
  f.note(REPLAY);
  const live = await f.run({ planProductNotes: f.planner(), idleStarvedSupervised: true }, 2);
  assert.equal(live.summary.stopReason, "stopped");
  assert.ok(live.rows.some((row) => row.step === "daemon.idle_starved.stays_up" && row.reason === "plan_run"));
  f.finish([["plan.error", { error: "no PR opened" }]], 1);
  const wakes: Array<number | undefined> = [];
  const parked = await f.run({ planProductNotes: f.planner(), idleStarvedSupervised: true, recordIdleBoundary: (_since, wakeAt) => { wakes.push(wakeAt); } }, 3);
  assert.equal(parked.summary.stopReason, "idle_starved");
  assert.deepEqual(wakes, [f.clock.now() + PRODUCT_NOTE_RETRY_MS]);
});

test("W1-T18324: a note that cannot be read is named and keeps the daemon up", async (t) => {
  const f = daemonFixture(t);
  const id = f.note(REPLAY);
  writeFileSync(join(f.stateDir, PRODUCT_NOTES_DIR, `${id}.json`), "{");
  const { rows, summary } = await f.run({ planProductNotes: f.planner(), idleStarvedSupervised: true }, 2, { pollIntervalMs: 1 });
  assert.equal(rows.filter((row) => row.step === "product_notes.plan_failed").length, 1);
  assert.equal(summary.stopReason, "stopped");
  writeFileSync(join(f.stateDir, PRODUCT_NOTES_PROGRESS_FILE), "{");
  assert.throws(() => productNoteViews(f.stateDir));
});

test("W1-T18324: a stop signal or a cost ceiling holds the notes run", async (t) => {
  const f = daemonFixture(t);
  f.note(REPLAY);
  const { rows } = await f.run({ planProductNotes: f.planner(), workerAdmissionHold: () => ({ control: "STOP", detail: "operator" }) as never });
  assert.equal(f.calls.length, 0);
  assert.match(String(rows.find((row) => row.step === "product_notes.plan")?.reason), /hold/);
});

test("W1-T18324: a dedicated managed product's daemon is wired with the notes planner", async (t) => {
  const f = fixture(t);
  const id = f.note(REPLAY);
  const started: Call[] = [];
  const handle = { async productPlan(call: Call) { started.push(call); return { outcome: "queued" }; }, inFlight: () => false } as never;
  const wire = (isSelf: boolean) => daemonDrainedQueueDeps({ target: { owner: "craigoley", repo: "arcade", isSelf }, explicitPlan: false, engineRoot: engine(f.root),
    root: f.root, checkout: join(f.root, "checkout"), ledgerPath: f.ledgerPath, operatorUserIds: () => [], gateway: handle, expandGateway: () => handle, prState: () => "open", plays: { readJson: async () => ({ artifacts: [] }) } });
  assert.equal(wire(true).planProductNotes, undefined, "core keeps its own intake");
  assert.deepEqual((await wire(false).planProductNotes!(f.tick())).notes, [id]);
  assert.equal(started.length, 1);
});

// ── W1-T18997: a withdrawn task keeps no note open ──

const plannedOutcome = (tasks: string[]) => ({ state: "planned", prUrl: PR, tasks, inPlan: true, built: false, checkedAt: new Date().toISOString() });
const saveOutcomes = (stateDir: string, byNote: Record<string, unknown>) => writeFileSync(join(stateDir, PRODUCT_NOTES_PROGRESS_FILE),
  JSON.stringify({ version: 1, notes: Object.fromEntries(Object.entries(byNote).map(([id, outcome]) => [id, { failures: 0, outcome }])) }));

test("W1-T18997 a note stops waiting for a task the plan withdrew", async (t) => {
  const f = fixture(t);
  const [open, mixed, none] = [f.note("one"), f.note("two"), f.note("three")];
  saveOutcomes(f.stateDir, { [open]: plannedOutcome(["ARCADE-T1", "ARCADE-T2"]), [mixed]: plannedOutcome(["ARCADE-T1", "ARCADE-T2"]), [none]: plannedOutcome(["ARCADE-T2", "ARCADE-T3"]) });
  const withdrawn = new Set(["ARCADE-T2", "ARCADE-T3"]);
  const plan = f.planner();
  f.merged.add("ARCADE-T1");
  await plan(f.tick({ inPlan: () => true, isWithdrawn: (id) => withdrawn.has(id) }));
  assert.equal(f.view(open).state, "built", "the task that merged is built, and the withdrawn one is not waited for");
  assert.equal(f.view(mixed).state, "built");
  assert.equal(f.view(none).state, "covered");
  f.merged.delete("ARCADE-T1");
  saveOutcomes(f.stateDir, { [open]: plannedOutcome(["ARCADE-T1", "ARCADE-T2"]), [none]: plannedOutcome(["ARCADE-T2", "ARCADE-T3"]) });
  await plan(f.tick({ inPlan: () => true, isWithdrawn: (id) => withdrawn.has(id) }));
  assert.equal(f.view(open).state, "planned", "a task that can still be built keeps the note open");
  assert.deepEqual([f.view(none).state, f.view(none).tasks], ["covered", undefined], "a note whose tasks were all withdrawn is covered, never built");
  assert.match(f.view(none).detail!, /withdrew every task of this look \(ARCADE-T2, ARCADE-T3\) without building any of them/);
  saveOutcomes(f.stateDir, { [none]: plannedOutcome(["ARCADE-T2"]) });
  f.merged.add("ARCADE-T2");
  await plan(f.tick({ inPlan: () => true, isWithdrawn: (id) => withdrawn.has(id) }));
  assert.equal(f.view(none).state, "built", "a task that merged before it was withdrawn still counts");
});

test("W1-T18997 the daemon reads a withdrawal from the plan, and waits for a task that replaces it", async (t) => {
  const f = daemonFixture(t);
  writeFileSync(join(f.root, "tasks.yaml"), [
    "- {id: ARCADE-T1, title: Merged work, repo: arcade, type: implement, verify: auto, depends_on: [], status: queued, files: [src/a.ts]}",
    "- {id: ARCADE-T2, title: Withdrawn work, repo: arcade, type: implement, verify: auto, depends_on: [], status: blocked, retirement: withdrawn, files: [src/b.ts]}",
    "- {id: ARCADE-T3, title: Replaced work, repo: arcade, type: implement, verify: auto, depends_on: [], status: blocked, retirement: withdrawn, superseded_by: ARCADE-T4, files: [src/c.ts]}",
    "- {id: ARCADE-T4, title: Replacement, repo: arcade, type: implement, verify: auto, depends_on: [], status: blocked, files: [src/d.ts]}", ""].join("\n"));
  const [alone, replaced] = [f.note("one"), f.note("two")];
  saveOutcomes(f.stateDir, { [alone]: plannedOutcome(["ARCADE-T2"]), [replaced]: plannedOutcome(["ARCADE-T3"]) });
  const merged = new Set(["ARCADE-T1"]);
  const day = () => f.run({ planProductNotes: f.planner(), refreshMerged: () => (id) => merged.has(id) }, 1);
  await day();
  assert.equal(f.view(alone).state, "covered", "the daemon read the withdrawal from its plan");
  assert.equal(f.view(replaced).state, "planned", "the task that replaces a withdrawn one is still to land, and the note waits for it");
  merged.add("ARCADE-T4");
  await day();
  assert.equal(f.view(replaced).state, "covered", "once the replacement landed nothing is left to wait for");
});
