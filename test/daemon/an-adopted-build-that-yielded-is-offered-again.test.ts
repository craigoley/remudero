// 2026-12-26: a container recycle yielded four builds at 19:51Z. The next daemon adopted their run directories, whose
// finished results were not yet acknowledged, as occupied lanes. Each lane ended at once and its task counted as
// dispatched for the phase, so all four waited 132 to 191 minutes behind fresh work.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import { after, test } from "node:test";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import type { AdoptedRunChild } from "#src/lib/run-child.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

const HEAD = "a".repeat(40);
const handoff = JSON.stringify({ step: "run.freshness_handoff", task_id: "A", run_id: "A-1", waiting_on: "worker_round",
  branch: "run-A-123", head_sha: HEAD });

/** One lane holds A's finished run from before the boot; B runs until A has had every chance to start again. */
async function bootOver(ended: Partial<RunResult>, rows: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-adopted-yield-"));
  scratch.push(dir);
  const path = join(dir, "tasks.yaml");
  writeFileSync(path, ["A", "B"].map((id) => `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n` +
    `  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const started: string[] = [];
  const merged = new Set<string>();
  const steps: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  let endB!: () => void;
  const bEnds = new Promise<void>((resolve) => { endB = resolve; });
  let stop = false;
  let done = false;
  const child = { started: true, taskId: "A", runId: "A-1", dir: join(dir, "runs", "A-1"), pid: 0,
    settled: Promise.resolve({ taskId: "A", runId: "A-1", merged: false, verdict: "handed_off", costUsd: 0, ...ended }),
    detach: () => {}, acknowledge: () => {}, abort: async () => undefined } as unknown as AdoptedRunChild;
  const run = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date("2026-12-26T19:56:00Z"),
    readLedgerLines: () => rows,
    readPushedRunBranches: () => `${HEAD}\trefs/heads/run-A-123\n`,
    refreshMerged: () => (id: string) => merged.has(id),
    checkFreshness: () => ({ stale: false }),
    checkStop: () => (stop ? "STOP requested: test over" : undefined),
    adoptRunChildren: () => [child],
    runOne: async (id: string): Promise<RunResult> => {
      started.push(id);
      if (id === "B") await bEnds;
      merged.add(id);
      return { taskId: id, runId: `${id}-2`, merged: true, verdict: "merged", costUsd: 0 };
    },
    log: (step, fields) => { steps.push({ step, fields }); },
    sleep: async () => { await flush(); },
  } as DaemonDeps, { laneCount: 2, max: 8 });
  void run.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 200 && !done && !started.includes("A"); i++) await flush();
  const whileBRan = [...started];
  stop = true;
  endB();
  await run;
  return { whileBRan, steps };
}

test("W1-T19286 criterion 1: an adopted build that had yielded for a restart is offered again while another build still runs", async () => {
  const { whileBRan, steps } = await bootOver({}, [handoff]);
  assert.ok(whileBRan.includes("B"), "control: the other lane is at work, so the phase is still open");
  assert.equal(whileBRan.filter((id) => id === "A").length, 1, "the yielded build resumes in the same phase, once");
  assert.equal(steps.find(({ step, fields }) => step === "daemon.iteration" && fields?.task === "A")?.fields?.resumes_handoff, "run-A-123",
    "it resumes from its pushed checkpoint");
});

test("W1-T19286 criterion 2: an adopted build that ended for any other reason still waits for the next phase", async () => {
  const cases: Array<[string, Partial<RunResult>, string[]]> = [
    ["no pull request", { verdict: "no_pr" }, [handoff]],
    ["yielded with an open pull request", { prUrl: "https://github.com/o/r/pull/1" }, [handoff]],
    ["yielded with no saved work", {}, []],
  ];
  for (const [name, ended, rows] of cases) {
    const { whileBRan } = await bootOver(ended, rows);
    assert.deepEqual(whileBRan, ["B"], name);
  }
});
