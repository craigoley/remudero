// W1-T14551: the daemon polls its own target's security alerts on an idle tick. These drive the REAL runDaemon and
// the REAL poll; only GitHub (a fake transport, or a `gh` shim on PATH) and the issue gateway are faked.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { installDaemonAlertPoll, runDaemon, runDaemonAlertPoll, type DaemonAlertPollPorts, type DaemonDeps } from "#src/lib/daemon.js";
import type { AsyncIssueGateway } from "#src/lib/escalate.js";
import { feedbackCaptured } from "#src/lib/feedback.js";
import { loadProposalRegistry } from "#src/lib/inbox.js";
import { realLedgerFs } from "#src/lib/ledger-union.js";
import { loadPlan } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TARGET = "acme/widget";
const FEEDBACK_ID = "fb-alert-acme-widget-dependabot-7";
const NOW = hostIndependentDaemonDeps().now().getTime();
const hoursAgo = (hours: number): string => new Date(NOW - hours * 3_600_000).toISOString();
const polled = (ts: string, repo = TARGET, sourcesRead = 3): string =>
  JSON.stringify({ ts, step: "ops.alert_poll", repo, sources_read: sourcesRead });

const CRITICAL = { number: 7, state: "open", created_at: "2025-12-01T00:00:00Z", html_url: "https://x/7",
  security_advisory: { severity: "critical", summary: "remote code execution" } };

function fakeGh(opts: { private?: boolean; failing?: string; empty?: string } = {}) {
  const calls: string[] = [];
  const gh = async (args: string[]): Promise<string> => {
    const path = args[1]!;
    calls.push(path);
    if (opts.failing && path.includes(opts.failing)) throw new Error("HTTP 403");
    if (opts.empty && path.includes(opts.empty)) return "";
    if (path === `repos/${TARGET}`) return JSON.stringify({ private: opts.private ?? false });
    return JSON.stringify(path.includes("/dependabot/") ? [CRITICAL] : []);
  };
  return { gh, calls };
}

function fakeIssues() {
  const calls: string[] = [];
  const gateway: AsyncIssueGateway = {
    create: (title) => { calls.push(`create ${title}`); return "https://github.com/acme/widget/issues/1"; },
  };
  const issues = (): AsyncIssueGateway => { calls.push("gateway"); return gateway; };
  return { issues, calls };
}

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "alert-poll").dir;
  const stateDir = join(root, "state");
  const engineRoot = join(root, "engine");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(engineRoot, "plan", "feedback"), { recursive: true });
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const ledgerPath = join(stateDir, "ledger.ndjson");
  return { root, stateDir, engineRoot, ledgerPath, plan: loadPlan(planPath),
    registry: join(stateDir, "inbox-proposals.json"),
    inboxResponder: { scope: { repository: TARGET }, ledgerPath, threadStorePath: join(stateDir, "inbox-threads.jsonl"),
      readItems: () => [], reframe: () => {} } };
}

/** One idle tick of the real loop, which stops at its first sleep. */
async function idleTick(f: ReturnType<typeof fixture>, extra: Partial<DaemonDeps>) {
  const rows: Array<Record<string, unknown>> = [];
  let stop = false;
  await runDaemon(f.plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => (stop ? "test done" : undefined),
    log: (step, fields) => { rows.push({ step, ...fields }); },
    runOne: async () => { throw new Error("nothing is runnable"); },
    sleep: async () => { stop = true; },
    inboxResponder: f.inboxResponder,
    ...extra,
  } as DaemonDeps, { laneCount: 1 });
  return { rows, polls: rows.filter((row) => row.step === "ops.alert_poll"), idle: rows.some((row) => row.step === "daemon.idle") };
}

const poll = (ports: Partial<DaemonAlertPollPorts> & { engineRoot?: string }): Pick<DaemonDeps, "alertPoll"> => ({
  alertPoll: (target) => runDaemonAlertPoll(target, { engine: () => ({ owner: "acme", repo: "engine" }), engineRoot: "/nonexistent", ...ports }),
});
const ledgerSteps = (path: string, step: string) => (existsSync(path) ? readLedgerLines(path) : []).filter((r) => r.step === step);

test("W1-T14551: an idle tick past the interval polls the target repo alerts", async (t) => {
  const f = fixture(t);
  const { gh, calls } = fakeGh();
  const { polls } = await idleTick(f, { ...poll({ gh }), readLedgerLines: () => [polled(hoursAgo(7)), polled(hoursAgo(1), "acme/other")] });
  assert.deepEqual(calls, [
    `repos/${TARGET}/code-scanning/alerts?state=open&per_page=100`,
    `repos/${TARGET}/dependabot/alerts?state=open&per_page=100`,
    `repos/${TARGET}/secret-scanning/alerts?state=open&per_page=100`,
    `repos/${TARGET}`,
  ]);
  assert.equal(polls.length, 1);
  assert.equal(polls[0]!.repo, TARGET);
  assert.equal(polls[0]!.state, "ok");
  assert.deepEqual(polls[0]!.counts, { "code-scanning": 0, dependabot: 1, "secret-scanning": 0 });
  assert.equal(ledgerSteps(f.ledgerPath, "ops.alerts_polled").length, 1, "the digest's block, from a complete read");
});

test("W1-T14551: an idle tick inside the interval reads nothing, and a restart keeps that", async (t) => {
  const f = fixture(t);
  const { gh, calls } = fakeGh();
  const recent = await idleTick(f, { ...poll({ gh }), readLedgerLines: () => ["{torn ops.alert_poll", polled(hoursAgo(1))] });
  assert.equal(recent.idle, true);
  assert.deepEqual(recent.polls, []);
  assert.deepEqual(calls, []);
  // A poll that read no source is not a successful one.
  const failed = await idleTick(f, { ...poll({ gh }), readLedgerLines: () => [polled(hoursAgo(1), TARGET, 0)] });
  assert.equal(failed.polls.length, 1);
});

test("W1-T17910: a product daemon reads the alerts before it parks, and a poll that is minutes old counts", async (t) => {
  for (const [lastPollMinutes, reads] of [[60, 1], [5, 0]] as const) {
    const f = fixture(t);
    let polls = 0;
    let sleeps = 0;
    const steps: string[] = [];
    const s = await runDaemon(f.plan, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => false,
      isCreditIndeterminate: () => false,
      confirmedOpenPrCount: () => 0,
      idleStarvedSupervised: true,
      checkStop: () => (sleeps >= 3 ? "never parked" : undefined),
      log: (step) => { steps.push(step); },
      runOne: async () => { throw new Error("nothing is runnable"); },
      sleep: async () => { sleeps++; },
      inboxResponder: f.inboxResponder,
      readLedgerLines: () => [polled(hoursAgo(lastPollMinutes / 60))],
      alertPoll: async () => { polls++; throw new Error("alerts are off"); },
    } as DaemonDeps, { laneCount: 1 });
    assert.equal(s.stopReason, "idle_starved", "an unreadable alert list does not hold the daemon up");
    assert.equal(polls, reads, `last poll ${lastPollMinutes} minutes ago`);
    if (reads) assert.ok(steps.indexOf("ops.alert_poll") < steps.indexOf("daemon.idle_starved.enter"));
  }
});

test("W1-T14551: one attempt holds the interval, even when the poll throws", async (t) => {
  const f = fixture(t);
  let attempts = 0;
  let sleeps = 0;
  const { polls } = await idleTick(f, {
    alertPoll: async () => { attempts++; throw new Error("registry locked"); },
    checkStop: () => (sleeps >= 3 ? "test done" : undefined),
    sleep: async () => { sleeps++; },
  });
  assert.equal(attempts, 1);
  assert.deepEqual(polls.map((row) => [row.state, row.error]), [["failed", "registry locked"]]);
});

test("W1-T14551: a failed alert read records unreadable", async (t) => {
  const f = fixture(t);
  const { gh } = fakeGh({ failing: "/dependabot/", empty: "/secret-scanning/" });
  const { polls } = await idleTick(f, poll({ gh }));
  assert.equal(polls.length, 1);
  assert.equal(polls[0]!.state, "unreadable");
  assert.deepEqual(polls[0]!.counts, { "code-scanning": 0 }, "an unread source has no count at all");
  assert.deepEqual((polls[0]!.unreadable as Array<{ source: string }>).map((u) => u.source), ["dependabot", "secret-scanning"]);
  assert.equal(polls[0]!.sources_read, 1);
  assert.deepEqual(ledgerSteps(f.ledgerPath, "ops.alerts_polled"), [], "no digest block that would read as 0");
});

test("W1-T14551: a public target alert opens no issue", async (t) => {
  for (const [name, ghOpts] of [["public", {}], ["unreadable visibility", { private: true, failing: `repos/${TARGET}` }]] as const) {
    const f = fixture(t);
    const { gh: read } = fakeGh("failing" in ghOpts ? { private: true } : ghOpts);
    const gh = async (args: string[]): Promise<string> => {
      if ("failing" in ghOpts && args[1] === ghOpts.failing) throw new Error("HTTP 502");
      return read(args);
    };
    const issues = fakeIssues();
    const ports = { gh, issues: issues.issues, engine: () => ({ owner: "acme", repo: "widget" }), engineRoot: f.engineRoot };
    const { polls } = await idleTick(f, poll(ports));
    assert.deepEqual(issues.calls, [], name);
    assert.equal(polls[0]!.inbox_added, 1, name);
    const [item] = loadProposalRegistry(f.registry);
    assert.equal(item!.id, "security-alert:acme-widget-dependabot-7", name);
    assert.match(item!.summary, /remote code execution/);
    assert.equal(ledgerSteps(f.ledgerPath, "ops.alert_inbox").length, 1, name);
    assert.equal(feedbackCaptured(f.engineRoot, FEEDBACK_ID, f.root), false, name);
    // A later poll of the still-open alert adds nothing.
    const again = await idleTick(f, poll(ports));
    assert.equal(again.polls[0]!.inbox_added, 0, name);
    assert.equal(loadProposalRegistry(f.registry).length, 1, name);
  }
});

test("W1-T14551: a private engine target escalates once and captures feedback", async (t) => {
  const f = fixture(t);
  const { gh } = fakeGh({ private: true });
  const issues = fakeIssues();
  const ports = { gh, issues: issues.issues, engine: () => ({ owner: "Acme", repo: "widget" }), engineRoot: f.engineRoot };
  const first = await idleTick(f, poll(ports));
  assert.equal(issues.calls.filter((call) => call.startsWith("create ")).length, 1);
  assert.deepEqual([first.polls[0]!.escalated, first.polls[0]!.captured, first.polls[0]!.inbox_added], [1, 1, 0]);
  assert.equal(feedbackCaptured(f.engineRoot, FEEDBACK_ID, f.root), true, "staged for the landing sweep");
  const second = await idleTick(f, poll(ports));
  assert.deepEqual([second.polls[0]!.escalated, second.polls[0]!.captured], [0, 0]);
});

test("the alert poll reads its rotated history off the event loop and still dedups an escalation opened before a rotation", async (t) => {
  const f = fixture(t);
  const rotatedAt = new Date(Date.now() - 3_600_000).toISOString().replace(/:/g, "-").replace(".", "-");
  const opened = { ts: hoursAgo(2), run_id: "r0", task_id: "alert-acme-widget-dependabot-7", step: "escalation.issue_opened", url: "https://x/1" };
  writeFileSync(join(f.stateDir, `ledger.${rotatedAt}.ndjson.gz`), gzipSync(`${JSON.stringify(opened)}\n`));
  const gunzips = t.mock.method(realLedgerFs, "gunzipSync");
  const { gh } = fakeGh({ private: true });
  const issues = fakeIssues();
  const { polls } = await idleTick(f, poll({ gh, issues: issues.issues, engine: () => ({ owner: "Acme", repo: "widget" }), engineRoot: f.engineRoot }));
  assert.deepEqual([polls.length, polls[0]!.escalated], [1, 0], "the rotated escalation still counts as already opened");
  assert.equal(issues.calls.filter((call) => call.startsWith("create ")).length, 0);
  assert.equal(gunzips.mock.callCount(), 0, "no rotation is decompressed synchronously on the daemon's loop");
});

test("W1-T14551: another private target's alert never enters the engine's plan", async (t) => {
  const f = fixture(t);
  const { gh } = fakeGh({ private: true });
  const issues = fakeIssues();
  const { polls } = await idleTick(f, poll({ gh, issues: issues.issues,
    engine: () => ({ owner: "acme", repo: "engine" }), engineRoot: f.engineRoot }));
  assert.deepEqual([polls[0]!.escalated, polls[0]!.captured, polls[0]!.inbox_added], [1, 0, 1]);
  assert.equal(feedbackCaptured(f.engineRoot, FEEDBACK_ID, f.root), false);
});

test("W1-T14551: the installed poll is used when the deps carry none, reading through gh itself", async (t) => {
  const f = fixture(t);
  t.after(() => installDaemonAlertPoll({}));
  installDaemonAlertPoll({ alertPoll: (target) => runDaemonAlertPoll(target, { engine: () => ({ owner: "acme", repo: "engine" }), engineRoot: f.engineRoot }) });
  const routes = [{ when: "/alerts?", stdout: "[]" }, { when: "api repos/", stdout: '{"private":false}' }];
  await withGhShim(routes, async (shim) => {
    const { polls } = await idleTick(f, {});
    assert.deepEqual([polls.length, polls[0]!.state, polls[0]!.sources_read], [1, "ok", 3]);
    assert.ok(shim.calls().some((call) => call.startsWith(`api repos/${TARGET}/dependabot/alerts?`)));
  });
});

test("a busy tick past the interval polls the target repo alerts", async (t) => {
  const f = fixture(t);
  const planPath = join(f.root, "busy-tasks.yaml");
  writeFileSync(planPath, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  const { gh, calls } = fakeGh();
  const dispatched: string[] = [];
  let pollsBeforeDispatch = -1;
  const rows: Array<Record<string, unknown>> = [];
  let stop = false;
  await runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => (stop ? "test done" : undefined),
    log: (step, fields) => { rows.push({ step, ...fields }); },
    runOne: async (taskId) => {
      dispatched.push(taskId);
      pollsBeforeDispatch = rows.filter((row) => row.step === "ops.alert_poll").length;
      stop = true;
      return { taskId, runId: "busy", merged: false, costUsd: 0, verdict: "failed" }; },
    sleep: async () => { stop = true; },
    inboxResponder: f.inboxResponder,
    readLedgerLines: () => [polled(hoursAgo(7))],
    ...poll({ gh }),
  } as DaemonDeps, { laneCount: 1 });
  assert.deepEqual(dispatched, ["A"], "the tick dispatched work, so it was not idle");
  assert.equal(pollsBeforeDispatch, 1, "the busy tick polled before it dispatched");
  const polls = rows.filter((row) => row.step === "ops.alert_poll");
  assert.equal(polls.length, 1, "the busy tick polled once");
  assert.equal(polls[0]!.repo, TARGET);
  assert.ok(calls.includes(`repos/${TARGET}`), "the poll read the target repo");
});
