import assert from "node:assert/strict";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { explorationSampleUnit, MOUNT_EXPLORATION_POLICY, resolveMountExplorationDispatch } from "#src/lib/mount-exploration.js";
import type { Mount, Mounts } from "#src/lib/mounts.js";

// W1-T17188: a dispatch drawn into the exploration sample whose cell cannot be compared used to return its own mount
// and write nothing, so the ledger could not say which guard kept the router from ever exploring.

const CELL = { taskType: "implement", risk: "medium", taskClass: "src" };
const CELL_KEY = "implement::medium::src";
const currentMount = { model: "claude-sonnet-5", effort: "high", maxTurns: 80, contextBudget: 120_000 } as Mount;
const mounts = {
  mounts: {}, tiers: { "claude-sonnet-5": 2 },
  capabilities: { claude: { "claude-sonnet-5": "balanced" }, claudeCandidates: { balanced: ["claude-sonnet-5"] },
    codex: { balanced: { high: ["gpt-5.5"] } } },
} as unknown as Mounts;
type Cells = Awaited<ReturnType<Parameters<typeof resolveMountExplorationDispatch>[1]["loadCells"]>>;
const arm = (provider: string, servedModel: string, n: number) => ({
  armKey: `${provider}::${servedModel}::high`, cellKey: CELL_KEY, type: "implement", risk: "medium", taskClass: "src",
  provider, servedModel, effort: "high", n,
});
const cellWith = (arms: ReturnType<typeof arm>[]) =>
  [{ cellKey: CELL_KEY, type: "implement", risk: "medium", taskClass: "src", arms, comparisons: [] }] as unknown as Cells;

const runIds = Array.from({ length: 4_000 }, (_, i) => `W1-T1-${1_798_000_000_000 + i * 7_919}`);
const drawnFor = (over: Partial<typeof CELL> = {}) =>
  runIds.find((runId) => explorationSampleUnit({ ...CELL, ...over, runId, taskId: "W1-T1" }) < MOUNT_EXPLORATION_POLICY.fraction)!;
const outside = runIds.find((runId) => explorationSampleUnit({ ...CELL, runId, taskId: "W1-T1" }) >= MOUNT_EXPLORATION_POLICY.fraction)!;

async function resolve(runId: string, cells: Cells, over: Partial<typeof CELL> = {}) {
  const config = { root: "/state-root", workerProviders: { enabled: ["claude", "codex"] } } as unknown as Config;
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  const out = await resolveMountExplorationDispatch(
    { ...CELL, ...over, currentMount, config, runId, taskId: "W1-T1", enabledProviders: ["claude", "codex"] },
    { loadCells: async () => cells, loadMountsTable: () => mounts, log: (step, fields) => { rows.push({ step, fields }); } });
  return { out, rows, keptMount: out.mount === currentMount, keptConfig: out.config === config };
}

// Each cell population trips exactly one of the four guards that mean the cell has nothing to compare.
const UNCOMPARABLE: [string, Cells][] = [
  ["missing-cell", [] as unknown as Cells],
  ["unmatched-arms", cellWith([arm("claude", "claude-sonnet-5", 200)])],
  ["on-policy-arm-missing", cellWith([arm("claude", "claude-opus-9", 200), arm("codex", "gpt-4", 25)])],
  ["runner-up-unavailable", cellWith([arm("claude", "claude-sonnet-5", 200), arm("claude", "claude-opus-9", 25)])],
];

test("W1-T17188 criterion 1: a drawn dispatch refused for each of the four cell guards writes one mount.exploration.refused row naming the guard and the cell", async () => {
  const runId = drawnFor();
  for (const [reason, cells] of UNCOMPARABLE) {
    const run = await resolve(runId, cells);
    assert.deepEqual(run.rows, [{
      step: "mount.exploration.refused",
      fields: { run_id: runId, reason, cell: CELL_KEY, risk: "medium", class: "src" },
    }], reason);
  }
});

test("W1-T17188 criterion 2: an excluded-risk, excluded-lane or outside-fraction refusal writes no row, an exploration writes its one row, and a refusal keeps the mount and config it was given", async () => {
  const comparable = cellWith([arm("claude", "claude-sonnet-5", 200), arm("codex", "gpt-5.5", 25)]);
  const quiet = [
    await resolve(drawnFor({ risk: "high" }), comparable, { risk: "high" }),
    await resolve(drawnFor({ taskType: "judge" }), comparable, { taskType: "judge" }),
    await resolve(outside, comparable),
  ];
  for (const run of quiet) assert.deepEqual({ rows: run.rows, keptMount: run.keptMount, keptConfig: run.keptConfig },
    { rows: [], keptMount: true, keptConfig: true });

  const explored = await resolve(drawnFor(), comparable);
  assert.deepEqual(explored.rows.map((row) => row.step), ["mount.exploration"]);
  assert.equal(explored.keptMount, false);

  for (const [reason, cells] of UNCOMPARABLE) {
    const run = await resolve(drawnFor(), cells);
    assert.deepEqual({ keptMount: run.keptMount, keptConfig: run.keptConfig }, { keptMount: true, keptConfig: true }, reason);
  }
});
