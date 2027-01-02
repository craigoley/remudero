// The daemon read which held tasks the ledger had released once per tick. A lane refill makes nearly every start (10,909 of 10,966
// selections from 2026-12-31 to 2027-01-02) and it reused that read, and the first tick after a start could take it before the ops
// catalog had loaded. So a corrected build waited in its ordinary place, and its release row was written at a later restart.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runDaemon, type DaemonDeps, type OpsTaskDispatchRead } from "#src/lib/daemon.js";
import { loadPlanFromYaml, type Plan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import type { IndependentBlockRelease } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Row = { step: string } & Record<string, unknown>;
const RELEASED = "dispatch.independent_block_released";
const T0 = Date.parse("2027-01-01T21:00:00.000Z");
const HOUR = 3_600_000;

const plan = (...ids: string[]): Plan => loadPlanFromYaml(JSON.stringify(ids.map((id) => ({ id, title: id, repo: "remudero", type: "implement",
  verify: "auto", origin: "architect", status: "queued", files: [`src/${id}.ts`], acceptance: [{ claim: id, proof: `unit test: ${id}` }] }))), "release fixture");
const release = (blockingRunId: string, evidence: IndependentBlockRelease["evidence"]): IndependentBlockRelease =>
  ({ blockingRunId, blockedAt: new Date(T0).toISOString(), latchCount: 1, backoffMs: 0, receiptRecorded: false, evidence });
const releaseRows = (rows: Row[]) => rows.filter((row) => row.step === RELEASED).map((row) => row.blocking_run_id);

test("a build released while other lanes run starts at the next free lane, ahead of new work", async () => {
  const ids = ["A", "B", "C", "D", "E"];
  const releases = new Map<string, IndependentBlockRelease>();
  const rows: Row[] = [];
  const started: string[] = [];
  const finish = new Map<string, (result: RunResult) => void>();
  const wakes: Array<() => void> = [];
  let stopping = false;
  const run = runDaemon(plan(...ids), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkFreshness: () => ({ stale: false }),
    isIndependentFailureBlocked: (id: string) => id === "E" && !releases.has("E"),
    independentBlockReleases: () => releases,
    checkStop: () => (stopping ? "test done" : undefined),
    log: (step: string, extra?: Record<string, unknown>) => void rows.push({ step, ...extra }),
    runOne: (id: string) => { started.push(id); return new Promise<RunResult>((resolve) => finish.set(id, resolve)); },
    sleep: () => new Promise<void>((resolve) => { wakes.push(resolve); }),
  } as unknown as DaemonDeps, { laneCount: 2, max: ids.length });
  const settle = (id: string) => finish.get(id)?.({ taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 });
  for (let i = 0; i < 40 && started.length < 2; i++) await flush();
  assert.deepEqual(started, ["A", "B"]);

  releases.set("E", release("E-1", "scope_granted"));
  settle("B");
  for (let i = 0; i < 40 && started.length < 3; i++) await flush();
  const third = started[2];
  const written = releaseRows(rows);

  stopping = true;
  for (let i = 0; i < 40; i++) {
    for (const id of started) settle(id);
    for (const wake of wakes.splice(0)) wake();
    await flush();
  }
  await run;
  assert.equal(third, "E", "the refill reads the release itself, while A still holds its lane and the tick has not ended");
  assert.deepEqual(written, ["E-1"], "the release row is written by the selection that saw it");
  assert.deepEqual(releaseRows(rows), ["E-1"], "and once only");
});

test("a release that only the ops catalog's own read shows is used by the tick that loaded the catalog", async () => {
  const ops: OpsTaskDispatchRead = { outcome: "selected", publicCommit: "a".repeat(40),
    source: { outcome: "ok", plan: plan("OPS-NEW", "OPS-GRANTED"), opsCommit: "b".repeat(40), identityDigest: "c".repeat(64) } };
  // Five earlier starts waited this long for the catalog, so this one waits for it too instead of starting public work.
  const history = [100, 200, 300, 400, 500].flatMap((span, i) => ["dispatch.ops_catalog_held", "dispatch.ops_catalog_hold_cleared"].map((step, end) =>
    JSON.stringify({ step, ts: new Date(T0 - 6_000 + i * 1_000 + end * span).toISOString(), run_id: `boot-${i}`, outcome: "source_pending" })));
  const rows: Row[] = [];
  const started: string[] = [];
  let reads = 0;
  let readOps = false;
  let sleeps = 0;
  await runDaemon(plan("PUBLIC"), {
    ...hostIndependentDaemonDeps(),
    targetRepo: "remudero",
    now: () => new Date(T0 + sleeps * 500),
    refreshMerged: () => () => false,
    // The daemon command publishes the projection of the plan it was asked about, so the releases it can name are that plan's.
    refreshMergedAsync: async (current?: Plan) => { reads++; readOps = current?.byId.has("OPS-GRANTED") === true; return () => false; },
    readOpsTaskDispatch: () => (reads > 0 ? ops : { outcome: "unavailable", reason: "source_pending" }),
    readLedgerLines: () => history,
    independentBlockReleases: () => (readOps ? new Map([["OPS-GRANTED", release("granted-1", "scope_granted")]]) : new Map()),
    checkStop: () => (sleeps >= 5 ? "test done" : undefined),
    sleep: async () => { sleeps++; await flush(); },
    log: (step: string, extra?: Record<string, unknown>) => void rows.push({ step, ...extra }),
    runOne: async (id: string) => { started.push(id); return { taskId: id, runId: id, merged: true, verdict: "merged", costUsd: 0 }; },
  } as unknown as DaemonDeps, { laneCount: 1, max: 1 });
  assert.deepEqual(started, ["OPS-GRANTED"]);
  assert.deepEqual(releaseRows(rows), ["granted-1"]);
});

/** The hours at which one task starts in a daemon that stays up, when the ledger releases run `names` from hour 2 on. */
async function startsAfter(evidence: IndependentBlockRelease["evidence"], names: (lastRun: string) => string): Promise<number[]> {
  const starts: number[] = [];
  let hours = 0;
  let lastRun = "";
  const released = () => starts.length === 1 && hours >= 2;
  await runDaemon(plan("A"), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    now: () => new Date(T0 + hours * HOUR),
    isIndependentFailureBlocked: () => starts.length > 0 && !released(),
    independentBlockReleases: () => new Map(released() ? [["A", release(names(lastRun), evidence)]] : []),
    checkStop: () => (hours >= 6 ? "test done" : undefined),
    sleep: async () => { hours += 1; await flush(); },
    log: () => {},
    runOne: async () => {
      starts.push(hours);
      lastRun = `A-${1798843000000 + starts.length}`;
      return { taskId: "A", runId: lastRun, merged: false, verdict: "failed", costUsd: 0 };
    },
  } as unknown as DaemonDeps, { laneCount: 1, max: 20 });
  return starts;
}

test("a changed record or a later merge frees the failed task in the daemon that held it, without a restart", async () => {
  for (const evidence of ["contract_revised", "main_moved", "waited_alone", "scope_granted", "proof_corrected"] as const) {
    assert.deepEqual(await startsAfter(evidence, (lastRun) => lastRun), [0, 2], evidence);
    assert.deepEqual(await startsAfter(evidence, () => "A-another-run"), [0], `${evidence}: a release of another run frees nothing`);
  }
});
