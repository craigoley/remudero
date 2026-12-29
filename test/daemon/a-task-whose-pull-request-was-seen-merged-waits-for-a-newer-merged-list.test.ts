// W1-T17124: a live read can see a pull request merged before the merged list does. The task waits for a list read
// after that sighting, and that list decides.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { daemonCommand as daemonImplementation } from "#src/cli/commands/daemon.js";
import { runDaemon, type DaemonDeps, type DaemonSummary } from "#src/lib/daemon.js";
import type { Plan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";

type Deps = NonNullable<Parameters<typeof daemonImplementation>[1]>;
type Row = Record<string, unknown> & { step: string };
/** What GitHub and the merged list say about one task's pull request when a read is made. */
type Listed = { merged?: boolean; prState?: "OPEN" | "MERGED"; prNumber?: number };
const PR = 7;

/** The daemon command's own ports over a read plane that answers from `listed`, driving the real loop. */
function daemon(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-seen-merged-"));
  const planPath = join(root, "tasks.yaml");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  mkdirSync(join(root, "state"));
  writeFileSync(planPath, ["A", "L", "M", "N"].map((id, index) =>
    `- id: ${id}\n  title: task ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  status: queued\n  priority: ${index + 1}\n  depends_on: []\n  files: [src/${id}.ts]\n`).join(""));
  const transport = ghShim([{ when: "", stdout: "[]" }], { kind: "seen-merged" });
  const env = { PATH: `${transport.dir}:${process.env.PATH ?? ""}`, RMD_GH_CACHE_HOME: join(root, "gh-cache"), RMD_GH_TRANSPORT_FLOOR: "advisory", RMD_GH_SHARED_READ_GAP_MS: "0" };
  const before = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of before) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(transport.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const clock = { ms: Date.now() };
  const listed: Record<string, Listed> = {};
  let reads = 0;
  const started: string[] = [];
  const startedAfterRead: Record<string, number> = {};
  const stopped: DaemonSummary = { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
  const deps: Deps = {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT, now: () => clock.ms,
    startGithubAppRefresh: () => ({ armed: false }), applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
    daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
    checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
    bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
    buildSweepHook: () => async () => {}, buildSweepLightHook: () => async () => {},
    wireSweepWake: () => ({ sleep: async () => "timeout", acknowledge: () => {}, close: () => {} }),
    startGitCredentialSocket: async () => undefined, startMemoryCensus: () => () => {},
    startReadPlane: (() => ({ stop: async () => {}, read: async () => {
      const generation = ++reads;
      const readStartedAtMs = clock.ms;
      clock.ms += 20_000;
      return { generation, source: "worker", readStartedAtMs, settledAtMs: clock.ms, facts: { openBranches: [], creditUpdates: [], openPrViews: [],
        projection: ["A", "L", "M", "N"].map((id) => [id, { merged: false, ...listed[id] }]) } };
    } })) as never,
  };
  const rows = (step: string) => readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row).filter((row) => row.step === step);
  return { listed, started, startedAfterRead, rows, reads: () => reads,
    /** The real loop with two lanes: L holds one until the other has been refilled, so a finished A refills it while the
     *  tick's batch is still running. `ran` stands for what changed on GitHub while a task ran. */
    run: async (options: { live: (prNumber: number) => string; ticks: number; slept?: () => void; ran?: (id: string) => void }) => assert.equal(await daemonCommand(["--allow-self-target", "--plan", planPath], {
      ...deps,
      runDaemon: async (plan: Plan, ports: DaemonDeps) => {
        let slept = 0;
        let releaseLong!: () => void;
        const refilled = new Promise<void>((resolve) => { releaseLong = resolve; });
        await runDaemon(plan, {
          ...hostIndependentDaemonDeps(), log: (step, fields) => { ports.log?.(step, fields); if (step === "dispatch.lane_refill_held") releaseLong(); }, refreshMerged: ports.refreshMerged, refreshMergedAsync: ports.refreshMergedAsync,
          refreshMergedForRefill: ports.refreshMergedForRefill, isOpenPr: ports.isOpenPr, isLiveMergeCredited: ports.isLiveMergeCredited,
          readLiveState: async (_id, prNumber) => options.live(prNumber), readLedgerLines: () => [], sweepLight: async () => {},
          checkCostGovernor: () => undefined, checkQueueGovernor: () => undefined, checkMemoryGovernor: () => undefined, checkQuietHours: () => undefined,
          checkStop: () => slept >= options.ticks ? "fixture finished" : undefined,
          sleep: async () => { slept++; options.slept?.(); clock.ms += reads === 1 ? 60_000 : 1_000; await yieldTurn(); },
          runOne: async (id): Promise<RunResult> => {
            started.push(id);
            if (id === "M" || id === "N") releaseLong();
            if (id === "L") await refilled;
            startedAfterRead[id] = reads;
            clock.ms += 10_000;
            options.ran?.(id);
            listed[id] = { merged: true };
            return { taskId: id, runId: `${id}-run`, merged: true, verdict: "merged", costUsd: 0 };
          },
        }, { laneCount: 2, pollIntervalMs: 10 });
        return stopped;
      },
    }), 0) };
}
const excluded = (d: ReturnType<typeof daemon>) => d.rows("dispatch.stale_credit_excluded").map((row) => [row.task, row.pr_number, row.state]);

test("W1-T17124 criterion 1: a tick and a refill pass over a task whose pull request was seen merged", async (t) => {
  const tick = daemon(t);
  Object.assign(tick.listed, { A: { merged: true }, L: { merged: true }, M: { prState: "OPEN", prNumber: PR } });
  await tick.run({ live: () => "MERGED", ticks: 1, ran: () => { tick.listed.M = { merged: true }; } });
  assert.deepEqual(tick.started, ["N"], "the tick starts the next task, not the merged one");
  assert.deepEqual(excluded(tick)[0], ["M", PR, "MERGED"], "and says why");
  assert.equal(tick.rows("dispatch.stood_down")[0]?.task, "M", "beside the sighting it already recorded");

  // M's pull request merges while A runs, so the refill after A is the first to see it.
  const refill = daemon(t);
  refill.listed.M = { prState: "OPEN", prNumber: PR };
  let live = "OPEN";
  await refill.run({ live: () => live, ticks: 6, ran: (id) => { if (id === "A") live = "MERGED"; if (id === "N") refill.listed.M = { merged: true }; } });
  assert.deepEqual(refill.started, ["A", "L", "N"], "the refill starts the next task, not the merged one");
  assert.deepEqual(excluded(refill)[0], ["M", PR, "MERGED"]);
});

test("W1-T17124 criterion 2: the first sighting makes the next refill read the list again", async (t) => {
  // Two ticks teach the refill its reuse interval; without a sighting it would reuse the second tick's list.
  for (const sighted of [true, false]) {
    const d = daemon(t);
    Object.assign(d.listed, { A: { prState: "OPEN", prNumber: 5 }, L: { prState: "OPEN", prNumber: 6 }, N: { prState: "OPEN", prNumber: 8 }, M: { prState: "OPEN", prNumber: PR } });
    let asked = 0;
    await d.run({ ticks: 6, live: (prNumber) => {
      if (prNumber !== PR) return "OPEN";
      asked++;
      return sighted && d.reads() > 1 ? "MERGED" : "OPEN";
    }, slept: () => { if (d.reads() === 1) for (const id of ["A", "L", "N"]) d.listed[id] = {}; },
    ran: (id) => { if (id === "A") d.listed.M = { merged: true }; } });
    assert.deepEqual(d.started, ["A", "L", "N"], "M was held, and never started");
    const first = d.rows("dispatch.refill_read")[0];
    assert.deepEqual([first?.decision, first?.reason], sighted ? ["read", "merge-wake"] : ["reuse", "fresh"]);
    assert.ok(asked >= 2);
    assert.equal(d.startedAfterRead.N! - d.startedAfterRead.A!, sighted ? 1 : 0, "a sighting costs one read of the list");
  }
});

test("W1-T17124 criterion 3: the newer list decides, and a pull request closed without merging holds nothing", async (t) => {
  // W1-T177: the merge credits another task, so the newer list shows M with no open pull request and no credit.
  const uncredited = daemon(t);
  uncredited.listed.M = { prState: "OPEN", prNumber: PR };
  await uncredited.run({ live: () => "MERGED", ticks: 6, ran: (id) => { if (id === "A") uncredited.listed.M = { prState: "MERGED", prNumber: PR }; } });
  assert.ok(uncredited.started.includes("M"), "M still runs");

  // The newer list still calls it open: one more read was the whole wait.
  const lagging = daemon(t);
  lagging.listed.M = { prState: "OPEN", prNumber: PR };
  await lagging.run({ live: () => "MERGED", ticks: 6 });
  assert.ok(lagging.started.includes("M"), "a list that stays behind never parks the task");

  const closed = daemon(t);
  Object.assign(closed.listed, { A: { merged: true }, L: { merged: true }, M: { prState: "OPEN", prNumber: PR } });
  await closed.run({ live: () => "CLOSED", ticks: 1 });
  assert.equal(closed.started[0], "M", "a closed pull request credits nobody");
  assert.deepEqual(excluded(closed), []);
});
