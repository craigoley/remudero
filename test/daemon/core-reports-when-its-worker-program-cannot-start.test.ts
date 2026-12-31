/**
 * W1-T19777 — A start whose worker program can't run is no task start.
 *
 * These suites drive the REAL `runDaemon` and the REAL escalation catalogue over a scratch ledger. Faked, through the seams
 * the daemon already injects: the worker, the clock, the log and the issue gateway.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test } from "node:test";

import { runDaemon, type DaemonDeps, type NoTaskStartedInfo } from "#src/lib/daemon.js";
import { escalateNoTaskStarted, escalateNoTaskStartedCleared } from "#src/lib/escalation-catalogue.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { newestQueueDispatchStartAfter } from "#src/lib/issue-revalidation-garden.js";
import { heldDispatchRunStarts } from "#src/lib/ledger.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const T0 = Date.parse("2026-11-24T00:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
type Row = Record<string, unknown>;

/** Eleven tasks started twenty minutes apart, the newest at T0: the watch allows twenty minutes without a start. */
const HISTORY: Row[] = Array.from({ length: 11 }, (_, i) => {
  const own = { ts: iso(T0 - (10 - i) * 20 * MIN), run_id: `old-${i}`, task_id: `OLD-${i}` };
  return [{ ...own, step: "run.start" }, { ...own, step: "dispatch.claim", outcome: "created", proceed: true }];
}).flat();

const programGone = (): Error => Object.assign(new Error("no worker program at /srv/private/bin"), { reasonClass: "blocked_toolchain" });

type Try = "fails" | "holds" | "refused";

/** A fleet that ticks every five minutes; `outcome` says how its nth try ends. `job` sends every try through a target job. */
async function fleet(opts: { ticks: number; laneCount?: number; job?: boolean; outcome: (nth: number, id: string) => Try }) {
  const fx = writeLedger(HISTORY);
  const events: Array<{ tick: number; what: "open" | "close"; text: string }> = [];
  const infos: NoTaskStartedInfo[] = [];
  const tries: Array<{ tick: number; id: string }> = [];
  const steps: Array<{ tick: number; step: string }> = [];
  const done = new Set<string>();
  let closed = Promise.resolve();
  const cleared: number[] = [];
  let tick = 0;
  let nowMs = T0;
  const issues: IssueGateway = {
    create: (title, body) => { events.push({ tick, what: "open", text: `${title}\n${body}` }); return `https://github.com/o/r/issues/${events.length}`; },
    closeWithComment: (url) => { events.push({ tick, what: "close", text: url }); },
  };
  const ctx = { owner: "o", repo: "r", ledgerPath: fx.path, runId: "daemon-run", issues };
  const attempt = (id: string): RunResult => {
    const runId = `${id}-run-${tries.length}`;
    tries.push({ tick, id });
    const outcome = opts.outcome(tries.length, id);
    const own = { ts: iso(nowMs), run_id: runId, task_id: id };
    fx.append([{ ...own, step: "run.start" }, { ...own, step: "dispatch.claim", outcome: "created", proceed: true }]);
    if (outcome === "fails") throw programGone();
    if (outcome === "refused") throw new Error("Command failed: gh api repos/o/r/commits/abc/status");
    done.add(id);
    return { taskId: id, runId, merged: true, verdict: "merged", costUsd: 0 } as RunResult;
  };
  const tasks = Array.from({ length: 6 }, (_, i) => ({
    id: `A${i}`, title: `A${i}`, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low",
    status: "queued", attempts: 0, files: [`src/A${i}.ts`],
  }) as unknown as Task);
  try {
    const summary = await runDaemon({ tasks, byId: new Map(tasks.map((t) => [t.id, t])) } as unknown as Plan, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(nowMs),
      sleep: async () => {},
      refreshMerged: () => (id: string) => done.has(id),
      checkFreshness: () => ({ stale: false }),
      targetRepo: "remudero",
      checkStop: () => (tick > opts.ticks ? "the test is over" : undefined),
      readLedgerLines: () => readFileSync(fx.path, "utf8").split("\n").filter(Boolean),
      log: (step: string, fields: Row = {}) => {
        if (step === "daemon.tick") nowMs = T0 + tick++ * 5 * MIN;
        steps.push({ tick, step });
        if (step === "daemon.spawn_infra_blocked") fx.append([{ ts: iso(nowMs), run_id: "daemon-run", step, ...fields }]);
      },
      runOne: async (id: string, run?: { onRunCreated?: (runId: string) => void }) => {
        run?.onRunCreated?.(`${id}-run-${tries.length}`);
        return attempt(id);
      },
      ...(opts.job ? {
        pendingTargetJobs: () => [{ taskId: "WRECK-T1", origin: "product:p/b", repo: "wreckterra" }],
        runTargetJob: async (job: { taskId: string }, _deps: unknown, charge: () => void) => {
          charge();
          attempt(job.taskId);
          return { state: "resumed" as const };
        },
      } : {}),
      onNoTaskStarted: async (info: NoTaskStartedInfo) => { infos.push(info); await escalateNoTaskStarted(info, ctx); },
      onNoTaskStartedCleared: (info: Parameters<typeof escalateNoTaskStartedCleared>[0]) => {
        cleared.push(tick);
        return (closed = closed.then(() => escalateNoTaskStartedCleared(info, ctx)));
      },
    } as unknown as DaemonDeps, { laneCount: opts.laneCount ?? 1, max: 60, pollIntervalMs: 1000 });
    assert.notEqual(summary.stopReason, "error", summary.stopDetail);
    await closed; // the daemon does not hold a start up for its close
    const rows = readFileSync(fx.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
    return { events, infos, tries, steps, rows, cleared };
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
}

test("W1-T19777: tries that fail to start the worker program open one no-start report that names the failure", async () => {
  const run = await fleet({ ticks: 14, outcome: () => "fails" });
  assert.ok(run.tries.length >= 10, "the daemon kept trying");
  assert.deepEqual(run.events.map((e) => e.what), ["open"], JSON.stringify(run.events));
  assert.equal(run.infos[0]!.lastStartAt, iso(T0), "the last start that held stays the newest one");
  assert.ok(run.infos[0]!.failedStarts! >= 2, "one failed round is not enough");
  const { text } = run.events[0]!;
  assert.match(text, /its worker program can't start/);
  assert.match(text, /could not start in the newest \d+ round\(s\) of tries/);
  assert.match(text, /daemon\.spawn_infra_blocked/);
  assert.doesNotMatch(text, /srv\/private/, "the reason stays in the log, for the issue can be public");
  assert.ok(run.rows.some((r) => r.step === "daemon.spawn_infra_blocked" && r.child_run_id === "A0-run-0"), "the row names the run that failed");
});

test("W1-T19777: a further failed try leaves the report open, and the first start that holds closes it", async () => {
  const run = await fleet({ ticks: 16, outcome: (nth) => (nth <= 11 ? "fails" : "holds") });
  assert.deepEqual(run.events.map((e) => e.what), ["open", "close"], JSON.stringify(run.events));
  const [open] = run.events;
  const failedAfterOpen = run.tries.slice(0, 11).filter((t) => t.tick > open!.tick);
  assert.ok(failedAfterOpen.length >= 2, "tries failed while the report was open");
  assert.equal(run.cleared.find((tick) => tick > open!.tick), run.tries[11]!.tick, "the start that held closes it, in its own tick");
  // The two other readers of the same rows agree: no failed run is a start after the one the report names.
  const failed = run.rows.filter((r) => r.step === "daemon.spawn_infra_blocked");
  assert.equal(failed.length, 11);
  const before = run.rows.slice(0, run.rows.indexOf(failed.at(-1)!) + 1);
  assert.equal(newestQueueDispatchStartAfter(before, iso(T0)), undefined, "the garden does not resolve the report on a failed try");
  assert.equal(heldDispatchRunStarts(before).length, 11, "only the eleven older starts held");
  assert.ok(newestQueueDispatchStartAfter(run.rows, iso(T0)) !== undefined, "and it does once a start held");
});

test("W1-T19777: a daemon that restarts among failed tries opens no second report", async () => {
  const failedRun = (n: number): Row[] => [
    { ts: iso(T0 + n * MIN), run_id: `f-${n}`, task_id: "A0", step: "run.start" },
    { ts: iso(T0 + n * MIN), run_id: "daemon-old", task: "A0", step: "daemon.spawn_infra_blocked", child_run_id: `f-${n}` },
  ];
  const fx = writeLedger([...HISTORY, ...failedRun(1),
    { ts: iso(T0 + 25 * MIN), run_id: "daemon-old", task_id: "daemon", step: "dispatch.no_start.escalated", issue_url: "https://github.com/o/r/issues/1", delivered: true, last_start_at: iso(T0) },
    ...failedRun(30)]);
  try {
    const touched: string[] = [];
    const issues: IssueGateway = { create: () => { touched.push("open"); return "x"; }, closeWithComment: () => { touched.push("close"); } };
    await escalateNoTaskStarted({ ticksWithoutStart: 2, sinceLastStartMs: 40 * MIN, lastStartAt: iso(T0), boundMs: 20 * MIN, source: "pick-gap-p90",
      samples: 10, freeLanes: 1, dispatchable: 6, endStep: null, failedStarts: 2 }, { owner: "o", repo: "r", ledgerPath: fx.path, runId: "daemon-new", issues });
    assert.deepEqual(touched, []);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("W1-T19777: one failed try between good starts opens no report", async () => {
  const alternating = await fleet({ ticks: 14, outcome: (nth) => (nth % 2 === 0 ? "fails" : "holds") });
  assert.deepEqual(alternating.events, []);
  // Two lanes at once: the one that works proves the program starts.
  const beside = await fleet({ ticks: 8, laneCount: 2, outcome: (_nth, id) => (id === "A0" ? "fails" : "holds") });
  assert.ok(beside.steps.some((r) => r.step === "daemon.spawn_infra_blocked"), "a lane did fail");
  assert.ok(!beside.events.some((e) => e.tick <= Math.max(...beside.tries.filter((t) => t.id !== "A0").map((t) => t.tick))), "nothing is reported beside working lanes");
});

test("W1-T19777: a managed repository's job that can't start its worker program is no task start either", async () => {
  const failing = await fleet({ ticks: 14, job: true, outcome: () => "fails" });
  assert.deepEqual(failing.events.map((e) => e.what), ["open"], JSON.stringify(failing.events));
  const held = await fleet({ ticks: 14, job: true, outcome: () => "holds" });
  assert.deepEqual(held.events, []);
});

test("W1-T19777: invariant:a-start-that-holds-counts-at-once — an ordinary start ends the wait when it begins, as before", async () => {
  // Every try ends in a refused read of GitHub, so none comes back: each still counted when it began, and none is reported.
  const refused = await fleet({ ticks: 14, outcome: () => "refused" });
  assert.ok(refused.tries.length >= 10);
  assert.deepEqual(refused.events, []);
  const good = await fleet({ ticks: 6, outcome: () => "holds" });
  assert.deepEqual(good.events, []);
});
