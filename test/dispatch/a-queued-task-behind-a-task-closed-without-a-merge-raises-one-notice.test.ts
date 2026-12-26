import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { readClosedDependencyRows, runDaemon, type DaemonDeps, type DaemonOpts } from "#src/lib/daemon.js";
import { ESCALATION_REPOSITORY_ENV, type AsyncIssueGateway, type OpenIssue } from "#src/lib/escalate.js";
import {
  CLOSED_DEPENDENCY_CLEARED_STEP, CLOSED_DEPENDENCY_ESCALATED_STEP, CLOSED_DEPENDENCY_RETRY_MS, CLOSED_DEPENDENCY_UPDATED_STEP,
  closedDependencyPairs, createClosedDependencyNotice, type ClosedDependencyPair,
} from "#src/lib/escalation-catalogue.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { checkQueueGovernor, DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const REPOSITORY = "test/remudero";
const MIN = 60_000;
const START = Date.UTC(2026, 0, 1);

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id, title: `Task ${id}`, repo: "remudero", type: "implement", verify: "auto", status: "queued", risk: "low", attempts: 0,
  depends_on: [], files: [`src/${id}.ts`], ...extra,
}) as Task;
const planOf = (...tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map((t) => [t.id, t])) }) as Plan;
/** W1-T2 waits on W1-T1, which was closed without a merged pull request of its own. */
const CLOSED = task("W1-T1", { status: "done" });
const WAITING = task("W1-T2", { depends_on: ["W1-T1"] });
const STUCK = planOf(CLOSED, WAITING);
const PAIR: ClosedDependencyPair = { waiting: "W1-T2", closed: "W1-T1" };
const OTHER: ClosedDependencyPair = { waiting: "W1-T4", closed: "W1-T3" };

interface Issue extends OpenIssue { state: "open" | "closed"; labels: string[]; closing?: string }

/** One instance's ledger and issue list, which outlive each daemon process. */
function instance(t: TestContext) {
  const ledger = writeLedger();
  t.after(() => rmSync(ledger.dir, { recursive: true, force: true }));
  const issues: Issue[] = [];
  const writes: string[] = [];
  let outage: string | undefined;
  const write = (what: string): void => {
    if (outage !== undefined) throw new Error(outage);
    writes.push(what);
  };
  const find = (url: string): Issue => issues.find((issue) => issue.url === url)!;
  const gateway: AsyncIssueGateway = {
    create: async (title, body, labels) => {
      write("create");
      const number = issues.length + 1;
      issues.push({ number, url: `https://github.com/${REPOSITORY}/issues/${number}`, state: "open", title, body, labels });
      return issues.at(-1)!.url;
    },
    listOpen: async () => issues.filter((issue) => issue.state === "open"),
    editBody: async (url, body) => { write("edit"); find(url).body = body; },
    comment: async () => { write("comment"); },
    closeWithComment: async (url, comment) => { write("close"); Object.assign(find(url), { state: "closed", closing: comment }); },
  };
  const rows = () => readClosedDependencyRows(ledger.dir);
  return { ledger, issues, writes, gateway, rows, fail: (reason: string | undefined) => { outage = reason; } };
}
type Instance = ReturnType<typeof instance>;

/** One daemon process over `passes`: each is the plan of one tick, with what that tick's reads and lanes answered. */
interface Pass { plan: Plan; until?: () => boolean; unread?: string[]; merged?: string[]; full?: boolean; deps?: Partial<DaemonDeps> }
async function daemon(world: Instance, passes: Pass[], deps: Partial<DaemonDeps> = {}, opts: DaemonOpts = {}) {
  let tick = 0;
  let reading = 0;
  const started: string[] = [];
  const faults: string[] = [];
  const pass = (): Pass => passes[Math.min(tick, passes.length - 1)]!;
  const summary = await runDaemon(passes[0]!.plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(START + tick * MIN),
    reloadPlan: () => pass().plan,
    refreshMerged: () => { const merged = pass().merged ?? []; return (id) => merged.includes(id); },
    isCreditIndeterminate: (id) => pass().unread?.includes(id) === true,
    openPrCount: () => pass().full ? 2 : 0,
    log: (step, fields) => { if (step === "daemon.escalation.failed") faults.push(String(fields?.error)); },
    checkStop: () => tick >= passes.length ? "every pass was made" : undefined,
    // The notice is written beside the tick, so a pass ends when its write is done: at `until`, else after the turns a write takes.
    sleep: async () => {
      const { until } = pass();
      for (let i = 0; until ? !until() && i < 1_000 : i < 10 || reading > 0; i++) await delay(2);
      tick++;
    },
    inboxResponder: { scope: { repository: REPOSITORY }, threadStorePath: `${world.ledger.dir}/threads.json`,
      ledgerPath: world.ledger.path, readItems: () => [], reframe: () => {} },
    closedDependencyNotice: {
      issues: world.gateway,
      readHistory: async () => { reading++; try { return await world.rows(); } finally { reading--; } },
    },
    runOne: async (id) => { started.push(id); return { runId: `run-${id}`, taskId: id, verdict: "review_pending", merged: false, costUsd: 0 } as never; },
    ...deps,
  }, { pollIntervalMs: MIN, ...opts });
  return { summary, started, faults };
}

test("a queued task behind a task closed without a merged pull request raises one notice that names both tasks", async (t) => {
  const world = instance(t);
  const run = await daemon(world, [{ plan: STUCK, until: () => world.issues.length > 0 }, { plan: STUCK }]);
  assert.deepEqual(run.faults, []);
  assert.deepEqual(run.started, [], "naming the wait starts neither task");
  assert.equal(world.issues.length, 1);
  const [issue] = world.issues;
  assert.equal(issue!.title, "[BLOCKED] daemon: Queued tasks wait on closed tasks that never merged");
  assert.match(issue!.body!, /^- W1-T2 waits on W1-T1$/m);
  assert.match(issue!.body!, /remove the dependency, if the work is on main/);
  assert.match(issue!.body!, /withdraw the waiting task/);
  assert.ok(issue!.labels.includes("needs-human"));
  assert.doesNotMatch(issue!.body!, /Task W1-T/, "a private title never reaches the notice");
});

test("the notice closes itself once no queued task waits on a closed task, and an unchanged list writes nothing", async (t) => {
  const world = instance(t);
  await daemon(world, [{ plan: STUCK, until: () => world.issues.length > 0 }, { plan: STUCK }, { plan: STUCK }]);
  const written = await world.rows();
  assert.deepEqual(written.map((row) => row.step), [CLOSED_DEPENDENCY_ESCALATED_STEP]);

  // A restarted daemon knows the list from the ledger alone.
  await daemon(world, [{ plan: STUCK }, { plan: STUCK }]);
  assert.deepEqual(world.writes, ["create"]);
  assert.equal((await world.rows()).length, 1);

  const freed = planOf(CLOSED, task("W1-T2", { status: "blocked", depends_on: ["W1-T1"] }));
  const run = await daemon(world, [{ plan: STUCK }, { plan: freed, until: () => world.issues[0]!.state === "closed" }, { plan: freed }]);
  assert.deepEqual(run.faults, []);
  assert.deepEqual(world.writes, ["create", "close"]);
  assert.match(world.issues[0]!.closing!, /No queued task waits on a closed task/);
  assert.deepEqual((await world.rows()).map((row) => row.step), [CLOSED_DEPENDENCY_ESCALATED_STEP, CLOSED_DEPENDENCY_CLEARED_STEP]);
});

test("a restart after the notice's row was archived opens no second issue", async (t) => {
  const world = instance(t);
  await daemon(world, [{ plan: STUCK, until: () => world.issues.length > 0 }]);
  const rows = readFileSync(world.ledger.path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  writeLedger([], { dir: world.ledger.dir, rotations: [{ at: "2026-01-02T00:00:00.000Z", rows, gz: true }] });
  await daemon(world, [{ plan: STUCK }, { plan: STUCK }]);
  assert.deepEqual(world.writes, ["create"]);
});

test("a task that waits on a dependency which is still queued raises no notice", async (t) => {
  const world = instance(t);
  const plan = planOf(task("W1-T1", { verify: "human" }), WAITING);
  const run = await daemon(world, [{ plan }, { plan }]);
  assert.deepEqual(run.started, []);
  assert.deepEqual(world.writes, []);
  assert.deepEqual(await world.rows(), []);
});

test("a credit read that failed neither opens the notice nor closes it", async (t) => {
  const world = instance(t);
  await daemon(world, [{ plan: STUCK, unread: ["W1-T1"] }, { plan: STUCK, unread: ["W1-T2"] }, { plan: STUCK, unread: ["W1-T1", "W1-T2"] }]);
  assert.deepEqual(world.writes, []);

  await daemon(world, [
    { plan: STUCK, until: () => world.issues.length > 0 },
    { plan: STUCK, unread: ["W1-T1"] }, { plan: STUCK, unread: ["W1-T2"] }, { plan: STUCK, unread: ["W1-T1", "W1-T2"] },
  ]);
  assert.deepEqual(world.writes, ["create"]);
  assert.equal(world.issues[0]!.state, "open");

  await daemon(world, [{ plan: STUCK, merged: ["W1-T1", "W1-T2"], until: () => world.issues[0]!.state === "closed" }]);
  assert.deepEqual(world.writes, ["create", "close"], "credit that was read, and is there, closes it");
});

test("a pass with no free lane walks no task, so it neither opens the notice nor closes it", async (t) => {
  const world = instance(t);
  const lanes = { laneCount: 2, wipLimit: 2 };
  await daemon(world, [{ plan: STUCK, full: true }, { plan: STUCK, full: true }], {}, lanes);
  assert.deepEqual(world.writes, []);
  await daemon(world, [{ plan: STUCK, until: () => world.issues.length > 0 }, { plan: STUCK, full: true }, { plan: STUCK, full: true }], {}, lanes);
  assert.deepEqual(world.writes, ["create"]);
});

test("a pass that walks only the expedited tasks does not close the notice", async (t) => {
  const world = instance(t);
  await daemon(world, [{ plan: STUCK, until: () => world.issues.length > 0 }]);
  const plan = planOf(CLOSED, WAITING, task("W1-T9", { expedite: "operator request" }));
  const run = await daemon(world, [{ plan }, { plan }], {
    checkQueueGovernor: () => checkQueueGovernor(3, { ...DEFAULT_SWEEP_POLICY, wipLimit: 3 }),
    readLedgerLines: () => [], readExpeditePastWipHistory: async () => [],
  });
  assert.deepEqual(run.started.slice(0, 1), ["W1-T9"], "precondition: the hold let the expedited task past");
  assert.deepEqual(world.writes, ["create"]);
});

test("a pass that fills its lane still reads every task, so a wait behind the pick is named", async (t) => {
  const world = instance(t);
  const plan = planOf(task("W1-T7", { priority: 0 }), task("W1-T8", { priority: 0 }), CLOSED, WAITING);
  let namedDuringTheRun = false;
  await daemon(world, [{ plan }], {
    runOne: async (id) => {
      for (let i = 0; world.issues.length === 0 && i < 1_000; i++) await delay(2);
      namedDuringTheRun = world.issues.length > 0;
      return { runId: `run-${id}`, taskId: id, verdict: "review_pending", merged: false, costUsd: 0 } as never;
    },
  }, { max: 1 });
  assert.equal(namedDuringTheRun, true);
  assert.deepEqual(world.writes, ["create"]);
});

test("a pass without the private catalog does not close the notice for that catalog's tasks", async (t) => {
  const world = instance(t);
  await daemon(world, [{ plan: STUCK, until: () => world.issues.length > 0 }]);
  const without = planOf(task("W1-T9", { verify: "human" }));
  await daemon(world, [{ plan: without }, { plan: without }], { readOpsTaskDispatch: () => ({ outcome: "unavailable", reason: "network" }) });
  assert.deepEqual(world.writes, ["create"]);
  await daemon(world, [{ plan: without, until: () => world.issues[0]!.state === "closed" }], { readOpsTaskDispatch: () => ({ outcome: "off" }) });
  assert.deepEqual(world.writes, ["create", "close"]);
});

test("a notice whose history cannot be read is reported and writes nothing", async (t) => {
  const world = instance(t);
  // A directory where the ledger should be: the daemon's own reader answers here, and fails.
  rmSync(world.ledger.path);
  mkdirSync(world.ledger.path);
  const run = await daemon(world, [{ plan: STUCK }, { plan: STUCK }], { closedDependencyNotice: { issues: world.gateway } });
  assert.deepEqual(run.faults, ["closed dependency history unreadable (1 ledger sources)"], "one row, not one per tick");
  assert.deepEqual(world.writes, []);
});

/** The notice alone, one process of it, at a clock the test moves. */
function notice(world: Instance, issues: AsyncIssueGateway | "the default" = world.gateway) {
  const clock = { at: START };
  const page = createClosedDependencyNotice({ repository: REPOSITORY, ledgerPath: world.ledger.path, clock: { now: () => clock.at } },
    { readHistory: world.rows, ...(issues === "the default" ? {} : { issues }) });
  return { clock, page, see: async (pairs: ClosedDependencyPair[]) => { await page.observe({ pairs, unread: () => false }); } };
}

test("a changed list edits the open issue, and the selector's order is not a change", async (t) => {
  const world = instance(t);
  const { see } = notice(world);
  await see([PAIR]);
  await see([OTHER, PAIR]);
  await see([PAIR, OTHER, PAIR]);
  assert.deepEqual(world.writes, ["create", "edit"]);
  assert.match(world.issues[0]!.body!, /- W1-T2 waits on W1-T1\n- W1-T4 waits on W1-T3/);
  await notice(world).see([OTHER]);
  assert.deepEqual(world.writes, ["create", "edit", "edit"], "a restarted daemon edits the same issue");
  assert.doesNotMatch(world.issues[0]!.body!, /W1-T2 waits/);
  assert.deepEqual((await world.rows()).map((row) => row.step),
    [CLOSED_DEPENDENCY_ESCALATED_STEP, CLOSED_DEPENDENCY_UPDATED_STEP, CLOSED_DEPENDENCY_UPDATED_STEP]);
});

test("after a person closes the issue, a shorter list stays quiet and a new pair is raised again", async (t) => {
  const world = instance(t);
  const { see } = notice(world);
  await see([PAIR, OTHER]);
  world.issues[0]!.state = "closed";
  await see([PAIR]);
  assert.deepEqual(world.writes, ["create"]);
  await see([PAIR, OTHER]);
  assert.deepEqual(world.writes, ["create", "create"]);
  assert.equal(world.issues[1]!.state, "open");
});

test("a write GitHub refused is tried again an hour later, also after a restart", async (t) => {
  const world = instance(t);
  const first = notice(world);
  world.fail("GitHub is down");
  await first.see([PAIR]);
  await first.see([PAIR]);
  assert.deepEqual((await world.rows()).map((row) => row.failure), ["issue delivery failed"]);
  world.fail(undefined);
  const second = notice(world);
  await second.see([PAIR]);
  assert.deepEqual(world.writes, [], "a restart does not shorten the wait");
  second.clock.at += CLOSED_DEPENDENCY_RETRY_MS;
  await second.see([PAIR]);
  assert.deepEqual(world.writes, ["create"]);

  world.fail("GitHub is down again");
  await second.see([]);
  assert.equal((await world.rows()).at(-1)!.failure, "GitHub is down again");
  assert.equal(world.issues[0]!.state, "open");
  world.fail(undefined);
  second.clock.at += CLOSED_DEPENDENCY_RETRY_MS;
  await second.see([]);
  assert.equal(world.issues[0]!.state, "closed");
});

test("a gateway that cannot edit or close leaves the issue as it was and says so", async (t) => {
  const world = instance(t);
  await notice(world).see([PAIR]);
  const { create, listOpen } = world.gateway;
  const bare = notice(world, { create, listOpen });
  await bare.see([PAIR, OTHER]);
  bare.clock.at += CLOSED_DEPENDENCY_RETRY_MS;
  await bare.see([]);
  assert.deepEqual((await world.rows()).slice(1).map((row) => row.failure),
    ["issue gateway cannot edit issues", "issue gateway cannot close issues"]);
  assert.equal(world.issues[0]!.state, "open");
});

test("an instance with nowhere private to file keeps the list in its ledger and tries no issue", async (t) => {
  const world = instance(t);
  const before = process.env[ESCALATION_REPOSITORY_ENV];
  process.env[ESCALATION_REPOSITORY_ENV] = "not a repository";
  t.after(() => { if (before === undefined) delete process.env[ESCALATION_REPOSITORY_ENV]; else process.env[ESCALATION_REPOSITORY_ENV] = before; });
  const { see } = notice(world, "the default");
  await see([PAIR]);
  await see([PAIR]);
  await see([]);
  const rows = await world.rows();
  assert.deepEqual(rows.map((row) => row.step), [CLOSED_DEPENDENCY_ESCALATED_STEP, CLOSED_DEPENDENCY_CLEARED_STEP]);
  assert.match(String(rows[0]!.unfiled), /is not <owner>\/<name>/);
});

test("a daemon that parks writes its notice before it exits", async (t) => {
  const world = instance(t);
  const slow: AsyncIssueGateway = { ...world.gateway, create: async (...args) => { await delay(100); return world.gateway.create(...args); } };
  const run = await daemon(world, [{ plan: STUCK }, { plan: STUCK }], {
    closedDependencyNotice: { issues: slow, readHistory: world.rows }, idleStarvedSupervised: true, confirmedOpenPrCount: () => 0, readLedgerLines: () => [],
  });
  assert.equal(run.summary.stopReason, "idle_starved");
  assert.deepEqual(world.writes, ["create"]);
  assert.equal((await world.rows()).length, 1);
});

test("a pass is skipped while the last one is still being written", async (t) => {
  const world = instance(t);
  const { page } = notice(world);
  assert.equal(page.settled(), undefined);
  const first = page.observe({ pairs: [PAIR], unread: () => false });
  assert.equal(page.observe({ pairs: [], unread: () => false }), undefined);
  await page.settled();
  await first;
  assert.deepEqual(world.writes, ["create"]);
});

test("only a queued task and an unretired closed dependency make a pair", () => {
  const plan = planOf(CLOSED, WAITING, task("W1-T3", { status: "done", retirement: "closed" }), task("W1-T5"),
    task("W1-T4", { depends_on: ["W1-T3", "W1-T5"] }), task("W1-T6", { status: "building" as Task["status"], depends_on: ["W1-T1"] }));
  assert.deepEqual(closedDependencyPairs(plan, {
    "unmet-deps": ["W1-T2", "W1-T4", "W1-T6", "W1-T404"], "status-done-without-credit": ["W1-T1", "W1-T3"],
  }), [PAIR]);
});
