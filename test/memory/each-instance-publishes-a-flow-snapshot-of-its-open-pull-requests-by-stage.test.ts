/**
 * W1-T15009 — each instance's sweep publishes a flow snapshot of its open pull requests by stage, counting every owner,
 * beside the review demand it already shares with the other instances on the host.
 *
 * These tests drive the real light pass (`runSweepLightPass`) over a board holding fleet and operator heads in every
 * stage, then read the snapshot FILE the pass leaves in the shared host directory by its path alone. On origin/main the
 * pass writes no such file, so criterion 1 reads nothing there and fails on its assertion.
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { readReviewDemand } from "#src/lib/host-memory-priority.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { SpawnWorkerArgs, WorkerResult, WorkerSelectionAssignment } from "#src/lib/worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

type Stage = "checks_running" | "awaiting_review" | "failing" | "ready";
const STAGE_STATES: Record<Stage, Pick<OpenPrView, "checksState" | "reviewState">> = {
  checks_running: { checksState: "pending", reviewState: "none" },
  awaiting_review: { checksState: "green", reviewState: "none" },
  failing: { checksState: "red", reviewState: "none" },
  ready: { checksState: "green", reviewState: "success" },
};

function pr(n: number, stage: Stage, head: string): OpenPrView {
  return {
    prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-T${n}`, ...STAGE_STATES[stage],
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: iso(NOW - HOUR), createdAt: iso(NOW - 2 * HOUR),
    headSha: `sha${n}`, headRefName: head, autoMergeArmed: false,
  };
}

/** One fleet run branch and one operator head in every stage, and a second operator head awaiting review. */
function board(): OpenPrView[] {
  const stages: Stage[] = ["checks_running", "awaiting_review", "failing", "ready"];
  return [
    ...stages.map((stage, i) => pr(100 + i, stage, `run-W1-T${100 + i}-1795000000000`)),
    ...stages.map((stage, i) => pr(200 + i, stage, `run-unfiled-179500000000${i}`)),
    pr(210, "awaiting_review", "cao825/hand-build"),
  ];
}

const row = (step: string, ms: number, extra: Record<string, unknown> = {}) =>
  ({ ts: iso(ms), run_id: `R-${step}-${ms}`, task_id: "W1-T1", step, ...extra });

/** The live rows the pass reads: completions per lane kind, two merges (one with a known open time) and a runnable count. */
function liveRows(): Array<Record<string, unknown>> {
  return [
    row("pr.opened", NOW - 3 * HOUR, { lane: "run-task", pr_url: "https://github.com/o/r/pull/90" }),
    row("pr.opened", NOW - 2 * HOUR, { lane: "run-task", pr_url: "https://github.com/o/r/pull/91" }),
    row("pr.opened", NOW - 2 * HOUR, { lane: "approve", pr_url: "https://github.com/o/ops/pull/5" }),
    row("pr.opened", NOW - 30 * HOUR, { lane: "run-task", pr_url: "https://github.com/o/r/pull/80" }),
    row("review.posted", NOW - HOUR, { state: "success", pr_url: "https://github.com/o/r/pull/91" }),
    row("review.posted", NOW - HOUR + 1, { state: "failure", pr_url: "https://github.com/o/r/pull/92" }),
    row("review.posted", NOW - HOUR + 2, { state: "pending", pr_url: "https://github.com/o/r/pull/93" }),
    row("worker.assignment", NOW - 2 * HOUR, { worker_rung: "fix", repair_round_id: "FIX-92:1:1" }),
    row("fix.done", NOW - HOUR, { pr_number: 92, round_id: "FIX-92:1:1" }),
    row("pr.terminal", NOW - HOUR, { state: "merged", pr_url: "https://github.com/o/r/pull/90", merged_at: iso(NOW - HOUR) }),
    row("pr.terminal", NOW - HOUR, { state: "merged", pr_url: "https://github.com/o/r/pull/70", merged_at: iso(NOW - HOUR) }),
    row("lane.idle_changed", NOW - 10 * 60_000, { dispatchable: 4 }),
    row("lane.idle_changed", NOW - 5 * 60_000, { dispatchable: 6 }),
  ];
}

interface Fixture {
  root: string;
  host: string;
  ledgerPath: string;
  historyPath: string;
}

function fixture(rows: Array<Record<string, unknown>> = liveRows()): Fixture {
  const root = mkdtempSync(join(tmpdir(), "rmd-t15009-"));
  const host = join(root, "host-memory");
  const state = join(root, "core", "state");
  const ledgerPath = writeLedger(rows, { dir: state }).path;
  // The fold's history began two days ago, so both windows are fully covered.
  const historyPath = join(state, "flow-snapshot-history.json");
  writeFileSync(historyPath, JSON.stringify({ schema: 1, sinceMs: NOW - 48 * HOUR, events: { build: [], review: [], fix: [] }, merges: [], opened: {} }));
  return { root, host, ledgerPath, historyPath };
}

interface Decisions {
  reviewed: number[];
  fixed: number[];
  armed: number[];
  closed: number[];
  escalated: number[];
}

function deps(f: Fixture, decisions: Decisions, snapshot: Record<string, unknown>): SweepDeps {
  const location = () => ({ dir: f.host, scope: "host" as const });
  const instance = () => ({ name: "core", hostUnique: true });
  return {
    arm: (p) => { decisions.armed.push(p.prNumber); },
    close: (p) => { decisions.closed.push(p.prNumber); },
    dispatchFix: (p) => { decisions.fixed.push(p.prNumber); },
    escalate: (p) => { decisions.escalated.push(p.prNumber); },
    postReview: (p) => { decisions.reviewed.push(p.prNumber); },
    ledgerPath: f.ledgerPath,
    runId: "SWEEP-T15009",
    now: () => NOW,
    reviewDemand: { location, instance, clock: fixedClock(NOW) },
    flowSnapshot: { location, instance, clock: fixedClock(NOW), historyPath: f.historyPath, ...snapshot },
  } as SweepDeps;
}

const emptyDecisions = (): Decisions => ({ reviewed: [], fixed: [], armed: [], closed: [], escalated: [] });

function snapshotFiles(host: string): string[] {
  try {
    return readdirSync(join(host, "flow-snapshot"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

test("W1-T15009 criterion 1: the snapshot in the shared host directory counts every stage for both owners, runnable tasks and measured throughput", async () => {
  const f = fixture();
  try {
    await runSweepLightPass(board(), deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    assert.deepEqual(snapshotFiles(f.host), ["core.json"], "one file per instance beside review-demand/");
    assert.deepEqual(readReviewDemand({ location: () => ({ dir: f.host, scope: "host" }), clock: fixedClock(NOW) }).rows.map((r) => r.instance),
      ["core"], "in the same shared host directory as this instance's review demand row");
    const snap = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.equal(snap.instance, "core");
    assert.equal(snap.publishedAt, iso(NOW), "stamped with its time");
    assert.deepEqual(snap.stages, {
      fleet: { checks_running: 1, awaiting_review: 1, failing: 1, ready: 1 },
      operator: { checks_running: 1, awaiting_review: 2, failing: 1, ready: 1 },
    }, "operator heads are counted in every stage, not left out as the build gate leaves them");
    assert.deepEqual(snap.open, { fleet: 4, operator: 5, total: 9 });
    assert.equal(snap.runnableTasks, 6, "the daemon's newest dispatchable count");
    assert.equal(snap.runnableObservedAt, iso(NOW - 5 * 60_000));
    // Trailing day: two build PRs (the approve lane's and the 30 h old one are not), two terminal reviews, one fix round.
    assert.deepEqual(snap.completions, { windowHours: 24, build: 2, review: 2, fix: 1 });
    // Trailing week, 48 h covered: two merges; only #90's open time is known, opened 3 h and merged 1 h ago.
    assert.deepEqual(snap.merges, { windowHours: 48, count: 2, perHour: 2 / 48, p50LeadTimeMs: 2 * HOUR, leadTimeSamples: 1 });

    const rows = readLedgerLines(f.ledgerPath).filter((r) => r.step === "flow.snapshot");
    assert.equal(rows.length, 1, "one flow.snapshot row per pass");
    assert.deepEqual([rows[0]!.stages, rows[0]!.completions, rows[0]!.merges, rows[0]!.runnableTasks],
      [snap.stages, snap.completions, snap.merges, snap.runnableTasks], "the row carries the same numbers");

    // The fold outlives the live file's rotation: a later pass over a rotated (empty) ledger keeps the merges it saw.
    writeFileSync(f.ledgerPath, "");
    const later = NOW + HOUR;
    await runSweepLightPass(board(), { ...deps(f, emptyDecisions(), { clock: fixedClock(later) }), now: () => later }, DEFAULT_SWEEP_POLICY);
    const after = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.deepEqual([after.merges.count, after.completions.review, after.runnableTasks], [2, 2, null],
      "history survives rotation; a runnable count no row shows is null, never guessed");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15009 criterion 1: an instance with no open pull requests still publishes its runnable work", async () => {
  const f = fixture();
  try {
    await runSweepLightPass([], deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const snap = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.deepEqual([snap.open.total, snap.runnableTasks, snap.merges.count], [0, 6, 2]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15009 criterion 1: a fresh fold excludes completions carried from before history", async () => {
  const oldRows: Array<Record<string, unknown>> = [];
  // These old rows are in the rotated live file when a new instance-local fold has no history.
  oldRows.push(
    row("pr.opened", NOW - 30 * 60_000, { lane: "run-task", pr_url: "https://github.com/o/r/pull/2000" }),
    row("review.posted", NOW - 20 * 60_000, { state: "success", pr_url: "https://github.com/o/r/pull/2000" }),
    fixStart(NOW - 15 * 60_000, "OLD-FIX:1:1", "OLD-FIX"),
    fixDone(NOW - 10 * 60_000, "OLD-FIX:1:1", "OLD-FIX", "success"),
  );
  const f = fixture(oldRows);
  try {
    rmSync(f.historyPath, { force: true });
    await runSweepLightPass([], deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const first = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.equal(first.historySince, iso(NOW));
    assert.deepEqual(first.completions, { windowHours: 0, build: 0, review: 0, fix: 0 },
      "rows carried from before a fresh history do not count as observed completions");
    assert.deepEqual(first.merges, { windowHours: 0, count: 0, perHour: null, p50LeadTimeMs: null, leadTimeSamples: 0 },
      "a fresh history cannot claim unobserved merges");

  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15009 criterion 1: a fresh merge window excludes old rows retained by ledger rotation", async () => {
  const oldAt = NOW - 6 * 24 * HOUR;
  const oldRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 144; i += 1) {
    const url = `https://github.com/o/r/pull/${1000 + i}`;
    oldRows.push(row("pr.opened", oldAt - HOUR, { lane: "run-task", pr_url: url }));
    oldRows.push(row("pr.terminal", oldAt, { state: "merged", pr_url: url, merged_at: iso(oldAt) }));
  }
  const f = fixture(oldRows);
  try {
    rmSync(f.historyPath, { force: true });
    await runSweepLightPass([], deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const snap = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.deepEqual(snap.merges, { windowHours: 0, count: 0, perHour: null, p50LeadTimeMs: null, leadTimeSamples: 0 },
      "a rotated ledger cannot turn a zero-hour history window into 144 counted merges");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15009 criterion 1: a dated terminal merge replaces an earlier undated backfill row", async () => {
  const url = "https://github.com/o/r/pull/2001";
  const openedAt = NOW - 31 * HOUR;
  const f = fixture([
    row("pr.opened", openedAt, { lane: "run-task", pr_url: url }),
    // Credit backfill is older than the GitHub merge and has no merged_at of its own.
    row("verdict.merged", NOW - 30 * HOUR, { pr_url: url }),
    row("pr.terminal", NOW - HOUR, { state: "merged", pr_url: url, merged_at: iso(NOW - HOUR) }),
  ]);
  try {
    await runSweepLightPass([], deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const snap = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.deepEqual(snap.merges, { windowHours: 48, count: 1, perHour: 1 / 48, p50LeadTimeMs: 30 * HOUR, leadTimeSamples: 1 },
      "the terminal row's merged_at sets both merge-window membership and open-to-merge lead time");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/** A fix worker's start, as the fix rung's spawn writes it (run-task.ts fixWorkerReceipt): its round and its fix run. */
const fixStart = (ms: number, round: string, run: string, rung = "fix") =>
  row("worker.assignment", ms, { run_id: run, worker_rung: rung, repair_round_id: round });
const fixDone = (ms: number, round: string | undefined, run: string, subtype: string, extra: Record<string, unknown> = {}) =>
  row("fix.done", ms, { run_id: run, ...(round === undefined ? {} : { round_id: round }), subtype, ...extra });

test("W1-T15009 criterion 1: fix completions count only the rounds whose worker started and ran to its end", async () => {
  const at = (minutes: number) => NOW - 3 * HOUR + minutes * 60_000;
  const f = fixture([
    // Counted: a round whose worker started and finished, and one a signal ended after it started. The landing site's
    // refusal row (fix.ts landRoundPush) names its fix run but no round: it belongs to round A, so it adds nothing.
    fixStart(at(0), "FIX-A:1:1", "FIX-A"), fixDone(at(10), "FIX-A:1:1", "FIX-A", "success"),
    fixStart(at(1), "FIX-F:1:1", "FIX-F"), fixDone(at(11), "FIX-F:1:1", "FIX-F", "signal_terminated", { worker_exit: "signal" }),
    fixDone(at(12), undefined, "FIX-A", "commit_refused", { site: "rung.strike" }),
    // Not counted: no worker was ever spawned for these rounds (fix.ts admission_abandoned, a merge of main that did not
    // start), a round a pending recycle ended before or after its worker started (round_yielded), and a build worker's
    // start naming the same round id, which is not a fix worker's.
    fixDone(at(20), "FIX-B:1:1", "FIX-B", "admission_abandoned", { worker_exit: "not_spawned", cost_usd: 0, num_turns: 0 }),
    fixDone(at(21), "FIX-C:merge-refused:1:1", "FIX-C", "commit_refused", { strike: 1, mode: "fresh" }),
    fixDone(at(22), "FIX-E:1:1", "FIX-E", "round_yielded", { trigger: "recycle" }),
    fixStart(at(2), "FIX-D:1:1", "FIX-D"), fixDone(at(23), "FIX-D:1:1", "FIX-D", "round_yielded", { trigger: "recycle" }),
    fixStart(at(3), "FIX-G:1:1", "RUN-G", "build"), fixDone(at(24), "FIX-G:1:1", "FIX-G", "success"),
    // A round whose worker starts in this read and ends only after the live ledger rotated.
    fixStart(at(30), "FIX-H:1:1", "FIX-H"),
  ]);
  try {
    await runSweepLightPass(board(), deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const snap = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.equal(snap.completions.fix, 2, "only the two rounds whose fix worker started and ran to its end");

    writeFileSync(f.ledgerPath, `${JSON.stringify(fixDone(NOW - 60_000, "FIX-H:1:1", "FIX-H", "success"))}\n`);
    await runSweepLightPass(board(), deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const after = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.equal(after.completions.fix, 3, "a round's end counts after its start rotated out of the live ledger");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15009 criterion 1: a fix round that wrote a landing refusal row and its own round row counts once", async () => {
  const at = (minutes: number) => NOW - 3 * HOUR + minutes * 60_000;
  const f = fixture([
    // fix.ts rung.strike: landRoundPush refuses the push (a fix.done naming only the fix run), then the round's own row.
    fixStart(at(0), "FIX-A:1:1", "FIX-A"),
    fixDone(at(9), undefined, "FIX-A", "commit_refused", { site: "rung.strike" }),
    fixDone(at(10), "FIX-A:1:1", "FIX-A", "commit_refused", { strike: 1 }),
    // The same fix run's next round, started and finished: a second round, not a second row of the first.
    fixStart(at(20), "FIX-A:2:2", "FIX-A"),
    fixDone(at(30), "FIX-A:2:2", "FIX-A", "success"),
    // A generator push the landing refused, in a run whose worker never started: no round of its own.
    fixDone(at(40), undefined, "FIX-Q", "commit_refused", { site: "rung.generator_fix" }),
  ]);
  try {
    await runSweepLightPass(board(), deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const snap = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.equal(snap.completions.fix, 2, "two started rounds, each counted once however many fix.done rows it wrote");
    // A later pass reads the same live rows again: each round is still counted once.
    await runSweepLightPass(board(), deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const again = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.equal(again.completions.fix, 2, "rows seen on many passes are one round each");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/**
 * A plan round as its producers write it: run-task.ts runPlanScopedFixRound (or its conflict mode) logs `fix.dispatch` and
 * `fix.done` with the round id through the sweep's log, so under the sweep's run id and the round's task id, and between them
 * spawns its one worker through sweep.ts's plan-gate spawn. That spawn is driven here through the REAL wrapper it uses
 * (benchmarkNonDispatchSpawn: lane `plan-gate`, or `sweep-fix` behind the git-credential socket), so the start row is the
 * producer's own: it names no worker rung and no round. `lane: undefined` is a round whose spawn failed before its worker
 * started (the round's catch refuses it); `dispatched` is a round whose `fix.dispatch` an earlier read already held.
 */
async function planRound(f: Fixture, o: { run: string; task: string; round: string; mode: "plan-gate" | "plan-conflict";
  lane: "plan-gate" | "sweep-fix" | undefined; done: string | undefined; at: number; dispatched?: boolean }): Promise<void> {
  const { benchmarkNonDispatchSpawn } = await import("#src/lib/benchmark-run.js");
  const fields = { run_id: o.run, task_id: o.task, pr_number: 300, head_sha: "sha300", round_id: o.round, strike: 1, mode: o.mode };
  const append = (r: Record<string, unknown>) => appendFileSync(f.ledgerPath, `${JSON.stringify(r)}\n`);
  if (!o.dispatched) append({ ts: iso(o.at), step: "fix.dispatch", lane: "sweep", ...fields, verdict_regime: "executed" });
  if (o.lane !== undefined) {
    const assignment = { version: 1, id: `assign-${o.round}`, phase: "pre-execution",
      requested: { model: "m", effort: "medium", maxTurns: 2 }, selected: { provider: "cash", model: "m", effort: "medium" },
      routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
      candidates: [] } as unknown as WorkerSelectionAssignment;
    const raw = (async (input: SpawnWorkerArgs) => {
      input.onSelectionAssignment?.(assignment);
      return { sessionId: "s", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", subtype: "success", isError: false,
        apiError: false, permissionDenials: [], childEnvKeys: [], model: "m", routedModel: "m", servedModel: "m", effort: "medium",
        provider: "cash", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        qualitySuspect: false, selectionAssignmentId: assignment.id, workerDurationMs: 1 } as unknown as WorkerResult;
    }) as unknown as Parameters<typeof benchmarkNonDispatchSpawn>[1];
    await benchmarkNonDispatchSpawn(o.lane, raw)({ cwd: f.root, permissionMode: "bypassPermissions", settingsFile: "s.json",
      prompt: "plan round", config: { root: dirname(dirname(f.ledgerPath)) } as Config, runId: o.run, taskId: o.task });
  }
  if (o.done !== undefined) append({ ts: iso(o.at + 60_000), step: "fix.done", lane: "sweep", ...fields, subtype: o.done });
}

test("W1-T15009 criterion 1: a plan-gate round counts once, though its worker's start names no round", async () => {
  const at = (minutes: number) => NOW - 3 * HOUR + minutes * 60_000;
  const f = fixture([]);
  try {
    const run = "SWEEP-PLAN";
    // Counted: a plan-gate round and a later strike of it whose push was refused after its worker ran (each its own round),
    // and a conflict round spawned behind the git-credential socket.
    await planRound(f, { run, task: "W1-T300", round: `${run}:1:1`, mode: "plan-gate", lane: "plan-gate", done: "success", at: at(0) });
    await planRound(f, { run, task: "W1-T300", round: `${run}:2:2`, mode: "plan-gate", lane: "plan-gate", done: "commit_refused", at: at(10) });
    await planRound(f, { run, task: "PR-301", round: `${run}:1:3`, mode: "plan-conflict", lane: "sweep-fix", done: "success", at: at(20) });
    // Not counted: a plan round whose spawn failed before its worker started.
    await planRound(f, { run, task: "W1-T300", round: `${run}:3:4`, mode: "plan-gate", lane: undefined, done: "commit_refused", at: at(30) });
    // A plan round dispatched before the live ledger rotated, whose worker starts and ends only after it.
    await planRound(f, { run, task: "PR-302", round: `${run}:1:5`, mode: "plan-gate", lane: undefined, done: undefined, at: at(40) });
    const starts = readLedgerLines(f.ledgerPath).filter((r) => r.step === "worker.assignment");
    assert.deepEqual(starts.map((r) => [r.run_id, r.task_id, r.lane, r.worker_rung, r.repair_round_id]),
      [[run, "W1-T300", "plan-gate", undefined, undefined], [run, "W1-T300", "plan-gate", undefined, undefined],
        [run, "PR-301", "sweep-fix", undefined, undefined]], "the producer's start names no fix rung and no round");
    await runSweepLightPass(board(), deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const snap = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.equal(snap.completions.fix, 3, "each plan round whose worker started and ended, once");

    writeFileSync(f.ledgerPath, "");
    await planRound(f, { run, task: "PR-302", round: `${run}:1:5`, mode: "plan-gate", lane: "plan-gate", done: "success", at: at(41),
      dispatched: true });
    await runSweepLightPass(board(), deps(f, emptyDecisions(), {}), DEFAULT_SWEEP_POLICY);
    const after = JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
    assert.equal(after.completions.fix, 4, "a plan round whose dispatch rotated away still counts once its worker starts and ends");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

const DAY = 24 * HOUR;
/** One pass at `at` over `prs`, as the light pass runs it, returning the snapshot file it leaves. */
async function passAt(f: Fixture, at: number, prs: OpenPrView[]): Promise<{ merges: Record<string, number | null> }> {
  await runSweepLightPass(prs, { ...deps(f, emptyDecisions(), { clock: fixedClock(at) }), now: () => at }, DEFAULT_SWEEP_POLICY);
  return JSON.parse(readFileSync(join(f.host, "flow-snapshot", "core.json"), "utf8"));
}

test("W1-T15009 criterion 1: an operator pull request open more than a week keeps its open time until its merge row arrives", async () => {
  // The light pass sees the merged pull request gone from the board before the full sweep writes its pr.terminal.
  const openedAt = NOW - 10 * DAY;
  const mergedAt = NOW + 30 * 60_000;
  const f = fixture([]);
  try {
    await passAt(f, NOW, [{ ...pr(400, "ready", "cao825/long-lived"), createdAt: iso(openedAt) }]);
    await passAt(f, NOW + HOUR, []);
    writeFileSync(f.ledgerPath, `${JSON.stringify(row("pr.terminal", NOW + 90 * 60_000,
      { state: "merged", pr_url: "https://github.com/o/r/pull/400", merged_at: iso(mergedAt) }))}\n`);
    const snap = await passAt(f, NOW + 2 * HOUR, []);
    assert.deepEqual([snap.merges.count, snap.merges.leadTimeSamples, snap.merges.p50LeadTimeMs], [1, 1, mergedAt - openedAt],
      "the merge row that arrives after the pull request left the board still finds its open time");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15009 criterion 1: a pull request closed without a merge keeps its open time for one merge window after it left the board", async () => {
  const f = fixture([]);
  const key = "o/r#401"; // prUrlKey of its URL
  const openedKeys = () => Object.keys(JSON.parse(readFileSync(f.historyPath, "utf8")).opened as Record<string, number>);
  try {
    const lastSeen = NOW;
    await passAt(f, lastSeen, [{ ...pr(401, "failing", "cao825/abandoned"), createdAt: iso(NOW - 10 * DAY) }]);
    await passAt(f, lastSeen + HOUR, []);
    assert.ok(openedKeys().includes(key), "kept just after it left the board, though opened ten days ago");
    await passAt(f, lastSeen + 7 * DAY - 60_000, []);
    assert.ok(openedKeys().includes(key), "kept until one merge window after it was last seen on the board");
    await passAt(f, lastSeen + 7 * DAY + 60_000, []);
    assert.ok(!openedKeys().includes(key), "dropped once that window passed with no merge row: the history does not grow without bound");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

function decisionRows(path: string): unknown[] {
  return readLedgerLines(path)
    .filter((r) => r.step === "sweep.disposed" || r.step === "sweep.fix_capacity" || r.step === "sweep.review_admitted")
    .map((r) => [r.step, r.pr_number, r.disposition, r.acted, r.stand_down_reason, r.fixes_admitted, r.fixes_refused,
      r.review_reservations, r.host_worker_budget])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

test("W1-T15009 criterion 3: invariant:snapshot-is-observation-only — every dispatch, review width and fix admission is origin/main's", async () => {
  const published = fixture();
  const unpublished = fixture();
  try {
    const withSnapshot = emptyDecisions();
    await runSweepLightPass(board(), deps(published, withSnapshot, {}), DEFAULT_SWEEP_POLICY);
    // The same inputs with no snapshot at all (as on origin/main): the publication fails at its first write.
    const withoutSnapshot = emptyDecisions();
    await runSweepLightPass(board(), deps(unpublished, withoutSnapshot, { write: () => { throw new Error("no snapshot"); } }),
      DEFAULT_SWEEP_POLICY);
    assert.deepEqual(snapshotFiles(unpublished.host), [], "the control pass wrote no snapshot");
    assert.deepEqual(withSnapshot, withoutSnapshot, "the same reviews, fixes, arms, closes and escalations");
    assert.deepEqual(withSnapshot, {
      reviewed: [101, 201, 210], fixed: [102, 202], armed: [], closed: [], escalated: [100, 200],
    }, "exactly origin/main's decisions for this board (a light pass arms nothing unless its scope admits arming)");
    assert.deepEqual(decisionRows(published.ledgerPath), decisionRows(unpublished.ledgerPath),
      "every disposition, review admission and fix admission row is the same");
  } finally {
    rmSync(published.root, { recursive: true, force: true });
    rmSync(unpublished.root, { recursive: true, force: true });
  }
});

test("W1-T15009: a first pass starts its fold, defaults to the host-memory slot directory, and a failure is never thrown", async () => {
  // Loaded inside the test: the criteria above must reach their own assertions on origin/main, where this module is absent.
  const { publishFlowSnapshot } = await import("#src/lib/flow-snapshot.js");
  const written = new Map<string, string>();
  const missing = () => { throw Object.assign(new Error("no history yet"), { code: "ENOENT" }); };
  const snap = publishFlowSnapshot([], [], "/r/core/state/ledger.ndjson", {
    instance: () => ({ name: "core", hostUnique: true }), clock: fixedClock(NOW), read: missing,
    write: (path, content) => { written.set(path, content); },
  });
  assert.equal(snap?.historySince, iso(NOW), "no history: the fold begins at this pass");
  assert.deepEqual([snap?.merges.windowHours, snap?.merges.perHour], [0, null], "no covered hours: no rate, never a guess");
  assert.ok([...written.keys()].some((path) => /host-memory\/flow-snapshot\/core\.json$/.test(path)), "the default directory");
  assert.ok(written.has("/r/core/state/flow-snapshot-history.json"), "the history sits beside the instance's ledger");

  const failing = { instance: () => ({ name: "core", hostUnique: true }), clock: fixedClock(NOW), read: missing,
    write: () => { throw new Error("disk full"); } };
  const logged: Array<Record<string, unknown>> = [];
  assert.equal(publishFlowSnapshot([], [], "/r/l", { ...failing, log: (event) => { logged.push(event); } }), undefined);
  assert.deepEqual(logged.map((event) => [event.event, event.reason]), [["flow.snapshot_error", "disk full"]]);
  assert.equal(publishFlowSnapshot([], [], "/r/l", { ...failing, log: () => { throw new Error("log down"); } }), undefined,
    "a diagnostic that cannot be written is swallowed too");
});

test("W1-T15659 criterion 1: a flow snapshot never creates the directory of a ledger path that has none", async (t) => {
  const { publishFlowSnapshot } = await import("#src/lib/flow-snapshot.js");
  const root = mkdtempSync(join(tmpdir(), "rmd-flow-history-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opts = { instance: () => ({ name: "core", hostUnique: true }), clock: fixedClock(NOW),
    location: () => ({ dir: join(root, "slot"), scope: "local" as const }) };

  const absent = join(root, "unused");
  const snap = publishFlowSnapshot([], [], join(absent, "ledger.ndjson"), opts);
  assert.ok(snap !== undefined, "the snapshot is still published");
  assert.equal(existsSync(absent), false, "no directory is made for a ledger that does not live there");
  assert.equal(existsSync(join(root, "slot", "flow-snapshot", "core.json")), true, "the snapshot file is written");

  const state = join(root, "state");
  mkdirSync(state);
  publishFlowSnapshot([], [], join(state, "ledger.ndjson"), opts);
  assert.equal(existsSync(join(state, "flow-snapshot-history.json")), true, "a ledger's own directory keeps its history");
});

test("W1-T15801 criterion 1: a merge that ages past the seven-day window leaves the count and rate", async () => {
  const url = "https://github.com/o/r/pull/2100";
  const mergedAt = NOW - 6 * DAY;
  const f = fixture([
    row("pr.opened", mergedAt - HOUR, { lane: "run-task", pr_url: url }),
    row("pr.terminal", mergedAt, { state: "merged", pr_url: url, merged_at: iso(mergedAt) }),
  ]);
  try {
    // An established history: the fold began thirty days ago, so the whole merge window is covered.
    writeFileSync(f.historyPath, JSON.stringify({ schema: 1, sinceMs: NOW - 30 * DAY, events: { build: [], review: [], fix: [] }, merges: [], opened: {} }));
    const first = await passAt(f, NOW, []);
    assert.equal(first.merges.count, 1, "the merge is inside the window at NOW");
    writeFileSync(f.ledgerPath, "");
    const second = await passAt(f, NOW + 2 * DAY, []);
    assert.deepEqual(second.merges, { windowHours: 168, count: 0, perHour: 0, p50LeadTimeMs: null, leadTimeSamples: 0 },
      "eight days old, the merge is outside the seven-day window");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15801 criterion 3: one pull request merged on two dated rows is counted once", async () => {
  const url = "https://github.com/o/r/pull/2101";
  const mergedAt = NOW - 2 * HOUR;
  const f = fixture([
    row("pr.opened", mergedAt - 3 * HOUR, { lane: "run-task", pr_url: url }),
    row("pr.terminal", mergedAt, { state: "merged", pr_url: url, merged_at: iso(mergedAt) }),
    row("pr.terminal", mergedAt + 1000, { state: "merged", pr_url: url, merged_at: iso(mergedAt) }),
  ]);
  try {
    const snap = await passAt(f, NOW, []);
    assert.equal(snap.merges.count, 1, "one merge");
    assert.equal(snap.merges.leadTimeSamples, 1, "one lead-time sample");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
