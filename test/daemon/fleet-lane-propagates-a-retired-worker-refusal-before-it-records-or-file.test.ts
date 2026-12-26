import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fleetLaneStorePath, triageFleetLaneAsync, writeClassificationSnapshot } from "#src/lib/fleet-lane.js";
import { runInWorkerSpawnScope, WorkerSpawnRetiredError, type WorkerSpawnScope } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const RETIRED = "drain lock released; the successor owns this work";
const EXISTING_STORE = '{"proof-debt:W1-T2":{"decision":"merge","ts":"2026-12-24T00:00:00.000Z"}}\n';
const FOLLOWUPS = [
  { id: "followup:W1-T6000-run:2026-12-24T00:00:00.000Z:0", summary: "explain the worker timeout" },
  { id: "followup:W1-T6000-run:2026-12-24T00:01:00.000Z:0", summary: "document how long the worker waits" },
];

function lane(t: TestContext, findings: Array<{ id: string; summary?: string }>) {
  const { dir: stateDir } = ownedFixtureDir(t, "retired-fleet-lane-decisions");
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const storePath = fleetLaneStorePath(stateDir);
  writeFileSync(ledgerPath, "");
  writeFileSync(storePath, EXISTING_STORE);
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({
    proposals: findings.map(({ id, summary = id }) => ({ id, summary, evidenceAnchors: [] })),
  }));
  writeFileSync(join(stateDir, "inbox-drafts.json"), JSON.stringify(Object.fromEntries(findings.map(({ id }) =>
    [id, { proposalId: id, fragmentYaml: "[]", stampLine: "", anchorFingerprint: "" }]))));
  writeClassificationSnapshot(stateDir, findings.map(({ id }) => ({ proposalId: id, state: "ready" })));
  const approved: string[] = [];
  const deps = { stateDir, ledgerPath, mergedLastDay: () => 5, approve: (id: string) => void approved.push(id) };
  const decisionRows = () => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { step: string })
    .filter(({ step }) => step.startsWith("fleet_lane.") || step === "panel.proposal_declined");
  return { deps, approved, storePath, decisionRows };
}

test("a retired pass records no merge decision for a shared-subject finding", async (t) => {
  const { deps, storePath, decisionRows } = lane(t, [
    { id: "adoption:field-no-writer:src/lib/plan.ts:context" },
    { id: "adoption:export-no-caller:src/lib/plan.ts:loadPlanAtRef" },
  ]);

  await assert.rejects(runInWorkerSpawnScope({ retiredBy: RETIRED }, () => triageFleetLaneAsync(deps)),
    { name: "WorkerSpawnRetiredError", reason: RETIRED });
  assert.equal(readFileSync(storePath, "utf8"), EXISTING_STORE);
  assert.deepEqual(decisionRows(), []);
});

test("a judge the retired daemon withheld rethrows the typed refusal and writes no sameness row", async (t) => {
  const { deps, approved, storePath, decisionRows } = lane(t, FOLLOWUPS);
  const refusal = new WorkerSpawnRetiredError(RETIRED);
  const scope: WorkerSpawnScope = {};
  const pass = runInWorkerSpawnScope(scope, () => triageFleetLaneAsync({
    ...deps,
    sameFinding: async () => {
      scope.retiredBy = RETIRED;
      throw refusal;
    },
  }));

  await assert.rejects(pass, (error) => error === refusal);
  assert.equal(readFileSync(storePath, "utf8"), EXISTING_STORE);
  assert.deepEqual(decisionRows(), []);
  assert.deepEqual(approved, []);
});

for (const answer of ["unavailable", "same"] as const) {
  test(`a sameness judge returning ${answer} after retirement records nothing`, async (t) => {
    const { deps, storePath, decisionRows } = lane(t, FOLLOWUPS);
    const scope: WorkerSpawnScope = {};
    const pass = runInWorkerSpawnScope(scope, () => triageFleetLaneAsync({
      ...deps,
      sameFinding: async () => {
        scope.retiredBy = RETIRED;
        return answer;
      },
    }));

    await assert.rejects(pass, WorkerSpawnRetiredError);
    assert.equal(readFileSync(storePath, "utf8"), EXISTING_STORE);
    assert.deepEqual(decisionRows(), []);
  });
}

test("a retired pass hands no finding to approve and writes no file decision", async (t) => {
  const { deps, approved, storePath, decisionRows } = lane(t, [{ id: "proof-debt:W1-T3" }]);
  let retiredBy: string | undefined;
  const pass = triageFleetLaneAsync({
    ...deps,
    retiredBy: () => retiredBy,
    mergedLastDay: async () => {
      retiredBy = RETIRED;
      return 5;
    },
  });

  await assert.rejects(pass, WorkerSpawnRetiredError);
  assert.deepEqual(approved, []);
  assert.equal(readFileSync(storePath, "utf8"), EXISTING_STORE);
  assert.deepEqual(decisionRows(), []);
});
