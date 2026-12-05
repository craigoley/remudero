// On 2026-12-05 every core boot's heap floor still rose about 0.3 GiB/h, in memory the sampling profiler attributes to
// `(V8 API)`: native code allocated it, and a sampling profile never names what retains an object. The operator allowed
// one snapshot, taken as the daemon leaves through its freshness exit, after the drain, and asked for by a marker file.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";

import { runDaemon } from "#src/lib/daemon.js";
import {
  DAEMON_HEAP_SNAPSHOT_FAILED_STEP, DAEMON_HEAP_SNAPSHOT_STEP, HEAP_SNAPSHOT_DIR, HEAP_SNAPSHOT_REQUEST_FILE, takeRequestedHeapSnapshot,
} from "#src/lib/daemon-heap-snapshot.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const scratch: string[] = [];
const tmp = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}heap-snapshot-${label}-`));
  scratch.push(dir);
  return dir;
};
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

type Row = { step: string } & Record<string, unknown>;

test("heap snapshot criterion 1: a requested snapshot is written once, the request is consumed, and no request writes nothing", () => {
  const stateDir = tmp("real");
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  assert.equal(takeRequestedHeapSnapshot({ stateDir, log }), undefined, "no marker: nothing is written");
  assert.equal(rows.length, 0, "and nothing is logged");
  writeFileSync(join(stateDir, HEAP_SNAPSHOT_REQUEST_FILE), "");
  const path = takeRequestedHeapSnapshot({ stateDir, log });
  assert.ok(path !== undefined && existsSync(path), "the real V8 writer wrote a snapshot");
  assert.equal(existsSync(join(stateDir, HEAP_SNAPSHOT_REQUEST_FILE)), false, "the request is consumed");
  assert.deepEqual(readdirSync(stateDir).sort(), [HEAP_SNAPSHOT_DIR], "no claimed marker is left behind");
  const written = rows.find((r) => r.step === DAEMON_HEAP_SNAPSHOT_STEP);
  assert.equal(written?.path, path);
  assert.ok(typeof written?.bytes === "number" && written.bytes > 0, JSON.stringify(written));
  assert.equal(takeRequestedHeapSnapshot({ stateDir, log }), undefined, "one request is one snapshot");
  assert.equal(readdirSync(join(stateDir, HEAP_SNAPSHOT_DIR)).length, 1);
});

test("heap snapshot criterion 2: a failed claim or write is a failed row, never a throw, and the request stays consumed", () => {
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown>) => { rows.push({ step, ...extra }); };
  const stateDir = tmp("fail");
  writeFileSync(join(stateDir, HEAP_SNAPSHOT_REQUEST_FILE), "");
  const path = takeRequestedHeapSnapshot({ stateDir, log, write: () => { throw new Error("disk full"); } });
  assert.equal(path, undefined);
  assert.equal(existsSync(join(stateDir, HEAP_SNAPSHOT_REQUEST_FILE)), false, "a failed write does not retry next exit");
  assert.deepEqual(rows.map((r) => [r.step, r.stage, r.reason]), [[DAEMON_HEAP_SNAPSHOT_FAILED_STEP, "write", "disk full"]]);
  rows.length = 0;
  const notADir = join(tmp("claim"), "file");
  writeFileSync(notADir, "");
  assert.equal(takeRequestedHeapSnapshot({ stateDir: notADir, log }), undefined);
  assert.deepEqual(rows.map((r) => [r.step, r.stage]), [[DAEMON_HEAP_SNAPSHOT_FAILED_STEP, "claim"]], "a claim that is not ENOENT is reported");
});

test("heap snapshot criterion 3: the freshness exit asks for the snapshot after the drain and before the exit rows", async () => {
  const root = tmp("daemon");
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/A.ts]\n");
  const rows: string[] = [];
  let now = Date.now();
  let sleeps = 0;
  let armed: { origin: string; requestedAt: string } | undefined;
  const summary = await runDaemon(loadPlan(plan), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => id === "A",
    checkStop: () => sleeps > 20 ? "cleanup" : undefined,
    checkFreshness: () => ({ stale: false }),
    consumeRestartRequest: () => { const r = armed ?? null; armed = undefined; return r; },
    takeRequestedHeapSnapshot: () => { rows.push("snapshot"); },
    now: () => new Date(now),
    sleep: async () => { sleeps++; now += 60_000; if (sleeps === 2) armed = { origin: "operator", requestedAt: new Date(now).toISOString() }; await delay(1); },
    runOne: async (id): Promise<RunResult> => ({ taskId: id, runId: id, merged: false, verdict: "no_pr", costUsd: 0 }),
    log: (step) => { rows.push(step); },
  }, { pollIntervalMs: 5 });
  assert.equal(summary.stopReason, "stale", JSON.stringify(summary));
  assert.equal(rows.filter((r) => r === "snapshot").length, 1, "asked for once");
  assert.ok(rows.indexOf("snapshot") < rows.indexOf("daemon.freshness_exit"), rows.join(","));
});
