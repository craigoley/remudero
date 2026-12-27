/**
 * W1-T19423: core #24754, 2026-12-27. The new head f11b680 was pushed, and its CI run started at 14:49:52. The sweep still held
 * the old head b6bbf33 and re-ran that head's ci-gate. CI keeps one run per pull request, so the re-run (attempt 10, 14:50:00)
 * cancelled every job of the new head at 14:50:02.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { rollupForAsync } from "#src/lib/open-prs-rest.js";
import * as sweep from "#src/lib/sweep.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const OLD = "b6bbf3315a7113458ab02b240cc1abc5c93ba7bd", NEW = "f11b68057284f49adaa94700b403f7a25113f1c6";
const GATE_JOB = 161176487683;
const GATE = { id: GATE_JOB, name: "ci-gate", status: "completed", conclusion: "failure", started_at: "2026-12-27T14:47:53Z",
  completed_at: "2026-12-27T14:48:15Z", details_url: `https://github.com/craigoley/remudero/actions/runs/52119177516/job/${GATE_JOB}` };

/** The production restart, with GitHub answering `head` for the pull request (an Error is a failed read). */
async function restart(t: TestContext, head: string | Error) {
  const { dir: root } = ownedFixtureDir(t, "rmd-gate-old-head-");
  const reruns: string[] = [];
  const headReads: unknown[] = [];
  const logged: Array<{ step: string; error?: unknown }> = [];
  const effects = sweep.buildSweepEffects({
    owner: "craigoley", repo: "remudero", config: { root } as Config, ledgerPath: join(root, "ledger.ndjson"), runId: "W1-T19423-test",
    plan: { tasks: [], byId: new Map() } as unknown as Plan, restRollupForImpl: rollupForAsync,
    log: (step: string, fields?: Record<string, unknown>) => { logged.push({ step, error: fields?.error }); },
    readJsonImpl: async (args, options) => {
      if (args[1]!.includes("/check-runs?")) return { check_runs: [GATE] };
      if (args[1]!.endsWith("/status")) return { statuses: [] };
      if (args[1]!.includes("/actions/runs?head_sha=")) return { workflow_runs: [{ id: 52119177516, workflow_id: 1 }] };
      assert.equal(args[1], "repos/craigoley/remudero/pulls/24754");
      headReads.push(options);
      if (head instanceof Error) throw head;
      return { head: { sha: head } };
    },
    ghRunImpl: (_file, args) => { reruns.push(args.at(-1)!); },
  });
  await effects.reaggregateCiGate!({ prNumber: 24754, prUrl: "https://github.com/craigoley/remudero/pull/24754", headSha: OLD } as OpenPrView,
    { siblingName: "gate-monotonic", siblingStartedAt: "2026-12-27T14:49:00Z", gateRunId: 52119177516 } as sweep.StaleCiGateTransition);
  return { reruns, headReads, logged };
}
const RERUN = [`repos/craigoley/remudero/actions/jobs/${GATE_JOB}/rerun`];

test("W1-T19423 criterion 1: a head that moved before the restart gets no re-run on the old head, and the log says so", async (t) => {
  const run = await restart(t, NEW);
  assert.deepEqual(run.reruns, []);
  assert.deepEqual(run.headReads, [{ fresh: true }], "the head is read once, past the stored copy");
  assert.deepEqual(run.logged, [{ step: "sweep.ci_gate_reaggregate.error", error: `not re-run: the pull request's head moved from ${OLD} to ${NEW}` }]);
});

test("W1-T19423 criterion 2: an unchanged head and a head that cannot be read are both re-run", async (t) => {
  assert.deepEqual((await restart(t, OLD)).reruns, RERUN);
  const unread = await restart(t, new Error("HTTP 502"));
  assert.deepEqual(unread.reruns, RERUN);
  assert.match(String(unread.logged[0]?.error), /could not be read, so the gate is re-run: HTTP 502/);
});
