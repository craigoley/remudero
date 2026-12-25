import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { rollupForAsync, rollupFromRest } from "#src/lib/open-prs-rest.js";
import * as sweep from "#src/lib/sweep.js";
import type { OpenPrView, SweepDeps } from "#src/lib/sweep.js";

// OBSERVED on #23948, head ecdd95f, 2026-12-25. coverage-session-blanking was cancelled, so both workflows that post a
// ci-gate failed theirs, at 08:44:03Z and 08:44:18Z. The check was re-run and passed at 08:45:27Z. Two failed gates were
// read as ambiguous, so neither was re-run, and two workers were sent to a pull request that had nothing to fix. Re-running
// both jobs by hand turned it green.

const NOW = Date.parse("2026-12-25T08:47:09Z");
const HEAD = "ecdd95faf13b51739e3df6f9c82f2d7dda725c82";
const CI_RUN = 51754407844, GATE_RUN = 51754423399, BLANKING_RUN = 51754407878;
const CI_GATE_JOB = 159999790407, OTHER_GATE_JOB = 159994592372;

interface RawCheck {
  id: number; name: string; status: string; conclusion: string | null;
  started_at: string; completed_at?: string; details_url: string;
}

function job(id: number, name: string, run: number, conclusion: string | null, started: string, completed?: string): RawCheck {
  return { id, name, status: conclusion === null ? "in_progress" : "completed", conclusion,
    started_at: `2026-12-25T${started}Z`, ...(completed ? { completed_at: `2026-12-25T${completed}Z` } : {}),
    details_url: `https://github.com/craigoley/remudero/actions/runs/${run}/job/${id}` };
}

const CI_GATE = job(CI_GATE_JOB, "ci-gate", CI_RUN, "failure", "08:33:37", "08:44:18");
const OTHER_GATE = job(OTHER_GATE_JOB, "ci-gate", GATE_RUN, "failure", "08:21:26", "08:44:03");
const BLANKING = job(160004521103, "coverage-session-blanking", BLANKING_RUN, "success", "08:45:03", "08:45:27");
const measured = (): RawCheck[] => [CI_GATE, OTHER_GATE, BLANKING];
const WORKFLOW_RUNS = [{ id: CI_RUN, workflow_id: 312964904 }, { id: GATE_RUN, workflow_id: 313901555 }, { id: BLANKING_RUN, workflow_id: 338825600 }];

function planPr(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 23948, prUrl: "https://github.com/craigoley/remudero/pull/23948", reviewState: "success",
    checksState: "red", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW - 60_000).toISOString(),
    headSha: HEAD, headRefName: "run-RETRO-1798185429322", autoMergeArmed: false, isPlanFiling: true,
    planFilingSource: "github-files", ciFailures: [{ name: "ci-gate", logTail: "", conclusion: "FAILURE" }],
    body: "Regenerates docs/ORIENTATION.md.", ...over,
  };
}

function greenPeer(): OpenPrView {
  return planPr({ prNumber: 6900, prUrl: "https://github.com/craigoley/remudero/pull/6900", taskId: "W1-T4000",
    checksState: "green", headSha: "e".repeat(40), headRefName: "run-W1-T4000-1", isPlanFiling: false, ciFailures: undefined });
}

// One sweep pass through the production effects: the real REST rollup read and the real job re-run route,
// on a fixture GitHub. Only the transport and the escalation sink are fakes.
async function pass(checks: RawCheck[], ledger: Record<string, unknown>[], over: Partial<SweepDeps> = {}, refusedJob?: number) {
  const root = mkdtempSync(join(tmpdir(), "rmd-two-gates-"));
  const reruns: string[][] = [];
  const escalated: string[] = [];
  try {
    const effects = sweep.buildSweepEffects({ owner: "craigoley", repo: "remudero", config: { root } as Config,
      ledgerPath: join(root, "ledger.ndjson"), runId: "W1-T18894-test", plan: { tasks: [], byId: new Map() } as unknown as Plan,
      log: () => {}, restRollupForImpl: rollupForAsync, readJsonImpl: async (args) => {
        if (args[1].includes("/check-runs?")) return { check_runs: checks };
        if (args[1].endsWith("/status")) return { statuses: [] };
        if (args[1].includes("/actions/runs?head_sha=")) return { workflow_runs: WORKFLOW_RUNS };
        throw new Error(`unexpected fixture read: ${args[1]}`);
      }, ghRunImpl: (_file, args) => {
        if (refusedJob !== undefined && args.at(-1)?.includes(`/${refusedJob}/`)) throw new Error("fixture refusal");
        reruns.push([...args]);
      },
    });
    const deps = {
      arm: () => {}, close: () => {}, dispatchFix: () => {}, postReview: async () => {},
      escalate: (pr: OpenPrView, reason: string) => { if (pr.prNumber === 23948) escalated.push(reason); },
      readCiGateRollup: effects.readCiGateRollup, reaggregateCiGate: effects.reaggregateCiGate,
      behindMainByPr: new Map([[23948, 0], [6900, 0]]),
      ledgerPath: join(root, "sweep-ledger.ndjson"), runId: "W1-T18894-test",
      readLedger: () => ledger,
      appendLine: (_path: string, line: Record<string, unknown>) => { ledger.push(line); },
      now: () => NOW, ...over,
    } as unknown as SweepDeps;
    await sweep.runSweep([planPr(), greenPeer()], deps, sweep.DEFAULT_SWEEP_POLICY);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const disposed = ledger.filter((l) => l.step === "sweep.disposed" && l.pr_number === 23948).at(-1);
  const redrives = ledger.filter((l) => l.step === sweep.CI_GATE_REAGGREGATE_STEP && l.pr_number === 23948);
  return { reruns, escalated, disposed, redrives };
}

const mainGreen = () => ({ step: "main.health.observed", sha: "c".repeat(40), state: "green", failing_checks: [] });
const rerunOf = (id: number) => ["api", "-X", "POST", `repos/craigoley/remudero/actions/jobs/${id}/rerun`];

test("W1-T18894 criterion 1: two stale gates of one head are both re-run, once, and no worker is sent", async () => {
  const ledger: Record<string, unknown>[] = [mainGreen()];
  const run = await pass(measured(), ledger);
  assert.deepEqual(run.reruns.sort(), [rerunOf(OTHER_GATE_JOB), rerunOf(CI_GATE_JOB)].sort());
  assert.equal(run.redrives.length, 1, "one bound covers both");
  assert.equal(run.redrives[0]?.sibling_name, "coverage-session-blanking");
  assert.equal(run.disposed?.disposition, "wait");
  assert.match(String(run.disposed?.reason), /stale ci-gate verdict — re-driving its job/);
  assert.deepEqual(run.escalated, []);
  assert.deepEqual((await pass(measured(), ledger)).reruns, [], "a later pass re-runs neither again");
});

test("W1-T18894 criterion 2: a refused re-run of one gate does not stop the other", async () => {
  const run = await pass(measured(), [mainGreen()], {}, CI_GATE_JOB);
  assert.deepEqual(run.reruns, [rerunOf(OTHER_GATE_JOB)]);
});

test("W1-T18894 criterion 3: a gate that failed after the check passed, or is still running, is not re-run", async () => {
  const failedLater = { ...OTHER_GATE, started_at: "2026-12-25T08:45:40Z", completed_at: "2026-12-25T08:45:50Z" };
  const running = job(OTHER_GATE_JOB, "ci-gate", GATE_RUN, null, "08:21:26");
  for (const other of [failedLater, running]) {
    assert.equal(sweep.staleCiGateTransition(rollupFromRest([CI_GATE, other, BLANKING], [], WORKFLOW_RUNS)), undefined);
    assert.deepEqual((await pass([CI_GATE, other, BLANKING], [mainGreen()])).reruns, []);
  }
});
