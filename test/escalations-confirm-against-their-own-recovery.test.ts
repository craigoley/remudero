/**
 * W1-T4069: a page opens once its condition outlasts most of its class's past episodes, and closes once the clear outlasts
 * the class's past false clears. The starvation tests go through the daemon's two hooks, which fire once per edge, and the
 * main-health rung, which is the call that runs again.
 */
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { PARK_MIN_WAIT_MS, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { FLEET_NOTICE_LABEL, NEEDS_HUMAN_LABEL, type AsyncIssueGateway, type IssueGateway } from "#src/lib/escalate.js";
import { escalateStarvation, escalateStarvationCleared, starvationSettler, type StarvationCensus } from "#src/lib/escalation-catalogue.js";
import { confirmEscalation, mainHealthEpisodes, readMainHealthEpisodes, starvationEpisodes, type EpisodeHistory } from "#src/lib/escalation-debounce.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { buildMainHealthRung, type MainHealthOutcome, type MainHealthRung } from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { loadPlan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

const MIN = 60_000;
const SHORTEST_RETRY = 2 * PARK_MIN_WAIT_MS;
type Row = Record<string, unknown>;
type State = "red" | "green" | "unread";

const none = { count: 0, ids: [], truncated: 0 };
const CENSUS: StarvationCensus = { circuitBroken: none, blocked: { count: 1, ids: ["W1-X"], truncated: 0 }, unmetDeps: none, retired: none };

/** Past episodes, newest ending an hour before `now`: `lengths` in minutes, each followed by a clear of `gap` minutes. */
function past(now: number, cls: "starvation" | "main", lengths: readonly number[], gap: number): Row[] {
  let at = now - 60 * MIN - lengths.reduce((sum, length) => sum + length + gap, 0) * MIN;
  const [open, close] = cls === "main" ? ["main.health.escalated", "main.health.resolved"] : ["dispatch.starvation.escalated", "dispatch.starvation.cleared"];
  return lengths.flatMap((length, i) => {
    const row = (step: string | undefined, ms: number) =>
      ({ ts: new Date(ms).toISOString(), run_id: `OLD-${i}`, task_id: cls, step, issue_url: `https://github.com/o/r/issues/${900 + i}` });
    const pair = [row(open, at), row(close, at + length * MIN)];
    at += (length + gap) * MIN;
    return pair;
  });
}

/** One daemon process over a ledger: a fake issue store, a fake clock, and main reading as `main.state`. */
function world(t: TestContext, rowsAt: (now: number) => Row[], opts: { repo?: string; path?: string; startMs?: number } = {}) {
  const clock = { now: opts.startMs ?? Date.now() };
  const path = opts.path ?? writeLedger(rowsAt(clock.now), { scope: t }).path;
  const main = { state: "green" as State, sha: "a".repeat(40), reads: 0 };
  const issues: Array<{ url: string; label: string; open: boolean; title: string; body: string; comments: string[] }> = [];
  const logs: Array<Row & { step: string }> = [];
  const gateway: IssueGateway = {
    create: (title, body, labels) => {
      const url = `https://github.com/o/r/issues/${issues.length + 1}`;
      issues.push({ url, label: labels[0]!, open: true, title, body, comments: [] });
      return url;
    },
    listOpen: (label) => issues.filter((issue) => issue.open && issue.label === label).map((issue, i) => ({ number: i + 1, ...issue })),
    comment: (url, body) => void issues.find((issue) => issue.url === url)!.comments.push(body),
    closeWithComment: (url, comment) => {
      const issue = issues.find((candidate) => candidate.url === url);
      issue?.comments.push(comment);
      if (issue) issue.open = false;
    },
  };
  const repo = opts.repo ?? "r";
  const fetch = ((args: string[]) => {
    const route = args[1] ?? "";
    if (route === `repos/o/${repo}`) return { default_branch: "main" };
    if (route === `repos/o/${repo}/commits/main`) {
      main.reads++;
      return { sha: main.sha };
    }
    if (route.includes("/check-runs?")) return { check_runs: main.state === "unread" ? [] : [{ name: "ci", status: "completed", conclusion: main.state === "red" ? "failure" : "success" }] };
    if (route.endsWith("/status")) return { statuses: [] };
    if (route.includes("/actions/runs?")) return { workflow_runs: [] };
    throw new Error(`unrouted gh api path: ${route}`);
  }) as GhApiFetcher;
  const log = (step: string, extra: Row = {}): void => {
    logs.push({ step, ...extra });
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) writeFileSync(path, JSON.stringify({ ts: new Date(clock.now).toISOString(), step, ...extra }) + "\n", { flag: "a" });
  };
  const start = (runId: string) => buildMainHealthRung("o", repo, {
    fetch, issues: gateway as AsyncIssueGateway, ledgerPath: path, runId, log, now: () => clock.now, readRequiredChecks: () => ["ci"],
  });
  const ctx = { owner: "o", repo, ledgerPath: path, runId: "RUN", issues: gateway };
  return {
    path, repo, clock, main, issues, logs, gateway, start,
    starve: () => escalateStarvation(CENSUS, ctx),
    clear: () => escalateStarvationCleared({ reason: "dispatchable-task", taskId: "W1-Y" }, ctx),
    pages: () => issues.filter((issue) => issue.label === NEEDS_HUMAN_LABEL),
    notices: () => issues.filter((issue) => issue.label === FLEET_NOTICE_LABEL),
    append: (row: Row) => writeFileSync(path, JSON.stringify({ ts: new Date(clock.now).toISOString(), ...row }) + "\n", { flag: "a" }),
    rows: (): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row),
  };
}
/** Calls the rung every two minutes, as the light pass does, for `minutes`. */
async function pass(w: ReturnType<typeof world>, rung: MainHealthRung, minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i += 2) {
    w.clock.now += 2 * MIN;
    await rung();
  }
}
const starvationPast = (now: number): Row[] => past(now, "starvation", [10, 20, 30, 30, 300], 15);
const mainPast = (now: number): Row[] => past(now, "main", [10, 20, 30, 30, 300], 15);

test("W1-T4069: a red then one green then red sequence keeps one issue open", async (t) => {
  const w = world(t, mainPast);
  const rung = w.start("RUN");
  w.main.state = "red";
  await pass(w, rung, 40);
  assert.equal(w.pages().length, 1, "the red outlasted most past reds, so it pages");
  const [page] = w.pages();

  w.main.state = "green";
  w.main.sha = "b".repeat(40);
  await pass(w, rung, 2);
  assert.equal(page!.open, true, "one green closes nothing");
  assert.ok(w.logs.some((row) => row.step === "escalation.confirmation_pending" && row.edge === "close"), "the waiting close is ledgered");
  w.main.state = "red";
  w.main.sha = "c".repeat(40);
  await pass(w, rung, 4);
  assert.deepEqual(w.issues.filter((issue) => issue.open).map((issue) => issue.url), [page!.url], "the same issue, and no sibling");
  assert.equal(w.pages().length, 1);

  w.main.state = "green";
  await pass(w, rung, 14);
  assert.equal(page!.open, true, "the clear has not yet outlasted the longest false clear");
  await pass(w, rung, 6);
  assert.equal(page!.open, false, "a clear that lasts closes the issue without any other call");
});

test("W1-T4069: a short starvation episode writes a fleet notice not needs-human", async (t) => {
  const w = world(t, starvationPast);
  const rung = w.start("RUN");
  await w.starve();
  assert.deepEqual([w.notices().length, w.pages().length], [1, 0]);
  assert.match(w.notices()[0]!.comments[0]!, /most of the last 5 episodes .* within 30 min/);
  await pass(w, rung, 10);
  assert.ok(w.rows().filter((row) => row.step === "escalation.confirmation_pending").length >= 5, "each judged tick is ledgered");
  await w.clear();
  await pass(w, rung, 20);
  assert.deepEqual([w.issues.length, w.pages().length, w.notices()[0]!.open], [1, 0, false], "no page, and the notice closes on its own");
  assert.deepEqual(starvationEpisodes(w.rows()).recoveries.at(-1), 10 * MIN, "a short episode still teaches the next bound");
});

test("W1-T4069: a class with no history escalates on the first observation", async (t) => {
  // Four ended episodes are fewer than show a majority.
  for (const rows of [() => [], (now: number) => [...past(now, "starvation", [10, 20, 30, 300], 15), ...past(now, "main", [10, 20, 30, 300], 15)]]) {
    const w = world(t, rows);
    const rung = w.start("RUN");
    w.append({ step: "run.start", run_id: "R", task_id: "T" });
    await w.starve();
    assert.deepEqual([w.pages().length, w.notices().length], [1, 0], "starvation pages at once");
    await w.clear();
    assert.equal(w.pages()[0]!.open, false, "and closes at once");
    w.main.state = "red";
    await rung();
    assert.deepEqual([w.pages().length, w.notices().length], [2, 0], "a red main pages at once");
    w.main.state = "green";
    w.clock.now += MIN;
    await rung();
    assert.equal(w.pages()[1]!.open, false);
  }
});

test("W1-T4069: two same-condition escalations inside the window yield one issue", async (t) => {
  const w = world(t, starvationPast);
  const first = w.start("RUN");
  await w.starve();
  await pass(w, first, 4);
  // A restart: the new process sees the same starvation as its own first one.
  const second = w.start("RUN-2");
  await w.starve();
  assert.equal(w.issues.length, 1, "the new process adopts the open notice");
  await pass(w, second, 40);
  assert.equal(w.pages().length, 1, "and pages from the start of the episode, once");
  // A ledger that lost the notice row still finds the open notice on GitHub.
  const lost = world(t, starvationPast);
  lost.start("RUN");
  await lost.starve();
  writeFileSync(lost.path, starvationPast(lost.clock.now).map((row) => JSON.stringify(row)).join("\n") + "\n");
  lost.start("RUN-2");
  await lost.starve();
  assert.equal(lost.issues.length, 1);
  assert.match(lost.issues[0]!.comments.at(-1)!, /already open/);
});

test("W1-T4069: a starvation that outlasts its bound pages a person although the hook fires once", async (t) => {
  const w = world(t, starvationPast);
  const rung = w.start("RUN");
  const create = w.gateway.create;
  await w.starve();
  await pass(w, rung, 30);
  assert.equal(w.pages().length, 0, "at the bound it still waits");
  w.gateway.create = () => { throw new Error("GitHub is down"); };
  await pass(w, rung, 6);
  assert.equal(w.pages().length, 0);
  w.gateway.create = create;
  await pass(w, rung, 264);
  assert.equal(w.pages().length, 1, "a page that failed to deliver stays owed, and is filed once");
  assert.match(w.pages()[0]!.body, /starved for 38 min/);
  assert.equal(w.notices()[0]!.open, false, "the notice gives way to the page");
  assert.match(w.notices()[0]!.comments.at(-1)!, /now a page/);
  await w.starve();
  assert.equal(w.issues.length, 2, "existing dedupe: the same episode is not reported again");

  await w.clear();
  await pass(w, rung, 2);
  w.append({ step: "run.start", run_id: "R", task_id: "T" });
  await w.starve();
  await pass(w, rung, 60);
  assert.deepEqual([w.issues.length, w.pages()[0]!.open], [2, true], "a false clear neither closes nor opens an issue");
  await w.clear();
  await pass(w, rung, 20);
  assert.equal(w.pages()[0]!.open, false);
  assert.equal(starvationEpisodes(w.rows()).recoveries.at(-1), 38 * MIN, "an episode counts only up to its late page");
});

test("W1-T4069: the bounds are still learned after a real ledger rotation", async (t) => {
  const w = world(t, (now) => [...starvationPast(now), ...mainPast(now),
    ...Array.from({ length: 200 }, (_, i) => ({ ts: new Date(now).toISOString(), run_id: `n${i}`, task_id: "n", step: "ci.polling", detail: "x".repeat(64) }))]);
  assert.equal(rotateLedger(w.path, { ceilingBytes: 1_000 }).rotated, true);
  // The live file of a host that rotated before W1-T19707, when a full file lost its oldest rows whatever they decide.
  writeFileSync(w.path, "");
  assert.equal(w.rows().some((row) => String(row.step).startsWith("main.health.")), false, "main's rows left the live file, as on a host");
  assert.equal(confirmEscalation("dispatch-starvation", { edge: "open", sinceMs: 0, nowMs: 1, history: starvationEpisodes(w.rows()) }).basis, "no-history");
  assert.equal(confirmEscalation("main-health", { edge: "open", sinceMs: 0, nowMs: 1, history: await readMainHealthEpisodes(w.path) }).bound_ms, 30 * MIN);

  const rung = w.start("RUN");
  w.main.state = "red";
  await rung();
  await w.starve();
  assert.deepEqual([w.notices().length, w.pages().length], [2, 0], "both classes hold their page");
  assert.equal(rotateLedger(w.path, { ceilingBytes: 100 }).rotated, true);
  // A restart after another rotation still counts both episodes from their start.
  const next = w.start("RUN-2");
  await next();
  await w.starve();
  await pass(w, next, 32);
  assert.deepEqual([w.notices().map((issue) => issue.open), w.pages().length], [[false, false], 2]);
});

test("W1-T4069: an ordinary rotation keeps starvation's past in the live file", (t) => {
  const w = world(t, (now) => [...starvationPast(now),
    ...Array.from({ length: 200 }, (_, i) => ({ ts: new Date(now).toISOString(), run_id: `n${i}`, task_id: "n", step: "ci.polling", detail: "x".repeat(64) }))]);
  assert.equal(rotateLedger(w.path, { ceilingBytes: 10_000 }).rotated, true);
  assert.deepEqual(starvationEpisodes(w.rows()).recoveries, [10, 20, 30, 30, 300].map((minutes) => minutes * MIN));
});

test("W1-T4069: a history that cannot be read pages at once instead of staying silent", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = world(t, starvationPast);
  const rung = w.start("RUN");
  const read = fs.readFileSync;
  const unread = t.mock.method(fs, "readFileSync", ((path: string, encoding: "utf8") => {
    if (path === w.path) throw new Error("EIO: the ledger does not read");
    return read(path, encoding);
  }) as typeof fs.readFileSync);
  await w.starve();
  assert.deepEqual([w.pages().length, w.notices().length], [1, 0]);
  assert.throws(() => w.clear(), /EIO/, "a clear that cannot find its issue is reported, not swallowed");
  unread.mock.restore();
  w.append({ step: "run.start", run_id: "R", task_id: "T" });
  await pass(w, rung, 20);
  assert.equal(w.pages()[0]!.open, false, "and a later call finds the issue and closes it");

  // The ledger is lost while a page waits: nothing can be filed or recorded, so the page stays owed until it can.
  const lost = world(t, starvationPast);
  const lostRung = lost.start("RUN");
  await lost.starve();
  const kept = readFileSync(lost.path);
  rmSync(lost.path);
  mkdirSync(lost.path);
  await pass(lost, lostRung, 2);
  for (const reason of ["starvation history unreadable", "starvation confirmation failed", "starvation page failed"]) {
    assert.ok(lost.logs.some((row) => row.step === "daemon.escalation.failed" && row.reason === reason), reason);
  }
  rmSync(lost.path, { recursive: true });
  writeFileSync(lost.path, kept);
  await pass(lost, lostRung, 40);
  assert.equal(lost.pages().length, 1);

  // An archive that does not open costs only the episodes in it.
  const torn = world(t, starvationPast);
  writeFileSync(join(torn.path, "..", "ledger.2026-01-01T00-00-00-000Z.ndjson.gz"), "not gzip");
  writeFileSync(torn.path, `{"step":"run.start",torn\n`, { flag: "a" });
  await torn.start("RUN")();
  await torn.starve();
  assert.deepEqual([torn.pages().length, torn.notices().length], [0, 1]);
  assert.ok(torn.logs.some((row) => row.reason === "starvation archives unreadable"));

  // Main's history has an archive that does not open.
  const main = world(t, mainPast);
  writeFileSync(join(main.path, "..", "ledger.2026-01-01T00-00-00-000Z.ndjson.gz"), "not gzip");
  main.main.state = "red";
  await main.start("RUN")();
  assert.deepEqual([main.pages().length, main.notices().length], [1, 0]);
  assert.ok(main.logs.some((row) => row.step === "main.health.error" && row.source === "episode_history"));
});

/** One daemon process of a product target over `w`'s ledger, with the real loop, hooks and rung: it ends when it parks or
 *  after `polls` idle polls of a minute. */
async function daemonRun(t: TestContext, w: ReturnType<typeof world>, runId: string,
  opts: { starved?: boolean; polls?: number; over?: (rung: MainHealthRung) => Partial<DaemonDeps> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}held-page-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, `- id: SITE-T1\n  title: One task\n  repo: r\n  type: implement\n  verify: auto\n  depends_on: []\n  status: ${opts.starved === false ? "merged" : "blocked"}\n`);
  const rung = w.start(runId);
  const ctx = { owner: "o", repo: w.repo, ledgerPath: w.path, runId, issues: w.gateway };
  let slept = 0;
  let ended = false;
  let passing: Promise<MainHealthOutcome> | undefined;
  const rows: Array<Row & { step: string }> = [];
  const wakes: Array<number | undefined> = [];
  const summary = await runDaemon(loadPlan(file), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(w.clock.now),
    refreshMerged: () => () => opts.starved === false,
    runOne: async (id) => { throw new Error(`unexpected dispatch of ${id}`); },
    isCreditIndeterminate: () => false,
    readLedgerLines: () => [],
    confirmedOpenPrCount: () => 0,
    idleStarvedSupervised: true,
    targetRepo: "remudero-site",
    sweep: async () => {
      passing = rung();
      await passing;
    },
    onStarvation: (census) => escalateStarvation(census, ctx),
    onStarvationCleared: (info) => escalateStarvationCleared(info, ctx),
    heldPageDueAtMs: rung.heldPageDueAtMs,
    recordIdleBoundary: (_since, wakeAtMs) => { wakes.push(wakeAtMs); },
    checkStop: () => slept >= (opts.polls ?? 4) ? "test stop" : undefined,
    // A real pass ends well inside one idle sleep.
    sleep: async () => {
      await passing;
      await delay(50);
      if (ended) return;
      slept++;
      w.clock.now += MIN;
    },
    log: (step, extra) => { rows.push({ step, ...extra }); },
    ...opts.over?.(rung),
  });
  ended = true;
  return { reason: summary.stopReason, ticks: rows.filter((row) => row.step === "daemon.tick").length, wakes, staysUp: rows.filter((row) => row.step === "daemon.idle_starved.stays_up").map((row) => row.reason),
    enter: rows.filter((row) => row.step === "daemon.idle_starved.enter") };
}

test("W1-T4069: a daemon that parks with a held page wakes when the page is due", async (t) => {
  const w = world(t, starvationPast);
  const dueAtMs = w.clock.now + 30 * MIN + 1;
  const parked = await daemonRun(t, w, "RUN");
  assert.deepEqual([parked.reason, parked.wakes], ["idle_starved", [dueAtMs]]);
  assert.equal(parked.enter[0]!.wake_at, new Date(dueAtMs).toISOString());
  assert.deepEqual([w.notices().length, w.pages().length], [1, 0]);

  // Woken early by something else, it parks again for the same time.
  w.clock.now += 5 * MIN;
  assert.deepEqual((await daemonRun(t, w, "RUN-2")).wakes, [dueAtMs]);
  assert.equal(w.issues.length, 1);

  // At the due time the next process files the page on its first idle tick, and no process files another.
  w.clock.now = dueAtMs;
  const woken = await daemonRun(t, w, "RUN-3");
  assert.deepEqual([woken.reason, woken.ticks, woken.wakes], ["idle_starved", 1, [undefined]]);
  assert.deepEqual([w.pages().length, w.notices()[0]!.open], [1, false]);
  w.clock.now += 60 * MIN;
  await daemonRun(t, w, "RUN-4");
  assert.equal(w.issues.length, 2);

  // When the queue is no longer starved the close is held the same way, and the last process parks with nothing held.
  const clearing = await daemonRun(t, w, "RUN-5", { starved: false });
  assert.deepEqual([clearing.reason, w.pages()[0]!.open], ["idle_starved", true]);
  assert.ok(clearing.wakes[0]! > w.clock.now);
  w.clock.now = clearing.wakes[0]!;
  assert.deepEqual((await daemonRun(t, w, "RUN-6", { starved: false })).wakes, [undefined]);
  assert.equal(w.pages()[0]!.open, false);
});

test("W1-T4069: a woken daemon whose queue is no longer starved closes the notice and files no page", async (t) => {
  const w = world(t, starvationPast);
  await daemonRun(t, w, "RUN");
  w.clock.now += 40 * MIN;
  const closing = await daemonRun(t, w, "RUN-2", { starved: false });
  w.clock.now = closing.wakes[0]!;
  assert.deepEqual((await daemonRun(t, w, "RUN-3", { starved: false })).wakes, [undefined]);
  assert.deepEqual([w.pages().length, w.notices().map((issue) => issue.open)], [0, [false]]);
});

test("W1-T4069: a held page due within the shortest park keeps the daemon up, and it files the page", async (t) => {
  const w = world(t, starvationPast);
  await daemonRun(t, w, "RUN");
  w.clock.now += 30 * MIN - PARK_MIN_WAIT_MS / 2;
  const run = await daemonRun(t, w, "RUN-2", { polls: 20 });
  assert.deepEqual([run.staysUp[0], run.reason, run.wakes], ["work_due_soon", "idle_starved", [undefined]]);
  assert.equal(w.pages().length, 1);
});

test("W1-T4069: a held red main and its held close give the parked daemon their due times too", async (t) => {
  const w = world(t, mainPast);
  w.main.state = "red";
  const dueAtMs = w.clock.now + 30 * MIN + 1;
  assert.deepEqual((await daemonRun(t, w, "RUN", { starved: false })).wakes, [dueAtMs]);
  assert.deepEqual([w.notices().length, w.pages().length], [1, 0]);
  w.clock.now = dueAtMs;
  assert.deepEqual((await daemonRun(t, w, "RUN-2", { starved: false })).wakes, [undefined]);
  assert.equal(w.pages().length, 1);
  w.main.state = "green";
  const closeAtMs = w.clock.now + 15 * MIN + 1;
  assert.deepEqual((await daemonRun(t, w, "RUN-3", { starved: false })).wakes, [closeAtMs]);
  w.clock.now = closeAtMs;
  assert.deepEqual((await daemonRun(t, w, "RUN-4", { starved: false })).wakes, [undefined]);
  assert.equal(w.pages()[0]!.open, false);
});

test("W1-T4069: with nothing held the park is what it is without the hook, and an unknown hold parks after one try", async (t) => {
  for (const [starved, rows] of [[true, () => []], [false, () => []], [false, (now: number) => [...starvationPast(now), ...mainPast(now)]]] as const) {
    const parks = [];
    for (const over of [undefined, () => ({ heldPageDueAtMs: undefined })]) {
      const w = world(t, rows, { startMs: 1_800_000_000_000 });
      parks.push(await daemonRun(t, w, "RUN", { starved, ...(over ? { over } : {}) }));
    }
    assert.equal(parks[0]!.reason, "idle_starved");
    assert.deepEqual(parks[0], parks[1]);
    assert.equal("wake_at" in parks[0]!.enter[0]!, false);
  }

  // No pass runs the rung, so the first question starts the try that reads what an earlier process left held.
  const unread = world(t, starvationPast);
  // Nothing here waits for that try, so a loaded host may poll more than once before it ends: count tries, not polls.
  const run = await daemonRun(t, unread, "RUN", { starved: false, polls: 400, over: () => ({ sweep: undefined }) });
  assert.deepEqual([run.reason, run.staysUp, unread.main.reads, run.wakes], ["idle_starved", ["work_due_soon"], 1, [undefined]]);

  // A hold that changes while the park is being made stops it.
  const held = world(t, starvationPast);
  let asked = 0;
  const moved = await daemonRun(t, held, "RUN-2", { starved: false, polls: 1, over: () => ({ heldPageDueAtMs: () => ++asked === 2 ? held.clock.now : undefined }) });
  assert.deepEqual([moved.reason, moved.wakes], ["stopped", []]);
});

/** The archives, with one that does not open; it returns the way to remove it. */
function tearArchive(w: ReturnType<typeof world>): () => void {
  const path = join(w.path, "..", "ledger.2026-01-01T00-00-00-000Z.ndjson.gz");
  writeFileSync(path, "not gzip");
  return () => rmSync(path);
}

test("W1-T4069: the daemon command gives a product target's loop the due time of the rung it built", async (t) => {
  const { dir: home } = ownedFixtureDir(t, "held-page-wiring");
  const root = join(home, "Remudero");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  const planPath = join(home, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const shim = ghShim([{ when: "", exit: 97 }], { kind: "held-page-wiring", parent: home });
  setProcessEnv(t, { HOME: home, PATH: `${shim.dir}:${process.env.PATH ?? ""}` });
  const answers: Array<number | undefined> = [];
  await daemonCommand(["--repo", "remudero-sandbox", "--plan", planPath, "--max", "0"], {
    runDaemon: async (_plan, deps) => {
      const ask = () => answers.push(deps.heldPageDueAtMs?.(SHORTEST_RETRY));
      const askedAtMs = Date.now();
      ask();
      assert.ok(answers[0]! >= askedAtMs && answers[0]! <= Date.now(), "nothing has been tried yet, so it is due now");
      for (let i = 0; i < 200 && answers.at(-1) !== undefined; i++) {
        await delay(50);
        ask();
      }
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  });
  assert.equal(answers.at(-1), undefined, "the first question started the try that found nothing held");
});

test("W1-T4069: a due page whose main cannot be judged parks the daemon for one more bound, and goes out once it can", async (t) => {
  const w = world(t, mainPast);
  w.main.state = "red";
  const [dueAtMs] = (await daemonRun(t, w, "RUN", { starved: false })).wakes;
  w.main.state = "unread";
  let wakeAtMs = dueAtMs!;
  for (const runId of ["RUN-2", "RUN-3"]) {
    w.clock.now = wakeAtMs;
    const run = await daemonRun(t, w, runId, { starved: false });
    assert.deepEqual([run.reason, run.ticks, run.wakes], ["idle_starved", 1, [wakeAtMs + 30 * MIN]], "one try, then a later wake");
    wakeAtMs = run.wakes[0]!;
  }
  assert.equal(w.pages().length, 0);
  w.main.state = "red";
  w.clock.now = wakeAtMs;
  assert.deepEqual((await daemonRun(t, w, "RUN-4", { starved: false })).wakes, [undefined]);
  assert.equal(w.pages().length, 1);
});

test("W1-T4069: a main that cannot be judged and archives that cannot be read park the daemon after one try", async (t) => {
  const w = world(t, mainPast);
  w.main.state = "red";
  const [dueAtMs] = (await daemonRun(t, w, "RUN", { starved: false })).wakes;
  const mend = tearArchive(w);
  w.main.state = "unread";
  w.clock.now = dueAtMs!;
  const run = await daemonRun(t, w, "RUN-2", { starved: false });
  assert.deepEqual([run.ticks, run.wakes], [1, [dueAtMs! + SHORTEST_RETRY]]);
  mend();
  w.main.state = "red";
  w.clock.now = run.wakes[0]!;
  assert.deepEqual((await daemonRun(t, w, "RUN-3", { starved: false })).wakes, [undefined]);
  assert.deepEqual([w.pages().length, w.notices()[0]!.open], [1, false]);
});

test("W1-T4069: a page or a close that GitHub refuses is tried once per wake until it is taken", async (t) => {
  const down = () => { throw new Error("GitHub is down"); };
  for (const cls of ["starvation", "main"] as const) {
    const w = world(t, cls === "main" ? mainPast : starvationPast);
    const starved = cls === "starvation";
    w.main.state = starved ? "green" : "red";
    const { create, closeWithComment } = w.gateway;
    const [dueAtMs] = (await daemonRun(t, w, "RUN", { starved })).wakes;
    w.gateway.create = down;
    w.clock.now = dueAtMs!;
    const run = await daemonRun(t, w, "RUN-2", { starved });
    assert.deepEqual([run.ticks, run.wakes, w.pages().length], [1, [dueAtMs! + 30 * MIN], 0], cls);
    w.gateway.create = create;
    w.clock.now = run.wakes[0]!;
    assert.deepEqual((await daemonRun(t, w, "RUN-3", { starved })).wakes, [undefined]);
    assert.equal(w.pages().length, 1, `${cls}: the page goes out once GitHub takes it`);
    if (starved) continue;

    w.main.state = "green";
    const [closeAtMs] = (await daemonRun(t, w, "RUN-4", { starved })).wakes;
    w.gateway.closeWithComment = down;
    w.clock.now = closeAtMs!;
    const refused = await daemonRun(t, w, "RUN-5", { starved });
    assert.deepEqual([refused.ticks, refused.wakes], [1, [closeAtMs! + SHORTEST_RETRY]], "the learned bound is shorter than a park");
    w.gateway.closeWithComment = closeWithComment;
    w.clock.now = refused.wakes[0]!;
    assert.deepEqual((await daemonRun(t, w, "RUN-6", { starved })).wakes, [undefined]);
    assert.equal(w.pages()[0]!.open, false);
  }

  // With no learned bound the first observation pages, and an undelivered one is still tried again.
  const fresh = world(t, () => []);
  fresh.main.state = "red";
  const { create } = fresh.gateway;
  fresh.gateway.create = down;
  const at = fresh.clock.now;
  assert.deepEqual((await daemonRun(t, fresh, "RUN", { starved: false })).wakes, [at + SHORTEST_RETRY]);
  fresh.gateway.create = create;
  fresh.clock.now = at + SHORTEST_RETRY;
  assert.deepEqual((await daemonRun(t, fresh, "RUN-2", { starved: false })).wakes, [undefined]);
  assert.equal(fresh.pages().length, 1);
});

test("W1-T4069: a starvation whose history is not read keeps the daemon up for one try only", async (t) => {
  // The archives are never read, because the rung never runs: the live file's history gives the due time.
  const w = world(t, starvationPast);
  const rung = w.start("RUN");
  const settling = starvationSettler({ owner: "o", repo: "r", ledgerPath: w.path, runId: "RUN", issues: w.gateway, clock: clockFromMillisFn(() => w.clock.now), log: () => {} });
  assert.equal(settling.dueAtMs(SHORTEST_RETRY), w.clock.now, "nothing has been tried yet");
  await w.starve();
  const dueAtMs = w.clock.now + 30 * MIN + 1;
  assert.equal(settling.dueAtMs(SHORTEST_RETRY), dueAtMs);
  assert.equal(rung.heldPageDueAtMs(SHORTEST_RETRY), w.clock.now, "main has not been observed yet");

  // The next process cannot read the ledger itself.
  const next = starvationSettler({ owner: "o", repo: "r", ledgerPath: w.path, runId: "RUN-2", issues: w.gateway, clock: clockFromMillisFn(() => w.clock.now), log: () => {} });
  const kept = readFileSync(w.path);
  rmSync(w.path);
  mkdirSync(w.path);
  await next.settle();
  assert.equal(next.dueAtMs(SHORTEST_RETRY), w.clock.now + SHORTEST_RETRY);
  rmSync(w.path, { recursive: true });
  writeFileSync(w.path, kept);
  w.clock.now = dueAtMs;
  await w.starve();
  assert.equal(w.pages().length, 1);
});

test("W1-T4069: a starvation hook with no rung in its process pages early, never late", async (t) => {
  const first = world(t, starvationPast);
  await first.start("RUN")();
  await first.starve();
  const rows = first.rows();
  const next = world(t, () => rows, { startMs: first.clock.now + 5 * MIN });
  await next.starve();
  assert.deepEqual([next.pages().length, next.notices().length], [1, 0]);
});

test("W1-T4069: an episode an earlier process left open is closed once its end shows in the ledger", async (t) => {
  const w = world(t, starvationPast);
  await w.start("RUN")();
  await w.starve();
  const next = w.start("RUN-2");
  await pass(w, next, 4);
  assert.equal(w.notices()[0]!.open, true, "nothing says it ended yet");
  w.append({ step: "run.start", run_id: "R", task_id: "T" });
  await pass(w, next, 20);
  assert.equal(w.notices()[0]!.open, false);

  // A pending close survives the restart too.
  await w.starve();
  await w.clear();
  await pass(w, w.start("RUN-3"), 24);
  assert.deepEqual(w.notices().map((issue) => issue.open), [false, false]);
});

test("W1-T4069: a hook that fires while a page is being filed waits for it", async (t) => {
  const w = world(t, starvationPast);
  const rung = w.start("RUN");
  await w.starve();
  const create = w.gateway.create;
  let release!: () => void;
  const filing = new Promise<void>((resolve) => { release = resolve; });
  (w.gateway as AsyncIssueGateway).create = async (...args) => { await filing; return create(...args); };
  w.clock.now += 40 * MIN;
  const paging = rung();
  const cleared = w.clear();
  const again = w.starve();
  release();
  await Promise.all([paging, cleared, again]);
  assert.equal(w.pages().length, 1);
  await w.clear();
  await pass(w, rung, 20);
  assert.equal(w.pages()[0]!.open, false, "the page filed during the clear is still found and closed");
});

test("W1-T4069: an issue that cannot be closed costs a row or a log line, never a throw", async (t) => {
  for (const closeWithComment of [undefined, () => { throw new Error("comments are off"); }]) {
    const w = world(t, starvationPast);
    const rung = w.start("RUN");
    await w.starve();
    w.gateway.closeWithComment = closeWithComment;
    await pass(w, rung, 40);
    const page = w.rows().findLast((row) => row.stage === "page")!;
    assert.deepEqual([page.delivered, page.notice_closed], [true, false]);
    assert.match(String(page.failure), /cannot close|comments are off/);
    await w.clear();
    await pass(w, rung, 20);
    const end = w.rows().findLast((row) => row.step === "dispatch.starvation.cleared")!;
    assert.deepEqual([end.delivered, end.stage], [false, undefined]);

    const main = world(t, mainPast);
    const mainRung = main.start("RUN");
    main.main.state = "red";
    await mainRung();
    main.gateway.closeWithComment = closeWithComment;
    await pass(main, mainRung, 40);
    assert.equal(main.pages().length, 1);
    assert.equal(main.logs.find((row) => row.step === "main.health.escalated")!.notice_closed, false);
  }
});

test("W1-T4069: a short red main is a fleet notice, and an episode with no issue left still ends in the ledger", async (t) => {
  const w = world(t, mainPast);
  const rung = w.start("RUN");
  w.main.state = "red";
  await pass(w, rung, 10);
  assert.deepEqual([w.notices().length, w.pages().length], [1, 0]);
  w.main.state = "green";
  await pass(w, rung, 20);
  assert.deepEqual([w.issues.length, w.notices()[0]!.open], [1, false]);

  w.main.state = "red";
  w.gateway.create = () => { throw new Error("GitHub is down"); };
  await pass(w, rung, 4);
  w.main.state = "green";
  await pass(w, rung, 26);
  assert.equal(w.rows().findLast((row) => row.step === "main.health.resolved")!.issue_url, null);
  const history = await readMainHealthEpisodes(w.path);
  assert.deepEqual([history.openedAtMs, history.recoveries.length], [undefined, 7]);
});

test("W1-T4069: the verdict confirms on every doubt, and a fold skips what it cannot pair", () => {
  const history = (recoveries: number[], gaps: number[]): EpisodeHistory => ({ recoveries, gaps });
  const at = (edge: "open" | "close", held: number, h: EpisodeHistory | undefined) =>
    confirmEscalation("main-health", { edge, sinceMs: 1_000, nowMs: 1_000 + held, history: h });
  const five = [1, 2, 3, 4, 500];
  assert.deepEqual([at("open", 3, history(five, [])).confirmed, at("open", 4, history(five, [])).confirmed], [false, true]);
  assert.equal(at("open", -1, history(five, [])).basis, "unreadable-history", "a clock that ran backwards holds nothing");
  assert.equal(at("open", 0, undefined).confirmed, true);
  assert.equal(at("close", 0, history(five, [])).confirmed, true, "no false clear is known");
  assert.equal(at("close", 0, history(five, [400])).confirmed, true, "a long clear was a real one");
  assert.deepEqual([at("close", 2, history(five, [1, 2, 400])).confirmed, at("close", 3, history(five, [1, 2, 400])).confirmed], [false, true]);

  const row = (step: string, ms: number, extra: Row = {}): Row => ({ step, ts: new Date(ms).toISOString(), ...extra });
  // A second first-observation page with no clear between: the lost clear is not guessed.
  const lost = starvationEpisodes([row("dispatch.starvation.escalated", 1_000), row("dispatch.starvation.escalated", 9_000), row("dispatch.starvation.cleared", 10_000)]);
  assert.deepEqual(lost.recoveries, [1_000]);
  assert.deepEqual(mainHealthEpisodes([row("main.health.resolved", 5_000), row("main.health.observed", 6_000)]), { recoveries: [], gaps: [] });
});
