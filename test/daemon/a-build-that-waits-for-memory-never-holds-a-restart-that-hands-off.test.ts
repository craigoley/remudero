// A build that waits for its child's memory has no run directory yet, so the restart question counted it as a build inside
// the daemon and deferred the restart until the wait and then the build had ended. A decided restart abandons such a wait
// (W1-T10000) and the task is picked again, so under a handoff it is nothing a restart interrupts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { runDaemon, type DaemonDeps, type DaemonFreshness } from "#src/lib/daemon.js";
import { loadPlan, TaskAdmissionError } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Lane = "waits" | "child" | "in-process";
// One small change: an idle daemon restarts for it at once, and a busy one defers it.
const STALE: DaemonFreshness = { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40),
  changes: [{ sha: "b".repeat(40), subject: "feat: x", files: ["src/lib/inbox.ts"] }] };

/** The real daemon with one lane for each entry, and the first restart decision it takes once every lane has started. */
async function decide(t: TestContext, lanes: Record<string, Lane>, handoff: boolean) {
  const root = ownedFixtureDir(t, "waiting-build").dir;
  const plan = join(root, "tasks.yaml");
  const ids = Object.keys(lanes);
  writeFileSync(plan, ids.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const rows: ({ step: string } & Record<string, unknown>)[] = [];
  const settle = new Map<string, () => void>();
  const abandoned: string[] = [];
  let stale = false, stop = false, done = false;
  const run = runDaemon(loadPlan(plan), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => stop ? "cleanup" : undefined,
    checkFreshness: () => stale ? STALE : { stale: false },
    sleep: async () => { await delay(1); },
    runOne: (id, options) => new Promise<RunResult>((resolve, reject) => {
      settle.set(id, () => resolve({ taskId: id, runId: `${id}-run`, merged: false, verdict: "no_pr", costUsd: 0 }));
      if (lanes[id] === "child") options!.onChild!({ started: true, runId: `${id}-run`, dir: join(root, "runs", `${id}-run`), pid: process.pid,
        settled: new Promise<RunResult>(() => {}), abort: async () => { throw new Error("a restart never aborts a child"); } });
      if (lanes[id] === "waits") options!.onChildPending!({ runId: `${id}-run`, abort: async () => {
        abandoned.push(id);
        reject(new TaskAdmissionError(`task ${id}'s run child was abandoned waiting for memory`));
      } });
    }),
    log: (step, extra) => { rows.push({ step, ...extra }); },
    handoff: { enabled: () => handoff, begin: async () => undefined, headroom: () => ({ ok: true, detail: "test" }) },
    runChildAdoptable: () => true,
  } as DaemonDeps, { laneCount: ids.length, pollIntervalMs: 5, freshnessMinLifetimeMs: 0 });
  const ended = run.finally(() => { done = true; });
  const until = async (ready: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 3000; i++) { if (ready()) return; await delay(2); }
    assert.fail(`never observed: ${what}`);
  };
  try {
    await until(() => settle.size === ids.length, "every lane started");
    stale = true;
    const decision = () => rows.find((row) => row.step === "daemon.freshness_decision");
    await until(() => decision() !== undefined, "a restart decision");
    if (decision()!.action === "restart") await until(() => done, "the restart");
    return { decision: decision()!, abandoned };
  } finally {
    stop = true;
    for (const finish of settle.values()) finish();
    await ended;
  }
}

test("a daemon whose only builds wait for memory restarts and gives those waits up", async (t) => {
  const { decision, abandoned } = await decide(t, { A: "waits", B: "waits" }, true);
  assert.deepEqual([decision.action, decision.busy_reasons, decision.waiting_lanes], ["restart", [], 2]);
  assert.deepEqual(abandoned.sort(), ["A", "B"], "the restart ends both waits; the tasks are picked again");
});

test("a build that waits for memory beside one the next daemon takes over does not hold the restart", async (t) => {
  const { decision, abandoned } = await decide(t, { A: "waits", B: "child" }, true);
  assert.deepEqual([decision.action, decision.adoptable_lanes, decision.waiting_lanes], ["restart", 1, 1]);
  assert.deepEqual(abandoned, ["A"]);
});

test("a build inside the daemon still holds the restart, and only it is counted as one", async (t) => {
  const { decision, abandoned } = await decide(t, { A: "waits", B: "in-process" }, true);
  assert.deepEqual([decision.action, decision.busy_reasons], ["defer", ["lanes"]]);
  assert.match((decision.handover as { reason: string }).reason, /: 1 in-process /);
  assert.deepEqual(abandoned, []);
});

test("without a handoff a build that waits for memory holds the restart as before", async (t) => {
  const { decision } = await decide(t, { A: "waits" }, false);
  assert.deepEqual([decision.action, decision.busy_reasons, "waiting_lanes" in decision], ["defer", ["lanes"], false]);
});
