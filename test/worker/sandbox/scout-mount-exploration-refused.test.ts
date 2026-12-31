import assert from "node:assert/strict";
import { test } from "node:test";
import { explorationSampleUnit, resolveMountExplorationDispatch } from "#src/lib/mount-exploration.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import type { MountHeadroomCell } from "#src/lib/mount-recommender.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const mounts = loadMounts(mountsPath(REPO_ROOT));

async function dispatch(taskType: string, risk: string, provider: string, model: string) {
  const cellKey = `${taskType}::${risk}::src`;
  const currentMount = { model: "sonnet", effort: "high", maxTurns: 80, contextBudget: 120_000 };
  const config = { root: REPO_ROOT, claudeBin: "claude" };
  const identity = { taskType, risk, taskClass: "src", taskId: "W1-T20153" };
  let runId = "";
  for (let i = 0; ; i++) {
    runId = `W1-T20153-${i}`;
    if (explorationSampleUnit({ ...identity, runId }) < 0.05) break;
  }
  const arms = [["claude", mounts.capabilities!.claudeAliasLead!.balanced], [provider, model]].map(([p, m], i) => ({
    cellKey, armKey: `${p}::${m}::high`, provider: p, servedModel: m, effort: "high", n: 200 - i * 100,
    outcomes: { passing: 200 - i * 100, blockedCi: 0, redispatched: 0 },
    costP50: null, costP90: null, costMax: null, costPerCompletedTaskUsd: null,
  }));
  const cells: MountHeadroomCell[] = [{ cellKey, type: taskType, risk, taskClass: "src", arms, comparisons: [] }];
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  const out = await resolveMountExplorationDispatch({ ...identity, runId, currentMount, config, enabledProviders: ["claude", "codex"] }, {
    loadCells: async () => cells,
    loadMountsTable: () => mounts,
    log: (step, fields) => { rows.push({ step, fields }); },
  });
  return { out, rows, currentMount, config, runId, cellKey };
}

test("W1-T20153: mount.exploration.refused no longer recurs", async () => {
  for (const [taskType, risk] of [["implement", "medium"], ["recon", "low"]]) {
    for (const [provider, model] of [
      ["claude", mounts.capabilities!.claudeCandidates!.balanced[0]],
      ["codex", mounts.capabilities!.codex.balanced.high[0]],
    ]) {
      const run = await dispatch(taskType, risk, provider, model);
      assert.deepEqual(run.rows.map(row => row.step), ["mount.exploration"]);
      assert.equal(run.rows[0].fields.explored_arm, `${provider}::${model}::high`);
      assert.deepEqual(run.out.config.workerProviders?.enabled, [provider]);
      if (provider === "codex") assert.equal(run.out.config.workerProviders?.codexModel, model);
      else assert.equal(run.out.mount.model, model);
    }
  }
});

test("W1-T20153: the symptom is still recorded when its failure occurs", async () => {
  // Claude step-up attempts are produced in these same cells and may not be explored upward.
  for (const [provider, model] of [["claude", mounts.capabilities!.claudeCandidates!.frontier[0]]]) {
    const run = await dispatch("implement", "medium", provider, model);
    assert.deepEqual(run.rows, [{ step: "mount.exploration.refused", fields: {
      run_id: run.runId, reason: "runner-up-unavailable", cell: run.cellKey, risk: "medium", class: "src",
    } }]);
    assert.equal(run.out.mount, run.currentMount);
    assert.equal(run.out.config, run.config);
  }
});
