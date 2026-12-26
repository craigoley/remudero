import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import {
  buildSweepEffects,
  requeueCheckJobs,
  type OpenPrView,
  type RollupCheckEntry,
  type SweepDeps,
} from "#test/helpers/sweep-test.js";

const pr = { prNumber: 19148, prUrl: "https://github.com/craigoley/remudero/pull/19148", headSha: "head-19148" } as OpenPrView;

test("W1-T19148: repeat.sweep-check-requeue-error no longer recurs", async () => {
  const activeRollup: RollupCheckEntry[] = [
    { name: "ci-shard (1/2)", jobId: "101", workflowRunId: 900, status: "COMPLETED", conclusion: "CANCELLED" },
    { name: "ci-shard (2/2)", jobId: "102", workflowRunId: 900, status: "COMPLETED", conclusion: "CANCELLED" },
    { name: "upload", jobId: "103", workflowRunId: 900, status: "IN_PROGRESS" },
  ];
  const errors: string[] = [];
  let jobPosts = 0;
  let runPosts = 0;
  const deps = {
    ledgerPath: "/dev/null/w1-t19148",
    runId: "SWEEP-W1-T19148",
    readCiGateRollup: () => activeRollup,
    requeueCheck: () => { jobPosts++; return true; },
    rerunRunFailedJobs: () => { runPosts++; return { kind: "dispatched" as const }; },
    log: (step: string) => { if (step === "sweep.check_requeue.error") errors.push(step); },
    appendLine: () => {},
  } as unknown as SweepDeps;
  const results = await requeueCheckJobs(deps, pr, [
    { check: { name: "ci-shard (1/2)", jobId: "101" }, deferral: undefined },
    { check: { name: "ci-shard (2/2)", jobId: "102" }, deferral: undefined },
  ], activeRollup, new Set());

  assert.equal(runPosts, 0, "the grouped workflow endpoint is held while its run still has an active job");
  assert.equal(jobPosts, 0, "no fallback POST races the active workflow");
  assert.ok(results.every((result) => result.kind === "held"));
  assert.deepEqual(errors, []);
});

test("W1-T19148: a single cancelled job also waits while its run is in flight, and is sent once the run ends", async () => {
  const rollup = (status: string, conclusion?: string): RollupCheckEntry[] => [
    { name: "ci-shard (1/2)", jobId: "101", workflowRunId: 900, status: "COMPLETED", conclusion: "CANCELLED" },
    { name: "upload", jobId: "103", workflowRunId: 900, status, conclusion },
  ];
  let jobPosts = 0;
  const deps = {
    ledgerPath: "/dev/null/w1-t19148", runId: "SWEEP-W1-T19148", log: () => {}, appendLine: () => {},
    requeueCheck: () => { jobPosts++; return true; },
    rerunRunFailedJobs: () => assert.fail("one cancelled job never takes the grouped path"),
  } as unknown as SweepDeps;
  const pass = (entries: RollupCheckEntry[]) =>
    requeueCheckJobs(deps, pr, [{ check: { name: "ci-shard (1/2)", jobId: "101" }, deferral: undefined }], entries, new Set());

  assert.deepEqual((await pass(rollup("IN_PROGRESS"))).map((r) => r.kind), ["held"]);
  assert.equal(jobPosts, 0, "GitHub refuses a job re-run while its run is active");
  assert.deepEqual((await pass(rollup("COMPLETED", "SUCCESS"))).map((r) => r.kind), ["dispatched"]);
  assert.equal(jobPosts, 1);
});

test("W1-T19148: the symptom is still recorded when its failure occurs", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t19148-ledger-`));
  const ledgerPath = join(dir, "ledger.ndjson");
  const effects = buildSweepEffects({
    owner: "craigoley", repo: "remudero", config: { root: "/dev/null/w1-t19148" } as Config,
    ledgerPath, runId: "SWEEP-W1-T19148",
    log: (step, fields) => appendLedger(ledgerPath, { run_id: "SWEEP-W1-T19148", task_id: "SWEEP", step, ...fields }),
    plan: { tasks: [], byId: new Map() } as unknown as Plan,
    issuesImpl: { create: () => "unused" }, registeredWorktreeOwnerImpl: () => undefined,
    readJsonImpl: async () => { throw new Error("unexpected read"); },
    ghRunImpl: () => { throw new Error("gh: Server Error (HTTP 500)"); },
  });

  try {
    assert.deepEqual(effects.rerunRunFailedJobs!(pr, 900, ["ci-shard (1/2)", "ci-shard (2/2)"]), {
      kind: "failed", error: "gh: Server Error (HTTP 500)",
    });
    assert.deepEqual(readLedgerLines(ledgerPath).map((row) => row.step), ["sweep.check_requeue.error"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
