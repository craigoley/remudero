import assert from "node:assert/strict";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { explorationSampleUnit, exploreMount, MOUNT_EXPLORATION_POLICY, resolveMountExplorationDispatch } from "#src/lib/mount-exploration.js";
import type { Mount, Mounts } from "#src/lib/mounts.js";

// W1-T18778: on 2026-12-24 each low- and medium-risk build read the whole ledger history (a median of 117 s) before a draw
// that keeps 95 of 100 builds on their own model anyway.

const CELL = { taskType: "implement", risk: "medium", taskClass: "src" };
const currentMount = { model: "claude-sonnet-5", effort: "high", maxTurns: 80, contextBudget: 120_000 } as Mount;
const mounts = {
  mounts: {}, tiers: { "claude-sonnet-5": 2 },
  capabilities: { claude: { "claude-sonnet-5": "balanced" }, claudeCandidates: { balanced: ["claude-sonnet-5"] },
    codex: { balanced: { high: ["gpt-5.5"] } } },
} as unknown as Mounts;
const arm = (provider: string, servedModel: string, n: number) => ({
  armKey: `${provider}::${servedModel}::high`, cellKey: "implement::medium::src", type: "implement", risk: "medium", taskClass: "src",
  provider, servedModel, effort: "high", n,
});
const cells = [{ cellKey: "implement::medium::src", type: "implement", risk: "medium", taskClass: "src",
  arms: [arm("claude", "claude-sonnet-5", 200), arm("codex", "gpt-5.5", 25)], comparisons: [] }] as unknown as
  Awaited<ReturnType<Parameters<typeof resolveMountExplorationDispatch>[1]["loadCells"]>>;

/** One resolved run, with the number of history reads and the rows it wrote. */
async function resolve(runId: string, over: Partial<typeof CELL> = {}) {
  const config = { root: "/state-root", workerProviders: { enabled: ["claude", "codex"] } } as unknown as Config;
  let reads = 0;
  const steps: string[] = [];
  const out = await resolveMountExplorationDispatch(
    { ...CELL, ...over, currentMount, config, runId, taskId: "W1-T1", enabledProviders: ["claude", "codex"] },
    { loadCells: async () => { reads += 1; return cells; }, loadMountsTable: () => mounts, log: (step) => { steps.push(step); } });
  return { out, reads, steps, kept: out.mount === currentMount && out.config === config };
}

const runIds = Array.from({ length: 4_000 }, (_, i) => `W1-T1-${1_798_000_000_000 + i * 7_919}`);
const unit = (runId: string) => explorationSampleUnit({ ...CELL, runId, taskId: "W1-T1" });
const drawn = (runId: string) => unit(runId) < MOUNT_EXPLORATION_POLICY.fraction;

test("W1-T18778 criterion 1: a build outside the explored fraction keeps its model without reading the ledger history", async () => {
  const outside = runIds.filter((id) => !drawn(id)).slice(0, 20);
  assert.equal(outside.length, 20);
  for (const runId of outside) {
    const run = await resolve(runId);
    assert.deepEqual({ reads: run.reads, steps: run.steps, kept: run.kept }, { reads: 0, steps: [], kept: true }, runId);
  }
});

test("W1-T18778 criterion 1: a lane that policy excludes reads nothing either, even when the draw would include it", async () => {
  const runId = runIds.find((id) => explorationSampleUnit({ ...CELL, taskType: "judge", runId: id, taskId: "W1-T1" }) < MOUNT_EXPLORATION_POLICY.fraction)!;
  const run = await resolve(runId, { taskType: "judge" });
  assert.deepEqual({ reads: run.reads, kept: run.kept }, { reads: 0, kept: true });
});

test("W1-T18778 criterion 2: a build inside the explored fraction reads the history once and still tries the other model", async () => {
  const run = await resolve(runIds.find(drawn)!);
  assert.equal(run.reads, 1);
  assert.deepEqual(run.steps, ["mount.exploration"]);
  assert.deepEqual(run.out.config.workerProviders?.enabled, ["codex"]);
});

test("W1-T18778 criterion 3: the share of builds explored stays the declared fraction, and the draw before the read is the decision's own", () => {
  const inside = runIds.filter(drawn);
  const share = inside.length / runIds.length;
  // Four standard deviations of a 5% draw over 4,000 runs are 1.4 points.
  assert.ok(Math.abs(share - MOUNT_EXPLORATION_POLICY.fraction) < 0.014, `explored share ${share}`);
  for (const runId of [...inside.slice(0, 50), ...runIds.filter((id) => !drawn(id)).slice(0, 50)]) {
    const decision = exploreMount({ ...CELL, cells, mounts, currentMount, runId, taskId: "W1-T1", enabledProviders: ["claude", "codex"] });
    assert.equal(decision.kind, drawn(runId) ? "explore" : "refusal", runId);
    if (decision.kind === "explore") assert.equal(decision.sampleUnit, unit(runId));
    else assert.equal(decision.reason, "outside-fraction");
  }
});
