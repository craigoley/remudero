/**
 * W1-T16313 — A TASK START CLOSES EVERY NO-START PAGE THE LEDGER STILL HOLDS OPEN, INCLUDING ONE PAGED BEFORE A RESTART.
 *
 * The ledger decides which pages are open, never process memory. The daemon runs for real (only the worker, the clock and
 * the in-memory ledger reader are faked); the catalogue entries run for real against a scratch ledger and a fake gateway.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test } from "node:test";

import { runDaemon, type DaemonDeps, type NoTaskStartedClearedInfo, type NoTaskStartedInfo } from "#src/lib/daemon.js";
import { escalateNoTaskStarted, escalateNoTaskStartedCleared, openNoStartPages } from "#src/lib/escalation-catalogue.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const T0 = Date.parse("2026-11-24T00:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
type Row = Record<string, unknown>;
const U1 = "https://github.com/o/r/issues/101";
const U2 = "https://github.com/o/r/issues/102";

const escalated = (url: string | null, at: number): Row =>
  ({ ts: iso(at), run_id: "daemon-old", task_id: "daemon", step: "dispatch.no_start.escalated", issue_url: url, delivered: url !== null });
const cleared = (url: string, at: number, delivered: boolean): Row =>
  ({ ts: iso(at), run_id: "daemon-old", task_id: "X", step: "dispatch.no_start.cleared", issue_url: url, delivered });
const started = (id: string, at: number, extra: Row = {}): Row[] => [
  { ts: iso(at), run_id: `${id}-run`, task_id: id, step: "run.start", ...extra },
  { ts: iso(at), run_id: `${id}-run`, task_id: id, step: "dispatch.claim", outcome: "created", proceed: true },
];

function scratch(seed: Row[]) {
  const fx = writeLedger(seed);
  return {
    path: fx.path,
    rows: () => readFileSync(fx.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row),
    append: (...rows: Row[]) => fx.append(rows),
    cleanup: () => rmSync(fx.dir, { recursive: true, force: true }),
  };
}
const clearedRows = (rows: Row[]) => rows.filter((r) => r.step === "dispatch.no_start.cleared");

/** A gateway that records every call in order; `failUrls` throw on close. */
function gateway(failUrls: ReadonlySet<string> = new Set()) {
  const events: string[] = [];
  const created: string[] = [];
  const closed: Array<{ url: string; comment: string }> = [];
  const issues: IssueGateway = {
    create: (title) => { created.push(title); events.push("create"); return `https://github.com/o/r/issues/${200 + created.length}`; },
    closeWithComment: (url, comment) => {
      events.push(`close ${url}`);
      if (failUrls.has(url)) throw new Error("gh: 502 bad gateway");
      closed.push({ url, comment });
    },
  };
  return { issues, events, created, closed };
}

function task(id: string): Task {
  return { id, title: id, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low",
    status: "queued", attempts: 0, files: [`src/${id}.ts`] } as unknown as Task;
}

/** One real daemon run that starts task A1 once, with the REAL cleared hook over a scratch ledger. */
async function startOneTask(fx: ReturnType<typeof scratch>, gw: ReturnType<typeof gateway>) {
  const done = new Set<string>();
  const pending: Array<Promise<void>> = [];
  let ticks = 0;
  const deps = {
    ...hostIndependentDaemonDeps(),
    sleep: async () => {},
    refreshMerged: () => (id: string) => done.has(id),
    checkFreshness: () => ({ stale: false }),
    checkStop: () => (ticks > 3 ? "test tick cap" : undefined),
    readLedgerLines: () => [] as string[],
    log: (step: string) => { if (step === "daemon.tick") ticks++; },
    runOne: async (id: string): Promise<RunResult> => {
      done.add(id);
      return { taskId: id, runId: `${id}-run`, merged: true, verdict: "merged", costUsd: 0 } as RunResult;
    },
    onNoTaskStarted: (_info: NoTaskStartedInfo) => { throw new Error("this fleet never pages"); },
    onNoTaskStartedCleared: (info: NoTaskStartedClearedInfo) => {
      const p = escalateNoTaskStartedCleared(info, { owner: "o", repo: "r", ledgerPath: fx.path, runId: "daemon-new", issues: gw.issues });
      pending.push(p);
      return p;
    },
  } as unknown as DaemonDeps;
  const tasks = [task("A1")];
  const plan = { tasks, byId: new Map(tasks.map((t) => [t.id, t])) } as unknown as Plan;
  await runDaemon(plan, deps, { laneCount: 1, max: 5, pollIntervalMs: 1000 });
  await Promise.all(pending);
  return pending.length;
}

test("W1-T16313 criterion 1: a task start in a new daemon run closes a page an earlier run opened and writes one delivered cleared row", async () => {
  const fx = scratch([...started("OLD", T0 - 90 * MIN), escalated(U1, T0 - 60 * MIN)]);
  try {
    const gw = gateway();
    const hookCalls = await startOneTask(fx, gw);
    assert.ok(hookCalls >= 1, "the start called the cleared hook although this process never paged");
    assert.deepEqual(gw.closed.map((c) => c.url), [U1]);
    assert.ok(gw.closed[0]!.comment.includes("A1 started"), "the comment names the task that started");
    const rows = clearedRows(fx.rows());
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.issue_url, U1);
    assert.equal(rows[0]!.delivered, true);
    assert.equal(rows[0]!.task_id, "A1");
  } finally { fx.cleanup(); }
});

test("W1-T16313 criterion 2: escalateNoTaskStartedCleared closes every open page, once per URL, and retries a close that failed", async () => {
  const fx = scratch([escalated(U1, T0 - 60 * MIN), escalated(U2, T0 - 30 * MIN)]);
  try {
    assert.deepEqual(openNoStartPages(fx.rows()), [U1, U2]);
    const info: NoTaskStartedClearedInfo = { taskId: "A1", sinceLastStartMs: 5 * MIN };
    const bad = gateway(new Set([U1]));
    const ctx = (gw: ReturnType<typeof gateway>) => ({ owner: "o", repo: "r", ledgerPath: fx.path, runId: "daemon-new", issues: gw.issues });
    await escalateNoTaskStartedCleared(info, ctx(bad));
    assert.deepEqual(bad.closed.map((c) => c.url), [U2], "the failing close did not stop the other page closing");
    assert.deepEqual(clearedRows(fx.rows()).map((r) => [r.issue_url, r.delivered]), [[U1, false], [U2, true]]);
    assert.equal(clearedRows(fx.rows())[0]!.failure, "gh: 502 bad gateway");

    const good = gateway();
    await escalateNoTaskStartedCleared(info, ctx(good));
    assert.deepEqual(good.closed.map((c) => c.url), [U1], "the next call closes only the page whose close failed");
    assert.deepEqual(clearedRows(fx.rows()).map((r) => [r.issue_url, r.delivered]), [[U1, false], [U2, true], [U1, true]]);

    const again = gateway();
    await escalateNoTaskStartedCleared(info, ctx(again));
    assert.deepEqual(again.events, [], "a URL a delivered cleared row names is never closed again");
    assert.equal(clearedRows(fx.rows()).length, 3);
  } finally { fx.cleanup(); }
});

test("W1-T16313 criterion 3: escalateNoTaskStarted closes an open page a later queue-dispatch start followed before it opens the new issue", async () => {
  const fx = scratch([escalated(U1, T0 - 60 * MIN), ...started("SANDBOX-1", T0 - 30 * MIN, { type: "implement", repo: "remudero-sandbox" })]);
  try {
    const gw = gateway();
    const ctx = { owner: "o", repo: "r", ledgerPath: fx.path, runId: "daemon-new", issues: gw.issues };
    const info: NoTaskStartedInfo = {
      ticksWithoutStart: 2, sinceLastStartMs: 25 * MIN, lastStartAt: iso(T0), boundMs: 20 * MIN, source: "pick-gap-p90",
      samples: 10, freeLanes: 1, dispatchable: 3, endStep: "daemon.idle",
    };
    await escalateNoTaskStarted(info, ctx);
    assert.deepEqual(gw.events, [`close ${U1}`, "create"], "the old page closes first, then the new episode's issue opens");
    const after = fx.rows();
    assert.deepEqual(clearedRows(after).map((r) => [r.issue_url, r.delivered, r.task_id]), [[U1, true, "SANDBOX-1"]]);
    assert.deepEqual(openNoStartPages(after), ["https://github.com/o/r/issues/201"], "exactly one page is open");

    await escalateNoTaskStarted(info, ctx);
    assert.deepEqual(gw.events, [`close ${U1}`, "create"], "a repeat while the new page is open opens and closes nothing");
  } finally { fx.cleanup(); }
});

test("W1-T16313 criterion 4: invariant no-open-page-no-write — a task start with no open page makes no gateway call and writes no no-start row", async () => {
  const cases: Array<[string, Row[]]> = [
    ["no escalated row", started("OLD", T0 - 90 * MIN)],
    ["every escalated URL named by a delivered cleared row",
      [escalated(U1, T0 - 60 * MIN), cleared(U1, T0 - 50 * MIN, true), escalated(U2, T0 - 40 * MIN), cleared(U2, T0 - 30 * MIN, true)]],
    ["an escalated row whose delivery failed has no issue to close", [escalated(null, T0 - 60 * MIN)]],
  ];
  for (const [name, seed] of cases) {
    const fx = scratch(seed);
    try {
      const gw = gateway();
      const before = fx.rows().length;
      const hookCalls = await startOneTask(fx, gw);
      assert.ok(hookCalls >= 1, `${name}: the start reached the cleared hook`);
      assert.deepEqual(gw.events, [], `${name}: no issue-gateway call`);
      assert.equal(fx.rows().length, before, `${name}: no dispatch.no_start row written`);
    } finally { fx.cleanup(); }
  }
});
