/**
 * W1-T18813: a waiting async function keeps every local it has, used again or not. The daemon loop waits for as long as
 * the daemon runs and a fix round waits for its worker, so whatever ledger text or rows they read first stayed in memory
 * for all that time. Each test measures the heap while the function waits, once beside a near-empty ledger and once beside a
 * large one: the difference is what the ledger left behind.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Config } from "#src/lib/config.js";
import { readRestartHistoryLines, runDaemon } from "#src/lib/daemon.js";
import { readReleaseLedgerLines } from "#src/lib/operator-release.js";
import type { Plan } from "#src/lib/plan.js";
import { readSweepRepairHistory } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { daemonCommand, runFixRung } from "#test/helpers/run-task-test.js";

const MIB = 2 ** 20;
type Row = Record<string, unknown>;
/** Mostly rows nobody waits for, with some of each kind that the boot, a pass or a fix round picks out of the ledger. */
const STEPS = ["run.start", "daemon.idle", "dispatch.ops_catalog_refreshed", "daemon.idle", "fix.dispatch", "daemon.idle", "fix.done", "daemon.idle"];

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
/** The live heap once every other pending turn has run. */
async function heldBytes(): Promise<number> {
  await nextTurn();
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

/** A state folder whose live ledger holds `extra` and about `mib` of other tasks' rows. */
function ledger(t: TestContext, mib: number, extra: readonly Row[] = [], folder = "."): string {
  const dir = makeTempDir("waiting-ledger");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, folder), { recursive: true });
  const path = join(dir, folder, "ledger.ndjson");
  const lines = [...extra.map((row) => JSON.stringify(row))];
  const ts = new Date(Date.now() - 60_000).toISOString();
  for (let k = 0, bytes = 0; bytes < mib * MIB; k++) {
    const line = JSON.stringify({ ts, step: STEPS[k % STEPS.length], run_id: `r${k}`, task_id: `OTHER-T${k}`, filler: `${k}`.padEnd(900, "x") });
    lines.push(line);
    bytes += line.length;
  }
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

/** Follows each ledger row parsed from here on, and counts those still held. Not `t.mock`: a mock records every result. */
function parsedRows(t: TestContext): () => Promise<{ read: number; held: number }> {
  const parse = JSON.parse;
  const rows: WeakRef<object>[] = [];
  t.after(() => { JSON.parse = parse; });
  JSON.parse = (...args: Parameters<typeof JSON.parse>): unknown => {
    const value: unknown = parse(...args);
    if (value && typeof value === "object" && "filler" in value) rows.push(new WeakRef(value));
    return value;
  };
  return async () => {
    await heldBytes();
    return { read: rows.length, held: rows.filter((row) => row.deref() !== undefined).length };
  };
}

/** The live heap of a daemon that waits between two passes beside a ledger of `mib`. */
async function waitingDaemon(t: TestContext, mib: number): Promise<number> {
  // The restart is still open, so a pass also shares its one read between the readers that wait for the first review.
  const at = (secondsAgo: number): string => new Date(Date.now() - secondsAgo * 1_000).toISOString();
  const path = ledger(t, mib, [{ ts: at(400), step: "daemon.boot", run_id: "old" }, { ts: at(300), step: "review.posted", pr_url: "https://github.com/o/r/pull/9" },
    { ts: at(200), step: "daemon.freshness_exit" }, { ts: at(100), step: "daemon.boot", run_id: "new" }]);
  const empty: Plan = { tasks: [], byId: new Map() };
  let ticks = 0, held = 0;
  await runDaemon(empty, {
    ...hostIndependentDaemonDeps(),
    readLedgerLines: () => readReleaseLedgerLines(path),
    readRestartHistory: () => readRestartHistoryLines(dirname(path)),
    refreshMerged: () => () => false,
    checkStop: () => ticks > 3 ? "fixture done" : undefined,
    runOne: async () => { throw new Error("an empty plan dispatches nothing"); },
    log: (step) => { if (step === "daemon.tick") ticks++; },
    sleep: async () => { if (ticks > 1) held = await heldBytes(); },
  }, { pollIntervalMs: 1 });
  assert.notEqual(held, 0, "the heap was measured while the daemon waited");
  return held;
}

/** The first run warms every module, so the second and third differ only by their ledger. Answers in ledger sizes. */
async function shareLeftBehind(t: TestContext, waiting: (t: TestContext, mib: number) => Promise<number>): Promise<number> {
  const mib = 16;
  await waiting(t, 0.01);
  const small = await waiting(t, 0.01);
  const left = (await waiting(t, mib) - small) / MIB;
  t.diagnostic(`a ${mib} MiB ledger left ${left.toFixed(1)} MiB in memory`);
  return left / mib;
}

test("W1-T18813: a daemon between two passes holds none of the ledger it read", async (t) => {
  const left = await shareLeftBehind(t, waitingDaemon);
  assert.ok(left < 1 / 2, `a waiting daemon holds ${(left * 100).toFixed(0)}% of the ledger's size`);
});

// The command's own boot starts work beside the loop, so its heap moves by itself. This test follows the rows instead.
test("W1-T18813: the daemon command holds none of the ledger rows its boot read while the loop runs", async (t) => {
  // Under the 4 MiB at which a boot rotates the ledger, so the boot reads all of it.
  const root = dirname(dirname(ledger(t, 3.5, [], "state")));
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "[]\n");
  const parsed = parsedRows(t);
  let read = 0, held = -1;
  const code = await daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
    config: { root, claudeBin: "/bin/true" } as Config,
    runDaemon: async (_plan, deps) => {
      deps.readRestartHistory?.(); // as the loop's boot does
      ({ read, held } = await parsed());
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  });
  assert.equal(code, 0);
  t.diagnostic(`${held} of ${read} parsed rows were still held`);
  assert.ok(read > 3_000, "the boot parsed the ledger");
  assert.equal(held, 0, `a waiting command holds ${held} of ${read} rows`);
});

test("W1-T18813: a fix round holds none of the other tasks' ledger rows while its worker runs", async (t) => {
  const path = ledger(t, 3.5);
  const parsed = parsedRows(t);
  const repo = gitRepo({ kind: "waiting-fix-round" });
  const mount = { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120_000 } as const;
  const state = makeTempDir("waiting-fix-state");
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, "state"), { recursive: true });
  const review = { state: "failure", criteria: [{ claim: "c", met: false, proof: "p", reason: "", proof_exec: "not_executable" }], testTheater: false,
    summary: "unmet", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: "deadbeef", reviewerOutcome: "success" } as never;
  let read = 0, held = -1;
  await runFixRung({
    taskId: "W1-T1X", runId: "W1-T1X-1730000000000", task: { id: "W1-T1X", title: "t", acceptance: [{ claim: "c", proof: "p" }] },
    prUrl: "https://github.com/acme/remudero/pull/1", branch: "main", worktreePath: repo.dir, initialSessionId: "s0", mount,
    settingsFile: join(state, "settings.json"), config: { root: state } as Config, budgetUsd: 10,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount }, strikeCap: 1, initialReview: review,
    deps: {
      spawn: async (): Promise<WorkerResult> => {
        if (read === 0) {
          // The sweep's reader keeps one copy of the repair rows for the whole process. Emptied, it leaves only the round's own.
          writeFileSync(path, "");
          assert.equal((await readSweepRepairHistory(path)).rows.length, 0);
          ({ read, held } = await parsed());
        }
        return { sessionId: "s1", costUsd: 0, numTurns: 0, text: "", blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
          permissionDenials: [], childEnvKeys: [], model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false };
      },
      waitForCiGreen: async () => "red", runReview: async () => review, push: () => {},
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: path, log: () => {}, say: () => {}, account: (r: WorkerResult) => r, readLiveState: async () => ({ ok: true, state: "OPEN" }),
    },
  } as unknown as Parameters<typeof runFixRung>[0]);
  t.diagnostic(`${held} of ${read} parsed rows were still held`);
  assert.ok(read > 3_000, "the round parsed the ledger before its worker started");
  assert.equal(held, 0, `a waiting fix round holds ${held} of ${read} rows`);
});
