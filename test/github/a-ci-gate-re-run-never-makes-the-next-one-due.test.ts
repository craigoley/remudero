/**
 * W1-T19418: core #24754, head b6bbf33, 2026-12-27. Three coverage shards were red. Every re-run of ci-gate stamped the
 * green posted checks of its own run again, one second after the gate ended. Each stamp was read as a check that turned
 * green after the gate, so the gate was re-run again and the repair never started.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { rollupForAsync, rollupFromRest } from "#src/lib/open-prs-rest.js";
import * as sweep from "#src/lib/sweep.js";
import type { OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-27T14:46:00Z");
const HEAD = "b6bbf3315a7113458ab02b240cc1abc5c93ba7bd";
const CI_RUN = 52119177516, OTHER_RUN = 52119177600;
const at = (time: string) => `2026-12-27T${time}Z`;

interface Raw { id: number; name: string; status: string; conclusion: string; started_at: string; completed_at: string; details_url: string; external_id?: string }

/** A job of a workflow run, as GitHub lists it. */
const job = (id: number, name: string, conclusion: string, started: string, completed: string, run = CI_RUN): Raw => ({
  id, name, status: "completed", conclusion, started_at: at(started), completed_at: at(completed),
  details_url: `https://github.com/craigoley/remudero/actions/runs/${run}/job/${id}`,
});
/** A check that one job of the run posted. After a re-run of the gate GitHub lists it with a new id and time. */
const posted = (id: number, name: string, time: string): Raw => ({
  id, name, status: "completed", conclusion: "success", started_at: at(time), completed_at: at(time),
  details_url: `https://github.com/craigoley/remudero/runs/${id}`, external_id: `run:${CI_RUN}:1:job:161159829878`,
});

const SHARD = job(161159900001, "coverage-shard (7/24)", "failure", "13:59:06", "14:14:51");
const RATCHET = job(161167400002, "coverage-ratchet", "failure", "14:32:31", "14:32:46");
/** The gate's attempt that began at `started`, with the posted checks stamped after it. */
const attempt = (gate: number, started: string, completed: string, stamped: string): Raw[] => [SHARD, RATCHET,
  job(gate, "ci-gate", "failure", started, completed), posted(gate + 1, "leak-grep", stamped), posted(gate + 2, "rule-checks", stamped)];
const FIFTH = attempt(161175369418, "14:38:28", "14:38:48", "14:38:49");
const SIXTH = attempt(161176487683, "14:41:22", "14:41:51", "14:41:52");

function pull(over: Partial<OpenPrView>): OpenPrView {
  return {
    prNumber: 24754, prUrl: "https://github.com/craigoley/remudero/pull/24754", taskId: "W1-T8707", reviewState: "success",
    checksState: "red", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW - 60_000).toISOString(),
    headSha: HEAD, headRefName: "run-W1-T8707-1798374387851", autoMergeArmed: false,
    ciFailures: [{ name: "coverage-shard (7/24)", logTail: "not ok 4 - the effect surface", conclusion: "FAILURE" }],
    redRequiredChecks: ["coverage-ratchet", "ci-gate"], ...over,
  };
}

/** One sweep pass with the production reads and re-run route. Only GitHub and the repair worker are fakes. */
async function pass(t: TestContext, checks: Raw[], ledger: Record<string, unknown>[]) {
  const { dir: root } = ownedFixtureDir(t, "rmd-gate-loop-");
  const reruns: string[] = [];
  const repaired: number[] = [];
  const effects = sweep.buildSweepEffects({
    owner: "craigoley", repo: "remudero", config: { root } as Config, ledgerPath: join(root, "ledger.ndjson"), runId: "W1-T19418-test",
    plan: { tasks: [], byId: new Map() } as unknown as Plan, log: () => {}, restRollupForImpl: rollupForAsync,
    readJsonImpl: async (args) => {
      if (args[1]!.includes("/check-runs?")) return { check_runs: checks };
      if (args[1]!.endsWith("/status")) return { statuses: [] };
      if (args[1]!.includes("/actions/runs?head_sha=")) return { workflow_runs: [{ id: CI_RUN, workflow_id: 1 }, { id: OTHER_RUN, workflow_id: 2 }] };
      throw new Error(`unexpected fixture read: ${args[1]}`);
    },
    ghRunImpl: (_file, args) => { reruns.push(args.at(-1)!); },
  });
  const peer = pull({ prNumber: 6900, prUrl: "https://github.com/craigoley/remudero/pull/6900", taskId: "W1-T4000", checksState: "green",
    headSha: "e".repeat(40), headRefName: "run-W1-T4000-1", ciFailures: undefined, redRequiredChecks: undefined });
  await sweep.runSweep([pull({}), peer], {
    arm: () => {}, close: () => {}, dispatchFix: (pr: OpenPrView) => { repaired.push(pr.prNumber); }, postReview: async () => {}, escalate: () => {},
    readCiGateRollup: effects.readCiGateRollup, reaggregateCiGate: effects.reaggregateCiGate, behindMainByPr: new Map([[24754, 0], [6900, 0]]),
    ledgerPath: join(root, "sweep-ledger.ndjson"), runId: "W1-T19418-test", readLedger: () => ledger,
    appendLine: (_path: string, line: Record<string, unknown>) => { ledger.push(line); }, now: () => NOW,
  } as unknown as SweepDeps, sweep.DEFAULT_SWEEP_POLICY);
  return { reruns, repaired };
}
const mainGreen = () => ({ step: "main.health.observed", sha: "c".repeat(40), state: "green", failing_checks: [] });

test("W1-T19418 criterion 1: checks that a gate re-run stamped again start no further re-run, and the red shard gets its repair", async (t) => {
  for (const checks of [FIFTH, SIXTH]) {
    assert.deepEqual(await pass(t, checks, [mainGreen()]), { reruns: [], repaired: [24754] });
  }
});

test("W1-T19418 criterion 2: a check of another workflow that turned green after the gate still re-runs the gate once", async (t) => {
  const late = job(161176900001, "coverage-session-blanking", "success", "14:43:00", "14:43:20", OTHER_RUN);
  const ledger = [mainGreen()];
  assert.deepEqual((await pass(t, [...SIXTH, late], ledger)).reruns, ["repos/craigoley/remudero/actions/jobs/161176487683/rerun"]);
  assert.deepEqual((await pass(t, [...SIXTH, late], ledger)).reruns, [], "once for that check");
});

test("W1-T19418 criterion 3: a failed job of the gate's own run that is re-run and passes brings its own new gate, and that one decides", () => {
  // OBSERVED in attempt 2 of the same run: the re-run shard ended at 14:32:21, and GitHub started the gate again at 14:32:54.
  const shard = job(161167300001, "coverage-shard (7/24)", "success", "14:18:07", "14:32:21");
  const ratchet = job(161167400003, "coverage-ratchet", "success", "14:32:31", "14:32:46");
  const oldGate = job(161166000001, "ci-gate", "failure", "14:17:10", "14:17:38");
  const newGate = (conclusion: string) => job(161173000001, "ci-gate", conclusion, "14:32:54", "14:33:18");
  const read = (checks: Raw[]) => rollupFromRest(checks, [], [{ id: CI_RUN, workflow_id: 1 }]);
  const gateOf = (checks: Raw[]) => sweep.dedupeRollupByLatestAttempt(read(checks)).find((c) => c.name === "ci-gate");
  const green = [shard, ratchet, oldGate, newGate("success"), posted(161173383971, "leak-grep", "14:33:18")];
  assert.equal(gateOf(green)?.conclusion, "SUCCESS", "the new gate's verdict replaces the old one");
  assert.equal(sweep.staleCiGateTransition(read(green)), undefined, "so nothing is left to re-run");
  const red = [shard, ratchet, oldGate, newGate("failure"), posted(161173383971, "leak-grep", "14:33:18")];
  assert.equal(sweep.staleCiGateTransition(read(red)), undefined, "a new red gate saw the shard's new result");
});
