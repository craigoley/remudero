import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { classifyGardenerStep } from "#src/lib/gardener-overseer.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { rankingPath } from "#src/lib/queue-judge-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runRegisteredGardenPass, type GardenBuildContext } from "#test/helpers/run-task-test.js";

test("W1-T19563: queue-judge.gardener_failed no longer recurs", async (t) => {
  const { dir: root } = gitRepo({ scope: t });
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "plan"));
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  const pending = join(stateDir, "queue-judge-ops-landing.json");
  mkdirSync(pending);
  const ctx: GardenBuildContext = {
    config: { root, claudeBin: "/bin/true" } as GardenBuildContext["config"],
    repoRoot: root, owner: "acme", repo: "remudero",
    log: (step, extra) => appendLedger(join(stateDir, "ledger.ndjson"), {
      run_id: "GARDEN-queue-judge-recovery", task_id: "GARDENER", ...extra, step,
    }),
    raiseDuplicate: () => assert.fail("an empty queue must perform no external effect"),
  };

  assert.equal(await runRegisteredGardenPass("queue-judge", [], ctx), 1);
  // Restore the file consumed by production settlement, then exercise subsequent passes.
  // This proves recovery from this read error, not the cause of historical ledger events.
  rmdirSync(pending);
  writeFileSync(pending, "[]\n");
  for (let pass = 0; pass < 2; pass++) {
    assert.equal(await runRegisteredGardenPass("queue-judge", [], ctx), 0);
  }
  const ledger = readLedgerUnionRecordsSync(stateDir, {
    step: "queue-judge.gardener_failed", refuseIncomplete: true,
  });
  assert.ok(ledger.ok);
  assert.equal(ledger.rows.length, 1, "successful retries must retain only the original failure");
  assert.match(String(ledger.rows[0]!.error), /EISDIR/);
  assert.deepEqual(classifyGardenerStep(ledger.rows[0]!.step), { name: "queue-judge", kind: "failed" });
});

test("W1-T19563: the symptom is still recorded when its failure occurs", async (t) => {
  for (const stage of ["inventory", "settlement"] as const) {
    await t.test(stage, async (t) => {
      const { dir: root } = gitRepo({ scope: t });
      const stateDir = join(root, "state");
      mkdirSync(stateDir);
      mkdirSync(join(root, "plan"));
      writeFileSync(join(root, "plan/tasks.yaml"), stage === "inventory" ? "[invalid yaml" : "[]\n");
      // The settlement reader consumes this durable pending-prediction file after the inventory pass.
      if (stage === "settlement") mkdirSync(join(stateDir, "queue-judge-ops-landing.json"));
      const ctx: GardenBuildContext = {
        config: { root, claudeBin: "/bin/true" } as GardenBuildContext["config"],
        repoRoot: root, owner: "acme", repo: "remudero",
        log: (step, extra) => appendLedger(join(stateDir, "ledger.ndjson"), {
          run_id: "GARDEN-queue-judge-test", task_id: "GARDENER", ...extra, step,
        }),
        raiseDuplicate: () => assert.fail("a failed read must perform no external effect"),
      };

      assert.equal(await runRegisteredGardenPass("queue-judge", [], ctx), 1);
      const ledger = readLedgerUnionRecordsSync(stateDir, {
        step: "queue-judge.gardener_failed", refuseIncomplete: true,
      });
      assert.ok(ledger.ok);
      assert.equal(ledger.rows.length, 1);
      assert.match(String(ledger.rows[0]!.error), stage === "inventory" ? /YAML|flow|parse/i : /EISDIR/);
      assert.deepEqual(classifyGardenerStep(ledger.rows[0]!.step), { name: "queue-judge", kind: "failed" });
      assert.equal(existsSync(rankingPath(stateDir)), false);
    });
  }
});
