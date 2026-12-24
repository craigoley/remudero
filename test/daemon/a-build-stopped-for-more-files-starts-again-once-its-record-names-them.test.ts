/**
 * W1-T18537: on 2026-12-23 a product's build stopped because its record left out files it needed. The record was corrected
 * minutes later, and the task stayed blocked: the stop had not saved which record it saw, so only an unrelated merge could
 * release it. The rows are shaped as the build's `scope_needed` verdict and the daemon write them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { buildLedgerIndex, deriveStatus, independentFailureLatch } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const TASK = "W1-T990715";
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const MINUTE = 60_000;
const at = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();
const ASKED = ["app/about/page.tsx", "lib/preview.ts"];

/** One run that stopped for more files, and the block the daemon writes for it. Without `revision` it is a row from before. */
function stoppedRun(run: string, opts: { offsetMs?: number; revision?: string; paths?: unknown; reason?: string } = {}): Record<string, unknown>[] {
  const { offsetMs = 0, revision, reason = "scope_needed" } = opts;
  return [
    { ts: at(offsetMs - 2000), task_id: TASK, run_id: run, step: "run.start" },
    { ts: at(offsetMs - 1000), task_id: TASK, run_id: run, step: "verdict", verdict: "no_pr", reason, paths: "paths" in opts ? opts.paths : ASKED,
      ...(revision === undefined ? {} : { pre_dispatch_contract_revision: revision }) },
    { ts: at(offsetMs), task_id: TASK, task: TASK, run_id: run, step: "dispatch.blocked_independent", verdict: "no_pr" },
  ];
}
function latch(rows: Record<string, unknown>[], files: readonly string[] | undefined, revision = "revision-2", nowOffsetMs = MINUTE) {
  const answers = [undefined, buildLedgerIndex(rows)].map((index) =>
    independentFailureLatch(rows, TASK, index, T0 + nowOffsetMs, undefined, revision, files));
  assert.deepEqual(answers[0], answers[1], "the index changes no answer");
  return answers[0]!;
}

test("a stop for more files is over at once when the record names them, also for a stop that saved no record version", () => {
  for (const revision of [undefined, "revision-1"]) {
    const { blocked, release } = latch(stoppedRun("r1", { revision }), ["app/page.tsx", ...ASKED]);
    assert.equal(blocked, false);
    assert.equal(release?.evidence, "scope_granted");
    assert.equal(release?.blockingRunId, "r1");
    assert.equal(release?.backoffMs, 0);
  }
  assert.equal(latch(stoppedRun("r1"), ["app/", "lib"]).release?.evidence, "scope_granted", "a declared folder holds its files");
});

test("a stop for more files stays while the record does not name every one of them", () => {
  assert.equal(latch(stoppedRun("r1"), ["app/page.tsx"]).blocked, true);
  assert.equal(latch(stoppedRun("r1"), ["app/page.tsx", ASKED[0]!]).blocked, true, "one of two is not enough");
  assert.equal(latch(stoppedRun("r1"), ["app/about/page.ts", "lib/preview"]).blocked, true, "a name is not a prefix of another");
  assert.equal(latch(stoppedRun("r1"), undefined).blocked, true);
  for (const paths of [undefined, [], [7]]) assert.equal(latch(stoppedRun("r1", { paths }), ASKED).blocked, true, JSON.stringify(paths));
});

test("a stop that already saw this version of the record does not start again", () => {
  assert.equal(latch(stoppedRun("r1", { revision: "revision-2" }), ASKED).blocked, true);
});

test("another stop with no pull request keeps its wait", () => {
  assert.equal(latch(stoppedRun("r1", { reason: "no_commit" }), ASKED).blocked, true);
});

const planWith = (files: string[]) => loadPlanFromYaml(JSON.stringify([{
  id: TASK, title: "Show a preview picture", repo: "remudero", type: "implement", verify: "auto", origin: "architect", status: "queued",
  files, acceptance: [{ claim: "Shows it", proof: "unit test: shows it" }],
}]), "more-files fixture");

test("the task's status reads the files from its own record", () => {
  const rows = stoppedRun("r1");
  const status = (files: string[]) => deriveStatus(planWith(files).tasks[0]!, {
    readLedger: () => rows, ledgerPath: "/nonexistent/ledger.ndjson", now: () => T0 + MINUTE,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
  } as unknown as Parameters<typeof deriveStatus>[1]);
  assert.equal(status(["app/page.tsx"]).independentFailureBlocked, true);
  const granted = status(["app/page.tsx", ...ASKED]);
  assert.notEqual(granted.independentFailureBlocked, true);
  assert.equal(granted.independentBlockRelease?.evidence, "scope_granted");
});

test("a daemon that stays up starts the build again once the record names the files", async () => {
  const ledger: Record<string, unknown>[] = [];
  const starts: number[] = [];
  let polled = 0;
  let files = ["app/page.tsx"];
  const now = () => T0 + polled * MINUTE;
  const read = () => independentFailureLatch(ledger, TASK, undefined, now(), undefined, files.join(), files);
  await runDaemon(planWith(files), {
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
      const runId = `r${starts.length}`;
      ledger.push({ ts: at(polled * MINUTE), task_id: TASK, run_id: runId, step: "run.start" },
        { ts: at(polled * MINUTE), task_id: TASK, run_id: runId, step: "verdict", verdict: "no_pr", reason: "scope_needed", paths: ASKED,
          pre_dispatch_contract_revision: files.join() });
      return { taskId: TASK, runId, merged: false, verdict: "no_pr", costUsd: 0 };
    },
    checkStop: () => (polled >= 10 ? "test done" : undefined),
    sleep: async () => { if (++polled === 4) files = [...files, ...ASKED]; await drainMicrotasks(); },
  } as unknown as DaemonDeps, { laneCount: 1, max: 20 });
  assert.deepEqual(starts, [0, 4], "again as soon as the record names them, and only once for that record");
});
