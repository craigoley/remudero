import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gateGardenSpec, loadGateProbes, type GateGardenAction } from "#src/lib/gate-gardener.js";
import type { GardenCheckout, GardenLandOpts, GardenLandResult, GardenerDeps } from "#src/lib/gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const probes = await loadGateProbes(REPO_ROOT);
const url = "https://github.com/fixture/gates/pull/1";

async function landing(t: TestContext, refused: readonly number[], async: boolean) {
  const { dir } = ownedFixtureDir(t, "gate-partial-refusal");
  mkdirSync(join(dir, "test"));
  const expiresAt = Date.now() + 3 * 86_400_000;
  const actions: GateGardenAction[] = ["first", "middle", "last"].map((name) => {
    const file = `test/${name}.test.ts`;
    writeFileSync(join(dir, file), 'import { test } from "node:test";\ntest("fixture", () => {});\n');
    return { class: "defuse", target: file, file, reason: "a fixture crosses its deadline",
      edit: { kind: "defuse", leadDays: 21, urgent: true,
        finding: { file, line: 1, stamp: new Date(expiresAt - 14 * 86_400_000).toISOString(),
          field: "at", threshold: "14 days", expiresAt, daysLeft: 3 } } };
  });
  const rows: Array<{ step: string; data?: Record<string, unknown> }> = [];
  const workspace = {
    root: dir, branch: "run-unfiled-1797805052718", dispose: () => {},
    land: (opts: GardenLandOpts) => {
      assert.equal(opts.paths.length, actions.length);
      const result: GardenLandResult = refused.length
        ? { opened: url, refused: refused.map((index) => ({ path: opts.paths[index]!, reason: "plan-PR preflight refused this shard" })) }
        : url;
      return async ? Promise.resolve(result) : result;
    },
  } as unknown as GardenCheckout;
  const deps: GardenerDeps = { repoRoot: dir, stateDir: join(dir, "state"), openWorkspace: () => workspace,
    log: (step, data) => { rows.push({ step, data }); } };
  // Start with admitted drafts; this test exercises the checkout's later per-path landing result.
  const spec = gateGardenSpec(deps, probes, { admissionViolations: () => [] });
  const plan = { acting: ["defuse" as const], actions };
  const change = spec.apply(workspace, plan, {}, ["W1-T999971", "W1-T999972", "W1-T999973"]);
  assert.ok(change);
  assert.deepEqual(rows, [], "applying the actions has not filed anything yet");
  assert.equal(await workspace.land(change), url, "the wrapper preserves the opened PR URL");
  assert.deepEqual(rows, actions.flatMap((action, index) => refused.includes(index) ? [] : [{
    step: "gate_garden.defuse_filed",
    data: { file: action.file, line: 1, crossingDate: new Date(expiresAt).toISOString(), leadDays: 21 },
  }]), "each filed row identifies an action whose own shard the landing carried");
}

test("a partially refused gate-garden landing logs filed only for the actions it carried", async (t) => {
  for (const async of [false, true]) {
    for (const refused of [[0], [2], [0, 2]]) {
      await t.test(`${async ? "awaited" : "synchronous"} landing refuses ${refused.join(",")}`, (t) => landing(t, refused, async));
    }
  }
});

test("a fully landed gate-garden landing logs one filed row per action", async (t) => {
  for (const async of [false, true]) {
    await t.test(`${async ? "awaited" : "synchronous"} landing`, (t) => landing(t, [], async));
  }
});
