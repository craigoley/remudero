import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { RUN_CHILD_SCHEMA, childIdentity, runDir, writeStatus } from "#src/lib/run-child-contract.js";
import { decideRunChildMode, runChildModeEvidence } from "#src/lib/run-child-mode.js";
import { RUN_CHILD_LOST_STEP, RUN_CHILD_SPAWNED_STEP, spawnRunChild } from "#src/lib/run-child.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

// 2026-12-29T17:40Z: core stopped a review child 7 s after it started it. The child was still loading its modules, so it could
// not answer, and core counted its own stop as a lost child: page "run-child contract failing". The next review passed.

type Row = Record<string, unknown> & { step: string };
const SHA = "b".repeat(40);
const HASH = "a".repeat(64);

/** Starts a real process that never writes a status, as a child that is still loading its modules. */
async function silentChild(t: TestContext, script = "setInterval(() => {}, 1000)") {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}stopped-child-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const engine = join(state, "engines", HASH);
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha: SHA, sourceHash: HASH, builtAt: Date.now() }));
  const rows: Row[] = [];
  const reservation = { id: "r", workerClass: "implement", estimateMib: 1, estimateSource: "default", bindRoot: () => {}, releaseOccupancy: () => {} };
  const child = await spawnRunChild({
    taskId: "T-1", stateRoot: state, repoDir: root, root, options: { skipGitSync: false, handOffAtPrOpen: true, pairedTrialHost: "daemon" },
    plan: async () => ({ plan: { tasks: [{ id: "T-1" }] } }), log: (step, extra) => { rows.push({ step, ...extra }); },
  }, {
    mainSha: async () => SHA, engine: { isCurrent: () => true }, reserve: async () => reservation as unknown as LearnedReservation,
    pollMs: 20, abort: { pollMs: 20 },
    launch: (current, args) => ({ kind: "tsx", reason: "test", argv: ["-e", script, "--", ...args], cwd: root, engineRoot: current.root }),
  });
  assert.ok(child.started, JSON.stringify(child));
  child.settled.catch(() => {}); // `ended` asserts the rejection, which may come before it is called
  const runId = String(rows.find((row) => row.step === RUN_CHILD_SPAWNED_STEP)?.run_id);
  return {
    child, runId, dir: runDir(state, runId),
    /** The row of the loss, and what core decides from it on a host whose builds are children. */
    async ended() {
      await assert.rejects(child.settled, / lost: /);
      const lost = rows.find((row) => row.step === RUN_CHILD_LOST_STEP)!;
      const on = { step: "run_child.mode_decision", to: "on" };
      return { lost, decision: decideRunChildMode(runChildModeEvidence([{ step: "daemon.start", ts: "2026-12-29T17:25:42Z" }, on, lost])) };
    },
  };
}

test("a child core stops before it first reports is not counted as lost", { timeout: 60_000 }, async (t) => {
  const loading = await silentChild(t);
  await loading.child.abort();
  const { lost, decision } = await loading.ended();
  assert.equal(lost.stopped_before_start, true);
  assert.equal(decision.contract_failing, undefined, decision.reason);
  assert.deepEqual([decision.evidence.stopped, decision.evidence.lost], [1, 0]);
});

test("a child that ends by itself, or that reported and then left its stop unanswered, is still lost", { timeout: 60_000 }, async (t) => {
  const died = await (await silentChild(t, "process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000)")).ended();
  assert.equal(died.lost.stopped_before_start, undefined, "nobody asked this child to stop");
  assert.equal(died.decision.contract_failing, true);

  const running = await silentChild(t);
  writeStatus(running.dir, {
    schema: RUN_CHILD_SCHEMA, runId: running.runId, identity: childIdentity(running.child.pid)!,
    engineSha: SHA, entryKind: "tsx", phase: "run", heartbeatAt: Date.now(), state: "running",
  });
  await running.child.abort();
  const unanswered = await running.ended();
  assert.equal(unanswered.lost.stopped_before_start, undefined, "a child that runs must write `aborted`");
  assert.equal(unanswered.decision.contract_failing, true);
});
