import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { REFUSED_HEAD_KEPT_STEP, refusedHeadKeptRow } from "#src/lib/refused-build-head.js";
import { buildLedgerIndex, deriveStatus, independentFailureLatch } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const TASK = "W1-T990185";
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const MINUTE = 60_000;
const HEAD = "a".repeat(40);
const REFUSED = "grep: old in docs/note.md";
const RUN = `${TASK}-1798143156403`;
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();
const planWith = (guard = false) => loadPlanFromYaml(JSON.stringify([{
  id: TASK, title: "Write the note", repo: "remudero", type: "implement", verify: "auto", origin: "architect", status: "queued",
  files: ["docs/note.md"], acceptance: [{ claim: "Says it", proof: REFUSED, ...(guard ? { kind: "guard" } : {}) }],
}]), "refused guard fixture");
const taskWith = (guard = false) => planWith(guard).tasks[0]!;

function refusedRun(run = RUN, record = taskWith(), offsetMs = 0): Record<string, unknown>[] {
  const branch = `run-${run}`;
  const row = (backMs: number, extra: Record<string, unknown>) => ({ ts: at(offsetMs - backMs), task_id: TASK, run_id: run, ...extra });
  return [
    row(4000, { step: "run.start" }),
    row(3000, { step: "pr.open_refused", refusal_class: "stale-proof", proof: REFUSED, branch, head_sha: HEAD }),
    row(2000, { step: REFUSED_HEAD_KEPT_STEP, ...refusedHeadKeptRow(TASK, record, branch, HEAD) }),
    row(1000, { step: "verdict", verdict: "failed", stage: "pr_open.refused", branch, head_sha: HEAD, pre_dispatch_contract_revision: "revision-1" }),
    row(0, { task: TASK, step: "dispatch.blocked_independent", verdict: "failed" }),
  ];
}

function latch(rows: Record<string, unknown>[], record = taskWith(true), now = T0 + MINUTE) {
  const answers = [undefined, buildLedgerIndex(rows)].map((index) =>
    independentFailureLatch(rows, TASK, index, now, undefined, "revision-2", record.files, record));
  assert.deepEqual(answers[0], answers[1], "the index changes no answer");
  return answers[0]!;
}

test("W1-T20185 a guard on the refused proof frees the finished build", async () => {
  const rows = refusedRun();
  assert.equal(latch(rows).blocked, false);
  assert.deepEqual(latch(rows).release, {
    blockingRunId: RUN, blockedAt: at(0), latchCount: 1, backoffMs: 0, receiptRecorded: false, evidence: "proof_corrected",
  });
  const status = deriveStatus(taskWith(true), {
    readLedger: () => rows, ledgerPath: "/nonexistent/ledger.ndjson", now: () => T0 + MINUTE,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
  } as unknown as Parameters<typeof deriveStatus>[1]);
  assert.equal(status.independentBlockRelease?.evidence, "proof_corrected");

  const ledger: Record<string, unknown>[] = [];
  const starts: number[] = [];
  let polled = 0;
  let record = taskWith();
  const read = () => latch(ledger, record, T0 + polled * MINUTE);
  await runDaemon(planWith(), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    now: () => new Date(T0 + polled * MINUTE),
    isIndependentFailureBlocked: () => read().blocked,
    independentBlockReleases: () => {
      const { release } = read();
      return new Map(release ? [[TASK, release]] : []);
    },
    log: (step: string, extra?: Record<string, unknown>) => void ledger.push({ ts: at(polled * MINUTE), step, ...extra }),
    runOne: async () => {
      starts.push(polled);
      const runId = `${TASK}-${1798143156403 + starts.length}`;
      ledger.push(...refusedRun(runId, record, polled * MINUTE).filter((row) => row.step !== "dispatch.blocked_independent"));
      return { taskId: TASK, runId, merged: false, verdict: "failed", costUsd: 0 };
    },
    checkStop: () => (polled >= 10 ? "test done" : undefined),
    sleep: async () => { if (++polled === 4) record = taskWith(true); await drainMicrotasks(); },
  } as unknown as DaemonDeps, { laneCount: 1, max: 20 });
  assert.deepEqual(starts, [0, 4], "the running daemon retries immediately and only once for the corrected record");
});

test("W1-T20185 a guard that was there before the refusal keeps the wait", () => {
  const answer = latch(refusedRun(RUN, taskWith(true)));
  assert.equal(answer.blocked, true);
  assert.equal(answer.retryAtMs, T0 + 60 * MINUTE);
  assert.equal(answer.release, undefined);
});
