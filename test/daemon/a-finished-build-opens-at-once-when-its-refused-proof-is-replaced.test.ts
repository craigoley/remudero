/**
 * W1-T18774: on 2026-12-24 a finished build could not open because of one proof in its record. The harness replaced that
 * proof 12 minutes later, and the build still waited: a failed run waits at least an hour, and the daemon's own list held
 * the task until its next restart. The rows are shaped as the refused open and the daemon write them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { REFUSED_HEAD_KEPT_STEP, refusedHeadKeptRow } from "#src/lib/refused-build-head.js";
import { buildLedgerIndex, deriveStatus, independentFailureLatch } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const TASK = "W1-T990774";
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const MINUTE = 60_000;
const HEAD = "a".repeat(40);
const REFUSED = "grep: old in docs/note.md";
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();

const planWith = (proof: string, claim = "Says it", other = "grep: other in docs/note.md") => loadPlanFromYaml(JSON.stringify([{
  id: TASK, title: "Write the note", repo: "remudero", type: "implement", verify: "auto", origin: "architect", status: "queued",
  files: ["docs/note.md"], acceptance: [{ claim, proof }, { claim: "Says more", proof: other }],
}]), "refused-proof fixture");
const taskWith = (...args: Parameters<typeof planWith>) => planWith(...args).tasks[0]!;

/** One run whose finished build was refused at open, and the block the daemon writes for it. */
function refusedRun(run: string, opts: { offsetMs?: number; refusal?: Record<string, unknown>; kept?: boolean } = {}): Record<string, unknown>[] {
  const { offsetMs = 0, refusal = { proof: REFUSED }, kept = true } = opts;
  const branch = `run-${run}`;
  const row = (backMs: number, extra: Record<string, unknown>) => ({ ts: at(offsetMs - backMs), task_id: TASK, run_id: run, ...extra });
  return [
    row(4000, { step: "run.start" }),
    row(3000, { step: "pr.open_refused", refusal_class: "stale-proof", branch, head_sha: HEAD, ...refusal }),
    ...(kept ? [row(2000, { step: REFUSED_HEAD_KEPT_STEP, ...refusedHeadKeptRow(TASK, taskWith(REFUSED), branch, HEAD) })] : []),
    row(1000, { step: "verdict", verdict: "failed", stage: "pr_open.refused", branch, head_sha: HEAD, pre_dispatch_contract_revision: "revision-1" }),
    row(0, { task: TASK, step: "dispatch.blocked_independent", verdict: "failed" }),
  ];
}
const RUN = `${TASK}-1798143156403`;
function latch(rows: Record<string, unknown>[], record: ReturnType<typeof taskWith>, nowOffsetMs = MINUTE) {
  const answers = [undefined, buildLedgerIndex(rows)].map((index) =>
    independentFailureLatch(rows, TASK, index, T0 + nowOffsetMs, undefined, "revision-2", record.files, record));
  assert.deepEqual(answers[0], answers[1], "the index changes no answer");
  return answers[0]!;
}

test("W1-T18774 criterion 1: a finished build is offered again at once when its record replaced the refused proof", () => {
  const { blocked, release } = latch(refusedRun(RUN), taskWith("grep: new in docs/note.md"));
  assert.equal(blocked, false);
  assert.deepEqual(release, { blockingRunId: RUN, blockedAt: at(0), latchCount: 1, backoffMs: 0, receiptRecorded: false, evidence: "proof_corrected" });
  const status = deriveStatus(taskWith("grep: new in docs/note.md"), {
    readLedger: () => refusedRun(RUN), ledgerPath: "/nonexistent/ledger.ndjson", now: () => T0 + MINUTE,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
  } as unknown as Parameters<typeof deriveStatus>[1]);
  assert.equal(status.independentBlockRelease?.evidence, "proof_corrected", "the status reads the proofs from the task's own record");
});

test("W1-T18774 criterion 2: a daemon that stays up opens the build again once per corrected record", async () => {
  const ledger: Record<string, unknown>[] = [];
  const starts: number[] = [];
  let polled = 0;
  let record = taskWith(REFUSED);
  const now = () => T0 + polled * MINUTE;
  const read = () => independentFailureLatch(ledger, TASK, undefined, now(), undefined, JSON.stringify(record.acceptance), record.files, record);
  await runDaemon(planWith(REFUSED), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    now: () => new Date(now()),
    isIndependentFailureBlocked: () => read().blocked,
    independentBlockReleases: () => {
      const { release } = read();
      return new Map(release ? [[TASK, release]] : []);
    },
    log: (step: string, extra?: Record<string, unknown>) => void ledger.push({ ts: at(polled * MINUTE), step, ...extra }),
    runOne: async () => {
      starts.push(polled);
      const runId = `${TASK}-${1798143156403 + starts.length}`;
      const proof = record.acceptance![0]!.proof;
      const [start, refused, , verdict] = refusedRun(runId, { offsetMs: polled * MINUTE, refusal: { proof } });
      ledger.push(start!, refused!, { ts: at(polled * MINUTE), run_id: runId, step: REFUSED_HEAD_KEPT_STEP,
        ...refusedHeadKeptRow(TASK, record, `run-${runId}`, HEAD) }, verdict!);
      return { taskId: TASK, runId, merged: false, verdict: "failed", costUsd: 0 };
    },
    checkStop: () => (polled >= 10 ? "test done" : undefined),
    sleep: async () => { if (++polled === 4) record = taskWith("grep: new in docs/note.md"); await drainMicrotasks(); },
  } as unknown as DaemonDeps, { laneCount: 1, max: 20 });
  assert.deepEqual(starts, [0, 4], "again as soon as the proof is replaced, and only once for that record");
});

test("W1-T18774 criterion 3: invariant: a record that does not answer the refusal keeps the wait", () => {
  const corrected = taskWith("grep: new in docs/note.md");
  const waits = (rows: Record<string, unknown>[], record = corrected, why = "") => {
    const answer = latch(rows, record);
    assert.equal(answer.blocked, true, why);
    assert.equal(answer.retryAtMs, T0 + 60 * MINUTE, why);
  };
  waits(refusedRun(RUN), taskWith(REFUSED), "nothing changed");
  waits(refusedRun(RUN), taskWith(REFUSED, "Says it", "grep: another in docs/note.md"), "another proof changed, the refused one stands");
  waits(refusedRun(RUN), taskWith("grep: new in docs/note.md", "Says something else"), "a changed claim needs a new build");
  waits(refusedRun(RUN, { refusal: {} }), corrected, "the refusal names no proof");
  waits(refusedRun(RUN, { kept: false }), corrected, "no finished build was kept");
  waits(refusedRun(RUN).map((row) => row.step === REFUSED_HEAD_KEPT_STEP ? { ...row, head_sha: "b".repeat(40) } : row), corrected, "another build was kept");
  waits(refusedRun(RUN).filter((row) => row.step !== "pr.open_refused"), corrected, "the run failed for another reason");
});
