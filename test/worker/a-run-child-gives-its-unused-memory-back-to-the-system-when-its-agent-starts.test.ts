// test/worker/a-run-child-gives-its-unused-memory-back-to-the-system-when-its-agent-starts.test.ts — idle run children fill the swap.
//
// OBSERVED 2026-12-22 00:24Z (recon-memory-holders.txt): three waiting run children held 2,543 MiB of the core container's
// 4,095 MiB of used swap. The collection a build ran at its agent wait freed objects and kept their pages, and a review or a
// fix ran none. These tests drive the REAL collection in a real process, and the REAL runChildMain and spawnWorker.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { AGENT_WAIT_SECOND_READING_MS, type AgentWaitHeap } from "#src/lib/agent-wait-heap.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { DetachedWorkSpec } from "#src/lib/run-child.js";
import { RUN_CHILD_SCHEMA, runDir, writeSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { readLedgerLines } from "#src/lib/status.js";
import { spawnWorker } from "#src/lib/worker.js";
import { runChildMain } from "#src/run-child-main.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIB = 1024 * 1024;
const probe: RunChildProbe = { process: () => ({ state: "alive", start: "proc:1" }), generation: () => ({ containerId: "c", initStart: "i" }) };
const CREDENTIAL = JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 86_400_000 } });
const HEAP: AgentWaitHeap = {
  heap_used_before_bytes: 5, heap_used_after_bytes: 2, heap_total_after_bytes: 3, external_bytes: 1, rss_before_bytes: 9, rss_after_bytes: 4, max_rss_bytes: 10, collect_ms: 1,
  forgotten_cache_bytes: 0, largest_forgotten_caches: "", cache_load_ms: 0,
};

/** One real worker start whose provider only records the order it was reached in. */
async function startAgent(root: string, order: string[], whileItRuns?: () => void): Promise<void> {
  await assert.rejects(spawnWorker({
    cwd: root, permissionMode: "bypassPermissions", settingsFile: join(REPO_ROOT, "settings/worker.json"),
    config: { root, claudeBin: "/bin/bash" }, model: "haiku", effort: "low", tools: ["Read"], workerClass: "review",
    prompt: "wait", taskId: "T-HEAP", admitWorkerMemory: async () => ({ kind: "admitted", tier: "fits", waitedMs: 0, attempts: 1 }),
    claudeExecutable: { cache: { resolved: "/bin/bash" } }, mountProvider: "claude", keychain: { platform: "linux", readCredentialFile: () => CREDENTIAL },
    queryFn: (() => { order.push("agent"); whileItRuns?.(); throw new Error("the agent started"); }) as never,
  }), /the agent started/);
}

/** Runs the real child entry over detached work whose work starts two agents; returns its order of events and its rows. */
async function hostDetachedWork(t: TestContext, kind: DetachedWorkSpec["kind"],
  atAgentWait?: (order: string[]) => Promise<AgentWaitHeap>, brokenLedger = false, whileItRuns?: () => void) {
  const root = ownedFixtureDir(t, `child-heap-${kind}`).dir;
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(root, ".config", "remudero"), { recursive: true });
  writeFileSync(join(root, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }), { mode: 0o600 });
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const runId = `work-${kind}-T-HEAP`;
  const dir = runDir(state, runId);
  mkdirSync(dir, { recursive: true });
  writeSpec(dir, {
    schema: RUN_CHILD_SCHEMA, taskId: "T-HEAP", runId, instance: "i", engine: { sourceHash: "a".repeat(64), sha: "b".repeat(40) },
    planSnapshotPath: join(root, "none.json"), reservationId: "reservation-1", options: { allowStale: false },
    work: { kind, prNumber: 7 },
  } as Parameters<typeof writeSpec>[1]);
  const ledger = join(state, "ledger.ndjson");
  if (brokenLedger) mkdirSync(ledger);
  const order: string[] = [];
  let stderr = "";
  const code = await withLiveWritesAllowed(() => runChildMain(["--run-dir", dir], {
    signals: { on() {}, off() {} }, probe, env: {}, stderr: (text) => { stderr += text; }, loadRunPath: async () => ({}),
    ...(atAgentWait ? { atAgentWait: () => atAgentWait(order) } : {}),
    runDetachedWork: async () => {
      await startAgent(root, order, whileItRuns);
      await startAgent(root, order, whileItRuns);
      return { taskId: "T-HEAP", runId, merged: false, verdict: "no_pr", costUsd: 0 };
    },
  }));
  const written = brokenLedger ? [] : readLedgerLines(ledger);
  const rows = written.filter((row) => row.step === "run.agent_wait_heap");
  return { root, order, code, rows, second: written.filter((row) => row.step === "run.agent_wait_memory"), stderr };
}

test("W1-T17780 criterion 1: the collection at an agent wait returns the emptied pages to the system", { timeout: 60_000 }, async () => {
  const program = `const { collectAtAgentWait } = await import("#src/lib/agent-wait-heap.js");
    let setup = Array.from({ length: 3_000_000 }, (_, i) => ({ i }));
    const held = setup.length;
    setup = undefined;
    console.log(JSON.stringify({ held, ...await collectAtAgentWait() }));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program], { cwd: REPO_ROOT });
  const heap = JSON.parse(stdout) as AgentWaitHeap;
  const freed = heap.heap_used_before_bytes - heap.heap_used_after_bytes;
  assert.ok(freed > 50 * MIB, `the setup objects were collected: ${stdout}`);
  assert.ok(heap.rss_before_bytes - heap.rss_after_bytes > freed / 2, `their pages went back to the system too: ${stdout}`);
});

for (const kind of ["review", "fix-dispatch"] as const) {
  test(`W1-T17780 criterion 2: a hosted ${kind} collects as each of its agents starts, before the agent runs`, async (t) => {
    const { root, order, code, rows } = await hostDetachedWork(t, kind, async (seen) => { seen.push("collect"); return HEAP; });
    assert.equal(code, 0);
    assert.deepEqual(order, ["collect", "agent", "collect", "agent"]);
    assert.deepEqual(rows.map((row) => [row.waiting_on, row.task_id, row.rss_before_bytes, row.rss_after_bytes]),
      [[kind, "T-HEAP", 9, 4], [kind, "T-HEAP", 9, 4]]);
    await startAgent(root, order);
    assert.deepEqual(order.slice(4), ["agent"], "a process that hosts no such work, like the daemon, collects nothing");
  });
}

for (const kind of ["review", "fix-dispatch"] as const) {
  test(`W1-T18833 criterion 4: a hosted ${kind} is read again while its agent runs, and not once the agent has ended`, async (t) => {
    const pending = new Map<unknown, () => void>();
    const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
    t.mock.method(globalThis, "setTimeout", ((run: () => void, ms?: number, ...rest: unknown[]) => {
      const timer = realSet(run, ms, ...rest);
      if (ms === AGENT_WAIT_SECOND_READING_MS) pending.set(timer, run);
      return timer;
    }) as never);
    t.mock.method(globalThis, "clearTimeout", ((timer: NodeJS.Timeout) => { pending.delete(timer); realClear(timer); }) as never);
    let agents = 0;
    const { code, second } = await hostDetachedWork(t, kind, async () => HEAP, false, () => {
      agents += 1;
      assert.equal(pending.size, 1, "the running agent has its reading ahead, and the one before it has none");
      if (agents === 1) for (const read of pending.values()) read();
    });
    assert.equal(code, 0);
    assert.equal(agents, 2);
    assert.equal(pending.size, 0, "an agent that ended leaves no reading behind");
    assert.deepEqual(second.map((row) => [row.waiting_on, row.task_id, row.after_ms]), [[kind, "T-HEAP", 600_000]]);
  });
}

test("W1-T17780 criterion 3: a failed collection is ledgered with its error and the review goes on", async (t) => {
  const { order, code, rows } = await hostDetachedWork(t, "review", async () => { throw new Error("no collector"); });
  assert.equal(code, 0);
  assert.deepEqual(order, ["agent", "agent"]);
  assert.deepEqual(rows.map((row) => row.error), ["no collector", "no collector"]);
});

test("W1-T17780 criterion 3: a row that cannot be written is named on stderr and the review goes on", async (t) => {
  const { order, code, stderr } = await hostDetachedWork(t, "review", undefined, true);
  assert.equal(code, 0);
  assert.deepEqual(order, ["agent", "agent"]);
  assert.match(stderr, /the agent wait row could not be written/);
});
