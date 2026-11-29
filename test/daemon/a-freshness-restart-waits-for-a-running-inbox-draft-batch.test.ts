import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runDaemon, type DaemonDeps, type DaemonFreshness } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { inboxDraftBatchesInFlight, trackInboxDraftBatch } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import type { RunResult } from "#src/lib/run-result.js";

/**
 * 2026-11-28 14:44Z a draft batch spawned three Architects inside a background sweep pass; at 14:48Z a freshness
 * restart read the daemon as "idle: nothing in flight" and killed them mid-draft. A running batch is work a restart
 * interrupts, so it makes the decision busy (W1-T10054's rule) and a low-weight advance defers until it ends.
 */

const OLD_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const stale = (): DaemonFreshness => ({ stale: true, oldSha: OLD_SHA, newSha: NEW_SHA, changes: [{ sha: NEW_SHA, subject: "feat: x", files: ["src/lib/inbox.ts"] }] });
const planOf = () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}freshness-draft-batch-`));
  const f = join(dir, "tasks.yaml");
  writeFileSync(f, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/a.ts]\n");
  return loadPlan(f);
};
const okResult = (id: string): RunResult => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" }) as RunResult;

function within<T>(work: Promise<T>, ms: number): Promise<T | "timed-out"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"timed-out">((resolve) => { timer = setTimeout(() => resolve("timed-out"), ms); });
  return Promise.race([work, bound]).finally(() => clearTimeout(timer));
}

test("a freshness restart waits for a running inbox draft batch", async () => {
  const lines: Array<{ step: string; extra: Record<string, unknown> }> = [];
  let finish!: () => void;
  const batch = trackInboxDraftBatch(() => new Promise<void>((resolve) => { finish = resolve; }));
  assert.equal(inboxDraftBatchesInFlight(), 1);
  let ticks = 0;
  const daemon = runDaemon(
    planOf(),
    {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => true,
      runOne: async (id: string) => okResult(id),
      // The batch ends on the third idle wait, so the daemon defers while it drafts and restarts after.
      sleep: async () => { if (++ticks === 3) finish(); },
      log: (step: string, extra: Record<string, unknown> = {}) => lines.push({ step, extra }),
      sweep: async () => ({}),
      checkFreshness: stale,
    } as unknown as DaemonDeps,
    { freshnessMinLifetimeMs: 0, sweepWallClockBoundMs: 60_000 },
  );
  const summary = await within(daemon, 5_000);
  finish();
  await batch;
  assert.notEqual(summary, "timed-out");
  const made = lines.filter((l) => l.step === "daemon.freshness_decision").map((l) => l.extra);
  assert.equal(made[0]!.busy, true, "a running draft batch makes the decision busy");
  assert.deepEqual(made[0]!.busy_reasons, ["inbox_draft"]);
  assert.equal(made[0]!.action, "defer", "a busy daemon defers a low-weight advance");
  assert.equal(made.at(-1)!.action, "restart", "the restart follows once the batch ends");
  assert.equal(inboxDraftBatchesInFlight(), 0);
});

test("a requested restart waits for a detached inbox draft batch to settle", async () => {
  let drainStarted!: () => void;
  let finish!: () => void;
  const drained = new Promise<void>((resolve) => { drainStarted = resolve; });
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const batch = trackInboxDraftBatch(() => pending);
  let requested = false;
  let exited = false;
  const daemon = runDaemon(planOf(), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async (id) => okResult(id),
    sleep: async () => {},
    consumeRestartRequest: () => {
      if (requested) return null;
      requested = true;
      return { origin: "test", requestedAt: new Date().toISOString(), codeSha: OLD_SHA };
    },
    log: (step) => { if (step === "daemon.freshness_drain.started") drainStarted(); },
  }, { sweepWallClockBoundMs: 5_000 }).then((summary) => { exited = true; return summary; });
  try {
    assert.notEqual(await within(Promise.race([drained, daemon]), 5_000), "timed-out");
    await flush();
    assert.equal(exited, false, "the restart is held until the detached batch finishes");
  } finally {
    finish();
    await batch;
  }
  assert.equal((await daemon).stopReason, "stale");
});

test("2026-11-29: an operator stop waits for a running inbox draft batch, within its bound", async () => {
  let finish!: () => void;
  const batch = trackInboxDraftBatch(() => new Promise<void>((resolve) => { finish = resolve; }));
  let exited = false;
  let stopRead!: () => void;
  const stopSeen = new Promise<void>((resolve) => { stopRead = resolve; });
  const daemon = runDaemon(planOf(), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async (id) => okResult(id),
    sleep: async () => {},
    checkStop: () => { stopRead(); return "operator stop"; },
  }, { sweepWallClockBoundMs: 5_000 }).then((summary) => { exited = true; return summary; });
  try {
    await within(stopSeen, 5_000);
    for (let i = 0; i < 20; i++) await flush();
    assert.equal(exited, false, "the stop is held while the batch drafts");
  } finally {
    finish();
    await batch;
  }
  assert.equal((await within(daemon, 5_000) as { stopReason: string }).stopReason, "stopped", "and the daemon stops once it ends");
  assert.equal(inboxDraftBatchesInFlight(), 0);
});

test("2026-11-29: a stop whose bound passes names the draft batch it left running", async () => {
  let finish!: () => void;
  const batch = trackInboxDraftBatch(() => new Promise<void>((resolve) => { finish = resolve; }));
  const lines: Array<{ step: string; extra: Record<string, unknown> }> = [];
  try {
    const summary = await within(runDaemon(planOf(), {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => true,
      runOne: async (id: string) => okResult(id),
      sleep: async () => {},
      checkStop: () => "operator stop",
      log: (step: string, extra: Record<string, unknown> = {}) => lines.push({ step, extra }),
    } as unknown as DaemonDeps, { sweepWallClockBoundMs: 20 }), 5_000);
    assert.notEqual(summary, "timed-out", "the bound releases the stop");
    assert.equal(lines.find((l) => l.step === "daemon.stop_drain.completed")?.extra.abandoned_inbox_draft_batches, 1);
  } finally {
    finish();
    await batch;
  }
});

test("a draft batch that throws still releases the busy count", async () => {
  await assert.rejects(trackInboxDraftBatch(async () => { throw new Error("spawn failed"); }), /spawn failed/);
  assert.equal(inboxDraftBatchesInFlight(), 0);
});
