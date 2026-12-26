/**
 * W1-T19054 — A RUNNING MAIN PROBE IS NOT STARTED AGAIN WHEN MAIN MOVES.
 *
 * OBSERVED on core over 2026-12-24 to 2026-12-26: 32 red heads were held at two or more mains, 715 minutes in all. Each move
 * of main queued one more probe of the same head on the host's one serial queue, behind the probe that would answer it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { BaseProbeResult } from "#src/lib/base-reproduction.js";
import { BASE_PROBE_RUNNING_REASON, DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

type Row = Record<string, unknown>;
type Outcome = "passes" | "fails" | "unrunnable";
const NOW = Date.now();
const SUITE = "test/sweep/some-behaviour.test.ts";
const OTHER_SUITE = "test/sweep/another-behaviour.test.ts";
const FIRST_MAIN = "a".repeat(40);
const SECOND_MAIN = "b".repeat(40);
const HEAD = "f".repeat(40);
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const shard = (suites: string[]): NonNullable<OpenPrView["ciFailures"]> => [{ name: "ci-shard (2/8)", conclusion: "FAILURE",
  logTail: suites.flatMap((suite, index) => [`not ok ${index + 1} - a behaviour of ${suite}`, "  ---", `  location: '/home/runner/work/remudero/remudero/${suite}:1:20'`, "  ..."]).join("\n") }];

/** Light passes of one process over one red PR and one ledger. Each probe settles only when the test says so. */
async function withPasses(prNumber: number, body: (f: {
  pass: (main: string, over?: { suites?: string[]; headSha?: string }) => Promise<string>;
  probes: Array<{ main: string; files: string[]; finish: (outcome: Outcome) => Promise<void> }>;
  dispatched: number[];
}) => Promise<void>): Promise<void> {
  const rows: Row[] = [
    // Every refresh question is settled for this head, so what is left is the fix round.
    ...["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"].map((step) => ({ step, ts: ago(120), pr_number: 1, outcome: "skipped" })),
    ...[FIRST_MAIN, SECOND_MAIN].map((sha) => ({ step: "main.health.observed", ts: ago(120), sha, state: "green", failing_checks: [], decided_by_sha: "0".repeat(40) }))];
  const dispatched: number[] = [];
  const probes: Array<{ main: string; files: string[]; finish: (outcome: Outcome) => Promise<void> }> = [];
  const view = (over: Partial<OpenPrView>): OpenPrView => ({
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, reviewState: "pending", checksState: "red", unmetCriteria: [],
    priorStrikes: 0, createdAt: ago(90), lastActivityAt: ago(1), headSha: HEAD, headRefName: `run-W1-T${prNumber}-1`, autoMergeArmed: false, ...over });
  const pass = async (main: string, over: { suites?: string[]; headSha?: string } = {}) => {
    const deps: SweepDeps = {
      arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
      dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
      ledgerPath: "/dev/null/running-main-probe.ndjson", runId: "running-main-probe-test", now: () => NOW,
      readLedger: () => [...rows], appendLine: (_path, row) => { rows.push(row); }, readMainTip: () => main, detachBaseProbe: true,
      reproduceFailingTestsOnMain: (_pr, asked, probedMain) => new Promise<BaseProbeResult>((resolve) => {
        probes.push({ main: probedMain, files: [...asked], finish: async (outcome) => {
          resolve(asked.map((file) => ({ file, outcome, duration_ms: 1, cached: false })));
          await new Promise((settled) => { setImmediate(settled); });
        } });
      }),
    };
    await runSweep([view({ ciFailures: shard(over.suites ?? [SUITE]), ...(over.headSha === undefined ? {} : { headSha: over.headSha }) }),
      view({ prNumber: 6000, prUrl: "https://github.com/o/r/pull/6000", taskId: "W1-T6000", headSha: "e".repeat(40), checksState: "green", reviewState: "success" })], deps, DEFAULT_SWEEP_POLICY);
    return String(rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === prNumber)!.stand_down_reason ?? "");
  };
  try {
    await body({ pass, probes, dispatched });
  } finally {
    for (const probe of probes) await probe.finish("passes");
    await drainDetachedSweepActions();
  }
}

test("W1-T19054 criterion 1: a main that moves while a head's probe runs starts no second probe for that head", async () => {
  await withPasses(981201, async ({ pass, probes, dispatched }) => {
    await pass(FIRST_MAIN);
    const held = await pass(SECOND_MAIN);
    assert.deepEqual(probes.map((probe) => probe.main), [FIRST_MAIN]);
    assert.ok(held.includes(`${BASE_PROBE_RUNNING_REASON} at main ${FIRST_MAIN}`), held);
    assert.deepEqual(dispatched, [], "no fix round before the answer");
  });
});

test("W1-T19054 criterion 2: when the running probe finds main clear, the next pass starts the fix round at the later main", async () => {
  await withPasses(981202, async ({ pass, probes, dispatched }) => {
    await pass(FIRST_MAIN);
    await pass(SECOND_MAIN);
    await probes[0]!.finish("passes");
    assert.equal(await pass(SECOND_MAIN), "");
    assert.deepEqual([probes.length, dispatched], [1, [981202]]);
  });
});

test("W1-T19054 criterion 3: an answer that main failed or that could not run is asked again at the later main before any fix round", async () => {
  for (const [index, outcome] of (["fails", "unrunnable"] as const).entries()) {
    await withPasses(981203 + index, async ({ pass, probes, dispatched }) => {
      await pass(FIRST_MAIN);
      await probes[0]!.finish(outcome);
      await pass(SECOND_MAIN);
      assert.deepEqual(probes.map((probe) => probe.main), [FIRST_MAIN, SECOND_MAIN], outcome);
      assert.deepEqual(dispatched, [], outcome);
    });
  }
});

test("W1-T19054 criterion 4: a new head and a red file the running probe does not cover still start their own probe", async () => {
  await withPasses(981205, async ({ pass, probes, dispatched }) => {
    await pass(FIRST_MAIN);
    await pass(SECOND_MAIN, { suites: [SUITE, OTHER_SUITE] });
    await pass(SECOND_MAIN, { headSha: "d".repeat(40), suites: [OTHER_SUITE] });
    assert.deepEqual(probes.map((probe) => [probe.main, probe.files]), [[FIRST_MAIN, [SUITE]], [SECOND_MAIN, [SUITE, OTHER_SUITE]], [SECOND_MAIN, [OTHER_SUITE]]]);
    assert.deepEqual(dispatched, []);
  });
});
