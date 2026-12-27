import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  ACTIONS_MINUTES_FAILED_STEP, ACTIONS_MINUTES_GROWTH_STEP, ACTIONS_MINUTES_NOTICE_STEP, ACTIONS_MINUTES_READS_PER_PASS_MAX, ACTIONS_MINUTES_READ_WIDTH, ACTIONS_MINUTES_REPORT_STEP,
  ACTIONS_MINUTES_STATE_FILE, ACTIONS_MINUTES_UNREAD_STEP, ACTIONS_MINUTES_VERDICT_FILE, actionsMinutesDue, billedMinutes, GATHER_LONGER_MS,
  machineNoteGatherMs, runActionsMinutesPass, runnerRate, type ActionsMinutesPorts,
} from "#src/lib/actions-minutes.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { FLOW_REPORT_FILE } from "#src/lib/flow-gardener.js";
import { flowGardenPass } from "#src/lib/garden-registry.js";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MONTH = Date.parse("2026-11-01T00:00:00Z");
const nov = (day: number, hour = 0) => MONTH + (day - 1) * DAY + hour * HOUR;
/** One job of one run. `minutes` is its wall clock; `label` is null for a check run a step wrote itself. */
interface FakeJob { name: string; minutes: number; conclusion?: string | null; label?: string | null; group?: string }
interface FakeRun { repo: string; atMs: number; path: string; event: string; jobs: FakeJob[]; tree?: string | null }

/** GitHub as the pass reads it: the installation's repositories, runs by creation window, suites, jobs and merges. */
function actionsApi(repos: Record<string, boolean>, runs: FakeRun[], merges: Array<{ repo: string; atMs: number }>) {
  const reads: string[] = [];
  const broken = new Set<string>();
  const at = (r: FakeRun) => new Date(r.atMs).toISOString();
  const checks = (r: FakeRun) => r.jobs.map((j) => ({ name: j.name, conclusion: j.conclusion === undefined ? "SUCCESS" : j.conclusion, startedAt: at(r),
    completedAt: new Date(r.atMs + j.minutes * 60_000).toISOString() }));
  const window = (text: string) => { const [from, to] = text.split(".."); return [Date.parse(from!), Date.parse(to!) + 999] as const; };
  const readJson = async (args: string[]): Promise<unknown> => {
    const path = args[1]!;
    reads.push(path === "graphql" ? args[3]! : path);
    if (path.startsWith("installation/")) {
      return { total_count: Object.keys(repos).length, repositories: Object.entries(repos).map(([full_name, isPrivate]) => ({ full_name, private: isPrivate })) };
    }
    if (path === "graphql") {
      const search = /repo:(\S+) is:pr is:merged merged:([^"]+)"/.exec(args[3]!);
      if (search) {
        const [from, to] = window(search[2]!);
        return { data: { search: { issueCount: merges.filter((m) => m.repo === search[1] && m.atMs >= from && m.atMs <= to).length } } };
      }
      const ids = JSON.parse(/nodes\(ids:(\[[^\]]*\])/.exec(args[3]!)![1]!) as string[];
      // `file` fails the whole query for a commit without workflow files; `object` answers null.
      if (args[3]!.includes("file(")) throw new Error("gh: Could not resolve file for path '.github/workflows'.");
      const versions = Object.fromEntries([...args[3]!.matchAll(/(f\d+):object\(expression:"sha(\d+):([^"]+)"\)/g)].map((m) => {
        const run = runs[Number(m[2])]!;
        return [m[1], run.tree === null || run.path !== m[3] ? null : { oid: run.tree ?? "same" }];
      }));
      // The suite of a run with the path "long" does not fit one page.
      return { data: { repository: versions, nodes: ids.map((id) => { const run = runs[Number(id)]!; return { id, checkRuns: { pageInfo: { hasNextPage: run.path === "long" }, nodes: checks(run).slice(0, run.path === "long" ? 1 : undefined) } }; }) } };
    }
    const repo = path.split("/").slice(1, 3).join("/");
    if ([...broken].some((part) => path.includes(part))) throw new Error("HTTP 502");
    if (path.includes("/commits?")) return [{ sha: "abcdef0123456789", commit: { message: "scan every push\n\nbody" } }];
    const jobsOf = /runs\/(\d+)\/jobs/.exec(path);
    if (jobsOf) {
      const run = runs[Number(jobsOf[1])]!;
      const jobs = run.jobs.map((j, i) => ({ name: j.name, conclusion: checks(run)[i]!.conclusion, started_at: checks(run)[i]!.startedAt, completed_at: checks(run)[i]!.completedAt,
        labels: j.label === undefined ? ["ubuntu-latest"] : [j.label], runner_group_name: j.group ?? "GitHub Actions" })).filter((j) => j.labels[0] !== null);
      return { total_count: jobs.length, jobs };
    }
    const query = new URLSearchParams(path.split("?")[1]);
    const [from, to] = window(query.get("created")!);
    const found = runs.map((r, id) => ({ r, id })).filter(({ r }) => r.repo === repo && r.atMs >= from && r.atMs <= to);
    const page = Number(query.get("page"));
    return { total_count: found.length, workflow_runs: page * 100 > 1000 ? [] : found.slice((page - 1) * 100, page * 100)
      .map(({ r, id }) => ({ id, path: r.path, event: r.event, created_at: at(r), head_sha: `sha${id}`, check_suite_node_id: String(id) })) };
  };
  return { readJson, reads, broken };
}

function world(t: FixtureScope, runs: FakeRun[], opts: { merges?: Array<{ repo: string; atMs: number }>; repos?: Record<string, boolean>; readsPerPass?: number } = {}) {
  const { dir: stateDir } = ownedFixtureDir(t, "actions-minutes");
  const hub = actionsApi(opts.repos ?? { "acme/app": true }, runs, opts.merges ?? []);
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const incidents: Array<{ id: string; raw: string; origin: string }> = [];
  const open = new Set<string>();
  const notices: Escalation[] = [];
  const closed: string[] = [];
  const sinks = {
    handoff: (h: { id: string; raw: string; origin: string }) => { incidents.push(h); },
    openIncidentOrigins: () => open,
    escalate: (e: Escalation) => { notices.push(e); return `https://github.com/acme/private/issues/${notices.length}`; },
    closeIssue: (url: string, comment: string) => { closed.push(`${url} ${comment}`); },
  };
  const log = (step: string, extra: Record<string, unknown> = {}) => { events.push({ step, fields: extra }); };
  const ports = (atMs: number): ActionsMinutesPorts => ({ ...sinks, stateDir, clock: fixedClock(atMs), log, readJson: hub.readJson, readsPerPass: opts.readsPerPass ?? 5000 });
  const fields = (step: string) => events.filter((e) => e.step === step).map((e) => e.fields);
  return { stateDir, hub, events, incidents, open, notices, closed, sinks, log, ports, fields, pass: (atMs: number) => runActionsMinutesPass(ports(atMs)) };
}

const ci = (repo: string, atMs: number, jobs: FakeJob[], event = "pull_request"): FakeRun => ({ repo, atMs, path: ".github/workflows/ci.yml", event, jobs });
/** `count` runs of one job on each day of [from, to], spread from 01:00 so none crosses a slice. */
const daily = (from: number, to: number, count: number, minutes: number, event?: string, repo = "acme/app"): FakeRun[] =>
  Array.from({ length: to - from + 1 }, (_, d) => Array.from({ length: count }, (_, i) =>
    ci(repo, nov(from + d, 1 + (i % 20)), [{ name: "build", minutes }], event))).flat();
const mergedDaily = (from: number, to: number, count: number) =>
  Array.from({ length: to - from + 1 }, (_, d) => Array.from({ length: count }, () => ({ repo: "acme/app", atMs: nov(from + d, 12) }))).flat();

/** Rewrites the saved count as the version before free minutes were kept wrote it. */
function savedByEarlierVersion(stateDir: string): void {
  const file = join(stateDir, ACTIONS_MINUTES_STATE_FILE);
  const state = JSON.parse(readFileSync(file, "utf8")) as { slices: Array<{ jobs?: Record<string, number[]>; allRunners?: true }> };
  for (const slice of state.slices) {
    delete slice.allRunners;
    if (slice.jobs) slice.jobs = Object.fromEntries(Object.entries(slice.jobs).filter(([, [cost]]) => cost! > 0).map(([key, spend]) => [key, spend.slice(0, 3)]));
  }
  writeFileSync(file, JSON.stringify(state));
}

test("W1-T18358 criterion 1: each attempt is rounded up and a skipped job is free", async (t) => {
  const started = "2026-11-10T01:00:00Z";
  assert.equal(billedMinutes({ conclusion: "SUCCESS", startedAt: started, completedAt: "2026-11-10T01:00:05Z" }), 1);
  assert.equal(billedMinutes({ conclusion: "CANCELLED", startedAt: started, completedAt: "2026-11-10T01:02:01Z" }), 3);
  assert.equal(billedMinutes({ conclusion: "SKIPPED", startedAt: started, completedAt: "2026-11-10T01:02:01Z" }), 0);
  assert.equal(billedMinutes({ conclusion: null, startedAt: started, completedAt: null }), 0, "a running job has no bill yet");
  assert.deepEqual([["ubuntu-latest"], ["ubuntu-slim"], ["self-hosted", "linux"], ["windows-2025"], ["macos-15"], ["ubuntu-24.04-arm"], []].map(runnerRate), [6, 2, 0, 10, 62, 5, 6]);

  // Two attempts of "test", a slim job, a skipped job, a check run a step wrote, a Dependabot run and a suite of two pages.
  const h = world(t, [
    ci("acme/app", nov(10, 1), [{ name: "test (1, 2)", minutes: 1.5 }, { name: "test (2, 2)", minutes: 0.1 }, { name: "light", minutes: 2.5, label: "ubuntu-slim" },
      { name: "off", minutes: 9, conclusion: "SKIPPED" }, { name: "comment", minutes: 9, label: null }]),
    { repo: "acme/app", atMs: nov(10, 1), path: "dynamic/dependabot/dependabot-updates", event: "dynamic", jobs: [{ name: "Dependabot", minutes: 30 }] },
    { repo: "acme/app", atMs: nov(10, 1), path: "long", event: "push", jobs: [{ name: "a", minutes: 4 }, { name: "b", minutes: 5 }] },
  ]);
  await h.pass(nov(11, 1));
  const [report] = h.fields(ACTIONS_MINUTES_REPORT_STEP);
  assert.equal(report!.last_24h, 2 + 1 + 1 + 4 + 5, "the slim job's three minutes draw one standard minute");
  assert.deepEqual((report!.jobs as Array<{ job: string; last_24h: number }>).map((j) => [j.job, j.last_24h]), [
    ["long | push | b", 5], ["long | push | a", 4], [".github/workflows/ci.yml | pull_request | test", 3], [".github/workflows/ci.yml | pull_request | light", 1],
  ]);
});

test("W1-T18358 criterion 1: a job moved to another runner is priced at once, on the default branch and on a pull request", async (t) => {
  const on = (hour: number, label: string, tree?: string) => ({ ...ci("acme/app", nov(10, hour), [{ name: "build", minutes: 30, label }]), tree });
  const cost = async (runs: FakeRun[]) => {
    const h = world(t, runs);
    await h.pass(nov(11, 1));
    return h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.used;
  };
  assert.equal(await cost([on(1, "ubuntu-latest"), on(3, "macos-15")]), 30 + 310, "the default branch moved it");
  assert.equal(await cost([on(1, "ubuntu-latest"), on(2, "macos-15", "edited"), on(3, "ubuntu-latest")]), 60 + 310, "a pull request moved it for itself");
});

test("a repository variable moves a job to our own machine and back without a file change, and each run is priced where it ran", async (t) => {
  const own = { label: "own-box", group: "Default" };
  // 64 runs ten minutes apart across three slices: runs 20 to 44 ran on our own machine.
  const runs = Array.from({ length: 64 }, (_, i) => ci("acme/app", nov(10, 1) + i * 600_000, [{ name: "build", minutes: 10, ...(i >= 20 && i < 45 ? own : {}) }]));
  const h = world(t, runs);
  await h.pass(nov(11, 1));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.used, (64 - 25) * 10);
  const asked = h.hub.reads.filter((r) => r.includes("/jobs?")).length;
  assert.ok(asked <= 16, `${asked} of 64 runs were asked for their runner`);
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.estimated_minutes, (64 - asked) * 10, "the minutes of the other runs are marked as estimated");

  // The control: with one runner throughout, only the ends are asked, and the next slice asks for its own end alone.
  const same = world(t, runs.map((r) => ({ ...r, jobs: [{ name: "build", minutes: 10 }] })));
  await same.pass(nov(10, 5));
  assert.equal(same.hub.reads.filter((r) => r.includes("/jobs?")).length, 2);
  await same.pass(nov(10, 9));
  assert.equal(same.hub.reads.filter((r) => r.includes("/jobs?")).length, 3);
});

test("a runner of our own is free whatever its label, a larger GitHub runner is not, and a job that never got a runner says nothing", async (t) => {
  assert.equal(runnerRate(["own-box"], "Default"), 0);
  assert.equal(runnerRate(["big-box"], "Default Larger Runners"), 6);
  assert.equal(runnerRate(["own-box"]), 6, "an unknown runner is priced as standard");
  assert.equal(runnerRate(["ubuntu-24.04"], "Default"), 6);
  const h = world(t, [ci("acme/app", nov(10, 1), [{ name: "build", minutes: 30, label: "own-box", conclusion: "CANCELLED", group: "" }]),
    ci("acme/app", nov(10, 2), [{ name: "build", minutes: 30 }])]);
  await h.pass(nov(11, 1));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.used, 30);
});

test("a job that comes back from our own machine is not growth, unless it also takes more minutes", async (t) => {
  const own = (runs: FakeRun[]) => runs.map((run) => ({ ...run, jobs: run.jobs.map((j) => ({ ...j, label: "own-box", group: "Default" })) }));
  const merges = mergedDaily(1, 10, 10);
  const back = world(t, [...own(daily(1, 9, 20, 30)), ...daily(10, 10, 20, 30)], { merges });
  await back.pass(nov(10, 1));
  assert.deepEqual(back.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.jobs, [], "a job that costs nothing is no spend");
  await back.pass(nov(11, 1));
  assert.equal(back.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!.last_24h, 600);
  assert.deepEqual(back.incidents, []);

  // The control: it comes back and takes three times the minutes.
  const grew = world(t, [...own(daily(1, 9, 20, 30)), ...daily(10, 10, 60, 30)], { merges });
  await grew.pass(nov(11, 1));
  assert.equal(grew.incidents.length, 1);
  assert.match(grew.incidents[0]!.raw, /1800 standard minutes in 24 hours; 600 is usual/);

  // The days were saved by the version that left a free job out, so they are read once more before they say what is usual.
  for (const [count, incidents] of [[20, 0], [60, 1]] as const) {
    const h = world(t, [...own(daily(1, 9, 20, 30)), ...daily(10, 10, count, 30)], { merges });
    await h.pass(nov(10, 1));
    savedByEarlierVersion(h.stateDir);
    await h.pass(nov(11, 1));
    assert.equal(h.incidents.length, incidents, `${count} runs after the move back`);
    const reads = h.hub.reads.length;
    await h.pass(nov(11, 5));
    assert.ok(h.hub.reads.length - reads < 10, "the saved days are read again once, not in every pass");
  }
});

test("an open notice does not close while saved days are being read again", async (t) => {
  // 9,000 minutes a day until November 6, then quiet: the amount is used up, and only the first days say so.
  const h = world(t, [...daily(1, 6, 20, 450), ...daily(7, 12, 2, 3)]);
  await h.pass(nov(1, 6));
  await h.pass(nov(10, 1));
  assert.equal(h.notices.length, 1);
  savedByEarlierVersion(h.stateDir);
  await runActionsMinutesPass({ ...h.ports(nov(11, 1)), readsPerPass: 40 });
  const part = h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!;
  assert.ok(Number(part.unread_slots) > 0 && Number(part.used) < 45_000, "the count is short of days it already had");
  await h.pass(nov(11, 2));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!.unread_slots, 0);
  assert.deepEqual([h.closed, h.notices.length], [[], 1]);
});

test("a repository whose commits have no workflow files is counted, not unread", async (t) => {
  const h = world(t, [{ ...ci("acme/app", nov(10, 1), [{ name: "analyze", minutes: 4 }]), path: "dynamic/github-code-scanning/codeql", tree: null }]);
  await h.pass(nov(11, 1));
  assert.deepEqual(h.fields(ACTIONS_MINUTES_UNREAD_STEP), []);
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.used, 4);
});

test("a month that is only partly counted is reported as counting, with no projection", async (t) => {
  const h = world(t, daily(1, 10, 20, 3), { readsPerPass: 30 });
  await h.pass(nov(11, 1));
  const part = h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!;
  assert.ok(Number(part.unread_slots) > 0);
  assert.deepEqual([part.outcome, part.projected, part.run_out_day], ["counting", null, null]);
  for (let hour = 2; h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!.unread_slots !== 0; hour++) await h.pass(nov(11, hour));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!.outcome, "within");
  assert.equal(typeof h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!.projected, "number");
});

test("several repositories are read at the same time, up to the width, and counted in full", async (t) => {
  const names = Array.from({ length: 6 }, (_, i) => `acme/r${i}`);
  const h = world(t, names.flatMap((repo) => daily(1, 10, 2, 3, "push", repo)), { repos: Object.fromEntries(names.map((n) => [n, true])) });
  let now = 0, most = 0;
  const readJson = async (args: string[]) => {
    most = Math.max(most, ++now);
    await new Promise((done) => setImmediate(done));
    try { return await h.hub.readJson(args); } finally { now--; }
  };
  await runActionsMinutesPass({ ...h.ports(nov(11, 1)), readJson });
  assert.equal(most, ACTIONS_MINUTES_READ_WIDTH);
  const [report] = h.fields(ACTIONS_MINUTES_REPORT_STEP);
  assert.deepEqual([report!.used, report!.unread_slots], [6 * 10 * 2 * 3, 0]);
});

test("a pass that a restart cuts off keeps what it read, and the next one is due at once and goes on", async (t) => {
  const alone = world(t, daily(1, 10, 2, 3));
  await alone.pass(nov(11, 1));
  const whole = alone.hub.reads.length;
  // The very first pass is cut off, and then one that goes on with a month an earlier pass left unfinished.
  for (const earlier of [0, 12]) {
    const h = world(t, daily(1, 10, 2, 3));
    if (earlier > 0) await runActionsMinutesPass({ ...h.ports(nov(11, 1)), readsPerPass: earlier });
    const at = nov(11, 2.5);
    assert.equal(actionsMinutesDue(h.stateDir, fixedClock(at)), true);
    // The process ends in the middle of its reads: this one never comes back.
    await new Promise<void>((ended) => {
      const readJson = (args: string[]) => h.hub.reads.length < earlier + 30 ? h.hub.readJson(args) : new Promise<never>(() => ended());
      void runActionsMinutesPass({ ...h.ports(at), readJson });
    });
    assert.equal(actionsMinutesDue(h.stateDir, fixedClock(at + 60_000)), true);
    await h.pass(at + 60_000);
    assert.ok(h.hub.reads.length < whole + 20, `${h.hub.reads.length} reads in all, ${whole} in one whole pass`);
    const report = h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!;
    assert.deepEqual([report.used, report.unread_slots], [60, 0]);
    assert.equal(actionsMinutesDue(h.stateDir, fixedClock(at + 120_000)), false, "a finished pass waits as before");
  }
  // One repository has finished its slot while the one beside it is still being read.
  const two = world(t, [...daily(10, 10, 2, 3), ...daily(10, 10, 2, 3, "push", "acme/slow")], { repos: { "acme/app": true, "acme/slow": true } });
  const readJson = (args: string[]) => args.some((a) => a.includes("acme/slow") || a.includes('name:"slow"')) ? new Promise<never>(() => {}) : two.hub.readJson(args);
  void runActionsMinutesPass({ ...two.ports(nov(11, 1)), readJson });
  for (let i = 0; i < 50; i++) await new Promise((done) => setImmediate(done));
  const { slices } = JSON.parse(readFileSync(join(two.stateDir, ACTIONS_MINUTES_STATE_FILE), "utf8")) as { slices: Array<{ repo: string }> };
  assert.deepEqual(slices.map((s) => s.repo), ["acme/app"]);
});

test("a count from before runners were observed starts over once", async (t) => {
  const h = world(t, [ci("acme/app", nov(10, 1), [{ name: "build", minutes: 30, label: "own-box", group: "Default" }])]);
  writeFileSync(join(h.stateDir, ACTIONS_MINUTES_STATE_FILE), JSON.stringify({ rates: {}, handedOff: { kept: 1 },
    slices: [{ repo: "acme/app", startMs: nov(10), hours: 4, cost: 180, merged: 0, jobs: {} }] }));
  await h.pass(nov(11, 1));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.used, 0);
  assert.equal((JSON.parse(readFileSync(join(h.stateDir, ACTIONS_MINUTES_STATE_FILE), "utf8")) as { handedOff: Record<string, number> }).handedOff.kept, 1);
});

test("W1-T18358 criterion 1: a skipped attempt does not set the price of the one that ran", async (t) => {
  const h = world(t, [ci("acme/app", nov(10, 1), [{ name: "build", minutes: 30, label: "macos-15" }, { name: "build", minutes: 0, conclusion: "SKIPPED", label: "" }])]);
  await h.pass(nov(11, 1));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.used, 310);
});

test("W1-T18358 criterion 2: more pull requests alone are not growth", async (t) => {
  // Ten times the merges and ten times the runs: the same share per merged pull request.
  const steady = world(t, [...daily(1, 9, 20, 3), ...daily(10, 10, 200, 3)], { merges: [...mergedDaily(1, 9, 10), ...mergedDaily(10, 10, 100)] });
  await steady.pass(nov(11, 1));
  assert.equal(steady.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.last_24h, 600);
  assert.deepEqual(steady.incidents, []);

  // The control: the same runs with no more merges are growth.
  const grew = world(t, [...daily(1, 9, 20, 3), ...daily(10, 10, 200, 3)], { merges: mergedDaily(1, 10, 10) });
  await grew.pass(nov(11, 1));
  assert.equal(grew.incidents.length, 1);

  // A schedule does not run because of pull requests, so more merges never excuse it.
  const timer = world(t, [...daily(1, 9, 20, 3, "schedule"), ...daily(10, 10, 200, 3, "schedule")], { merges: [...mergedDaily(1, 9, 10), ...mergedDaily(10, 10, 100)] });
  await timer.pass(nov(11, 1));
  assert.equal(timer.incidents.length, 1);
});

test("W1-T18358 criterion 3: a job that grew hands over one incident for its repository and none while that is open", async (t) => {
  const scan: FakeRun[] = Array.from({ length: 30 }, (_, i) => ({ repo: "acme/app", atMs: nov(10, 1 + (i % 20)), path: ".github/workflows/scan.yml", event: "push", jobs: [{ name: "scan", minutes: 4 }] }));
  const h = world(t, [...daily(1, 9, 20, 3), ...daily(10, 11, 80, 3), ...scan], { merges: mergedDaily(1, 11, 10) });
  await h.pass(nov(11, 1));
  assert.equal(h.incidents.length, 1, "two jobs of one repository are one incident");
  const [incident] = h.incidents;
  assert.match(incident!.origin, /^incident#[0-9a-f]{64}$/, "the only shape the feedback store accepts");
  assert.match(incident!.raw, /Repository: acme\/app\./);
  assert.match(incident!.raw, /build in \.github\/workflows\/ci\.yml \(pull_request\): 240 standard minutes in 24 hours; 60 is usual/);
  assert.match(incident!.raw, /Runs 80 \(usual 20\), minutes on any runner 240 \(usual 60\)/);
  assert.match(incident!.raw, /scan in \.github\/workflows\/scan\.yml \(push\): 120 standard minutes in 24 hours; 0 is usual/);
  assert.match(incident!.raw, /The workflow file changed: abcdef012 scan every push\./);

  const blind = world(t, [...daily(1, 9, 20, 3), ...daily(10, 10, 80, 3)], { merges: mergedDaily(1, 10, 10) });
  blind.hub.broken.add("/commits?");
  await blind.pass(nov(11, 1));
  assert.match(blind.incidents[0]!.raw, /The workflow file's history could not be read \(HTTP 502\)\./, "unknown is never told as unchanged");

  h.open.add(incident!.origin);
  await h.pass(nov(11, 5));
  assert.equal(h.incidents.length, 1);
  assert.deepEqual(h.fields(ACTIONS_MINUTES_GROWTH_STEP).map((r) => r.outcome), ["handed-off", "already-open"]);
  h.open.clear();
  await h.pass(nov(11, 9));
  assert.equal(h.incidents.length, 1, "a closed incident is not handed over again within the week");

  const small = world(t, [...daily(1, 9, 10, 3), ...daily(10, 10, 40, 3)], { merges: mergedDaily(1, 10, 10) });
  await small.pass(nov(11, 1));
  assert.deepEqual(small.incidents, [], "four times as much, but under 100 minutes a day");
  const young = world(t, [...daily(6, 9, 20, 3), ...daily(10, 10, 200, 3)], { merges: mergedDaily(6, 10, 10) });
  young.hub.broken.add("acme/app");
  await young.pass(nov(9, 1));
  young.hub.broken.clear();
  assert.deepEqual(young.incidents, []);
});

test("W1-T18358 criterion 4: the self flow pass checks every private repository, and a managed pass none", async (t) => {
  const repos = { "acme/app": true, "acme/lab": true, "acme/open": false };
  const h = world(t, daily(1, 10, 2, 3, "push", "acme/lab"), { repos });
  const deps = (atMs: number) => ({ stateDir: h.stateDir, repoRoot: h.stateDir, clock: fixedClock(atMs), log: h.log, openWorkspace: () => { throw new Error("no filing expected"); } });
  const mint = () => { throw new Error("no id expected"); };
  const managed = flowGardenPass(deps(nov(11, 1)), "acme", "app", mint, { shadow: true, readJson: h.hub.readJson, minutes: h.sinks });
  await managed();
  assert.deepEqual(h.fields(ACTIONS_MINUTES_REPORT_STEP), []);

  const self = (atMs: number) => flowGardenPass(deps(atMs), "acme", "core", mint, { readJson: h.hub.readJson, minutes: h.sinks });
  await self(nov(11, 1))();
  const [report] = h.fields(ACTIONS_MINUTES_REPORT_STEP);
  assert.deepEqual((report!.repositories as Array<{ repository: string }>).map((r) => r.repository), ["acme/lab", "acme/app"]);
  assert.equal(h.hub.reads.some((r) => r.startsWith("repos/acme/open/actions")), false, "a public repository is free and is not read");

  // Several times a day: due again when the next four hours have settled, not before, although the flow report is done.
  assert.equal(await self(nov(11, 2)).due(), false);
  assert.equal(await self(nov(11, 5)).due(), true);
  const before = h.hub.reads.length;
  await self(nov(11, 5))();
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP).length, 2);
  assert.ok(h.hub.reads.length - before < 10, "a settled slice is read once");
});

test("W1-T18358 criterion 5: invariant:report-survives-an-unread-repository, an unread repository files nothing", async (t) => {
  const h = world(t, [...daily(1, 9, 20, 3), ...daily(10, 10, 200, 3)], { merges: mergedDaily(1, 10, 10), repos: { "acme/app": true, "acme/quiet": true } });
  h.hub.broken.add("acme/app");
  await flowGardenPass({ stateDir: h.stateDir, repoRoot: h.stateDir, clock: fixedClock(nov(11, 1)), log: h.log, openWorkspace: () => { throw new Error("no filing expected"); } },
    "acme", "core", () => { throw new Error("no id expected"); }, { readJson: h.hub.readJson, minutes: h.sinks })();
  assert.ok(existsSync(join(h.stateDir, FLOW_REPORT_FILE)), "the flow report is written");
  assert.deepEqual(h.fields(ACTIONS_MINUTES_UNREAD_STEP).map((r) => [r.repository, r.error]), [["acme/app", "HTTP 502"]], "named once a pass");
  assert.deepEqual(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.unread_repositories, ["acme/app"]);
  assert.deepEqual(h.incidents, []);
  assert.equal(h.notices.length, 0);
  assert.equal(actionsMinutesDue(h.stateDir, fixedClock(nov(11, 1.5))), false);
  assert.equal(actionsMinutesDue(h.stateDir, fixedClock(nov(11, 2))), true, "the days still unread are tried again an hour later");
  h.hub.broken.clear();
  await h.pass(nov(11, 2));
  assert.equal(h.incidents.length, 1, "the same day, once read, is growth");

  // A pass that cannot start leaves the flow garden standing.
  const dead = world(t, []);
  await flowGardenPass({ stateDir: dead.stateDir, repoRoot: dead.stateDir, clock: fixedClock(nov(11, 1)), log: dead.log, openWorkspace: () => { throw new Error("no filing expected"); } },
    "acme", "core", () => { throw new Error("no id expected"); }, { readJson: async () => { throw new Error("HTTP 403"); }, minutes: dead.sinks })();
  assert.ok(existsSync(join(dead.stateDir, FLOW_REPORT_FILE)));
  assert.deepEqual(dead.fields(ACTIONS_MINUTES_FAILED_STEP), [{ stage: "pass", error: "HTTP 403" }]);
});

test("W1-T18707 criterion 1: a notice that could not be raised is raised by the next pass", async (t) => {
  const h = world(t, [...daily(1, 9, 20, 20), ...daily(10, 14, 20, 250)], { merges: mergedDaily(1, 30, 10) });
  const kept = () => (JSON.parse(readFileSync(join(h.stateDir, ACTIONS_MINUTES_STATE_FILE), "utf8")) as { notice?: { url: string } }).notice;
  const outcomes = () => h.fields(ACTIONS_MINUTES_NOTICE_STEP).map((row) => [row.outcome, row.issue_url]);
  await h.pass(nov(11, 1));
  assert.equal(h.notices.length, 0, "one busy day is not enough for a notice");
  // escalate() answers with an empty address when the list of open issues cannot be read.
  await runActionsMinutesPass({ ...h.ports(nov(12, 1)), escalate: () => "" });
  assert.equal(kept(), undefined, "the month keeps no notice");
  assert.deepEqual(outcomes(), [["undelivered", undefined]]);
  await h.pass(nov(13, 1));
  assert.equal(h.notices.length, 1, "the next pass raises it");
  assert.equal(kept()!.url, "https://github.com/acme/private/issues/1");
  assert.deepEqual(outcomes().at(-1), ["raised", "https://github.com/acme/private/issues/1"]);

  // An empty address an earlier version saved is no notice either: it is neither closed nor taken for the month's.
  const file = join(h.stateDir, ACTIONS_MINUTES_STATE_FILE);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), notice: { month: "2026-11", url: "" } }));
  await h.pass(nov(14, 1));
  assert.deepEqual([h.notices.length, h.closed], [2, []]);
});

test("W1-T18358 criterion 6: one notice names the run-out day, and it closes when the month recovers", async (t) => {
  // 400 usual minutes a day, then 5,000: 20 runs of 250 minutes from November 10 to 14, then quiet.
  const h = world(t, [...daily(1, 9, 20, 20), ...daily(10, 14, 20, 250)], { merges: mergedDaily(1, 30, 10) });
  await h.pass(nov(11, 1));
  assert.equal(h.notices.length, 0, "one busy day is not enough for a notice");
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.outcome, "over");
  for (const at of [nov(12, 1), nov(13, 1), nov(14, 1), nov(15, 1)]) await h.pass(at);
  assert.equal(h.notices.length, 1, "one notice, not one a day");
  const [notice] = h.notices;
  assert.match(notice!.summary, /^The included GitHub Actions minutes run out on 2026-11-\d\d$/);
  const raised = h.fields(ACTIONS_MINUTES_NOTICE_STEP)[0]!;
  assert.equal(raised.run_out_day, notice!.summary.slice(-10));
  assert.match(notice!.detail, /- acme\/app: 5,000/);
  assert.match(notice!.detail, /build in \.github\/workflows\/ci\.yml \(pull_request\), 5,000/);

  for (let day = 16; day <= 19; day++) await h.pass(nov(day, 1));
  assert.equal(h.closed.length, 1);
  assert.match(h.closed[0]!, /issues\/1 The projected month is 28,600 standard minutes, back under the included 50,000/);
  assert.equal(h.notices.length, 1);

  // Spent already: the notice says so, and the next month closes it.
  const spent = world(t, daily(1, 9, 20, 300), { merges: mergedDaily(1, 9, 10) });
  await spent.pass(nov(1, 6));
  await spent.pass(nov(10, 1));
  assert.match(spent.notices[0]!.summary, /for 2026-11 ran out on 2026-11-09$/);
  await spent.pass(nov(31, 5));
  assert.match(spent.closed[0]!, /A new billing month started\./);
});

test("W1-T18358 criterion 6: an amount used up before the watch began still raises one notice, with the day it ran out", async (t) => {
  const h = world(t, [...daily(1, 10, 20, 300), ...daily(31, 39, 20, 300)]);
  await h.pass(nov(11, 1));
  await h.pass(nov(12, 1));
  assert.deepEqual(h.notices.map((n) => n.summary), ["The included GitHub Actions minutes for 2026-11 ran out on 2026-11-09"]);
  assert.deepEqual(h.fields(ACTIONS_MINUTES_NOTICE_STEP).map((f) => [f.outcome, f.run_out_day]), [["raised", "2026-11-09"]]);
  await h.pass(nov(35, 1));
  assert.match(h.closed.join(), /issues\/1 A new billing month started\./);
  assert.equal(h.notices.length, 2, "the next month is watched as usual");
  assert.match(h.notices[1]!.summary, /run out on 2026-12-\d\d$/);
});

test("W1-T18358: the notice waits until the month is counted, but not for a repository that cannot be read", async (t) => {
  const runs = [...daily(1, 7, 2, 20), ...daily(8, 14, 20, 400), ...daily(1, 14, 1, 1, "push", "acme/down")];
  const slow = world(t, runs, { repos: { "acme/app": true, "acme/down": true }, readsPerPass: 40 });
  slow.hub.broken.add("acme/down");
  await slow.pass(nov(1, 6));
  let early = 0;
  for (let i = 0; i < 40 && slow.notices.length === 0; i++) {
    await slow.pass(nov(15, 1) + i * 60_000);
    const report = slow.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!;
    if (slow.notices.length === 0 && report.outcome === "over") early++;
  }
  assert.ok(early > 0, "part of the month already read as over");
  assert.equal(slow.notices.length, 1);
  assert.match(slow.notices.map((n) => n.detail).join(), /have used 56,280 of 50,000/);
});

test("W1-T18358 criterion 7: machine notes gather longer only while the projected month is over", async (t) => {
  const usual = HOUR;
  const h = world(t, [...daily(1, 9, 20, 20), ...daily(10, 10, 20, 300)]);
  assert.equal(machineNoteGatherMs(h.stateDir, usual, nov(11, 1)), usual, "no verdict yet");
  await h.pass(nov(11, 1));
  assert.equal(machineNoteGatherMs(h.stateDir, usual, nov(11, 1)), GATHER_LONGER_MS);
  assert.equal(machineNoteGatherMs(h.stateDir, 2 * GATHER_LONGER_MS, nov(11, 1)), 2 * GATHER_LONGER_MS, "never shorter than asked");
  assert.equal(machineNoteGatherMs(h.stateDir, usual, nov(12, 2)), usual, "a watch that stopped holds nothing back");
  await h.pass(nov(12, 1));
  assert.equal(machineNoteGatherMs(h.stateDir, usual, nov(12, 1)), usual, "the quiet day ends it by itself");
  writeFileSync(join(h.stateDir, ACTIONS_MINUTES_VERDICT_FILE), "{");
  assert.equal(machineNoteGatherMs(h.stateDir, usual, nov(12, 1)), usual, "a damaged file holds nothing back");
});

test("W1-T18358: a pass stops at its read bound and the next one goes on, newest day first", async (t) => {
  const h = world(t, daily(1, 10, 2, 3), { readsPerPass: 12 });
  await h.pass(nov(11, 1));
  assert.equal(h.hub.reads.length, 12);
  const [first] = h.fields(ACTIONS_MINUTES_REPORT_STEP);
  assert.ok(Number(first!.unread_slots) > 0);
  for (let i = 2; i < 24; i++) await h.pass(nov(11, i));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!.unread_slots, 0);
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!.used, 60);
  assert.deepEqual(h.fields(ACTIONS_MINUTES_UNREAD_STEP), [], "a spent bound is not a failed repository");
  assert.equal(ACTIONS_MINUTES_READS_PER_PASS_MAX, 1000);
});

test("W1-T18358 criterion 4: growth found while a month is still being read keeps to the read bound and names what changed", async (t) => {
  const busy = [...daily(1, 9, 20, 3), ...daily(10, 10, 80, 3)];
  const other = daily(1, 10, 2, 3, "push", "acme/lab");
  let during = 0;
  for (let readsPerPass = 40; readsPerPass <= 120; readsPerPass++) {
    const h = world(t, [...busy, ...other], { merges: mergedDaily(1, 10, 10), repos: { "acme/app": true, "acme/lab": true }, readsPerPass });
    await h.pass(nov(11, 1));
    assert.ok(h.hub.reads.length <= readsPerPass, `${h.hub.reads.length} reads with a bound of ${readsPerPass}`);
    if (h.incidents.length === 0 || h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.unread_slots === 0) continue;
    during++;
    assert.match(h.incidents[0]!.raw, /The workflow file changed: abcdef012/);
  }
  assert.ok(during > 0, "some bound ends between the growth and the last day");
});

test("W1-T18358: a burst past GitHub's search limit is counted in full", async (t) => {
  const burst = Array.from({ length: 2300 }, (_, i) => ci("acme/app", nov(10, 1) + i * 2000, [{ name: "build", minutes: 1 }]));
  const h = world(t, burst);
  await h.pass(nov(11, 1));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.last_24h, 2300);
});

test("W1-T18358: an older day with many runs is read slice by slice and counted in full", async (t) => {
  const h = world(t, daily(5, 5, 400, 1));
  await h.pass(nov(11, 1));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.used, 400);
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.unread_slots, 0);
});

test("W1-T18358: a runner that could not be read is asked for again, never taken as free", async (t) => {
  const h = world(t, daily(10, 10, 5, 3));
  h.hub.broken.add("/jobs");
  await h.pass(nov(11, 1));
  assert.deepEqual(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.unread_repositories, ["acme/app"]);
  h.hub.broken.clear();
  await h.pass(nov(11, 2));
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP).at(-1)!.used, 15);
});

test("W1-T18358: a damaged count file is named and counted anew", async (t) => {
  const h = world(t, daily(9, 10, 2, 3));
  writeFileSync(join(h.stateDir, ACTIONS_MINUTES_STATE_FILE), "{");
  assert.equal(actionsMinutesDue(h.stateDir, fixedClock(nov(11, 1))), true);
  await h.pass(nov(11, 1));
  assert.equal(h.fields(ACTIONS_MINUTES_FAILED_STEP)[0]!.stage, "state");
  assert.equal(h.fields(ACTIONS_MINUTES_REPORT_STEP)[0]!.used, 12);
  assert.equal((JSON.parse(readFileSync(join(h.stateDir, ACTIONS_MINUTES_STATE_FILE), "utf8")) as { backlog: boolean }).backlog, false);
});
