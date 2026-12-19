import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import { loadPlan, loadPlanQuarantiningDuplicates, parseTasksFromYaml, PlanError } from "#src/lib/plan.js";
import { withTempDir } from "#src/lib/tmp.js";

const record = (id: string, fields: Record<string, unknown> = {}) => ({
  id, title: "verify validation fixture", repo: "remudero", type: "implement", ...fields,
});

test("parseTasksFromYaml refuses a task whose verify is neither auto nor human", () => {
  for (const verify of ["manual", "AUTO", "", " auto ", 42, false, NaN, Infinity, -Infinity]) {
    const text = stringify([record("TEST-T1", { verify })]);
    assert.throws(() => parseTasksFromYaml(text, "draft.yaml"), (error: unknown) => {
      assert.ok(error instanceof PlanError);
      assert.equal(error.message,
        `task TEST-T1: invalid verify ${typeof verify} ${typeof verify === "string" ? JSON.stringify(verify) : String(verify)} (must be auto|human)`);
      return true;
    });
  }
});

test("a shard whose verify is unknown is quarantined while its sibling shards still load", async () => {
  await withTempDir("parse-verify", dir => {
    const path = join(dir, "tasks.yaml");
    const shards = join(dir, "tasks.d");
    mkdirSync(shards);
    writeFileSync(path, "[]\n");
    const badPath = join(shards, "bad.yaml");
    writeFileSync(badPath, stringify([record("TEST-T1", { verify: "manual" })]));
    writeFileSync(join(shards, "auto.yaml"), stringify([record("TEST-T2", { verify: "auto" })]));
    writeFileSync(join(shards, "human.yaml"), stringify([record("TEST-T3", { verify: "human" })]));
    writeFileSync(join(shards, "absent.yaml"), stringify([record("TEST-T4")]));

    const { plan, quarantined } = loadPlanQuarantiningDuplicates(path);
    assert.deepEqual([...plan.byId.keys()].sort(), ["TEST-T2", "TEST-T3", "TEST-T4"]);
    assert.deepEqual(plan.tasks.map(task => [task.id, task.verify]).sort(), [
      ["TEST-T2", "auto"], ["TEST-T3", "human"], ["TEST-T4", "auto"],
    ]);
    assert.deepEqual(quarantined, [{
      id: "TEST-T1", files: [badPath], reason: "shard_invalid",
      error: 'task TEST-T1: invalid verify string "manual" (must be auto|human)',
    }]);
    const lintPlan = loadPlan(path, undefined, undefined, "keep-raw");
    assert.equal(lintPlan.byId.get("TEST-T1")!.verify, "manual",
      "the production lint loader still sees the invalid value so its shape lint can report it");
  });
});

test("parseTasksFromYaml parses verify auto, verify human and an absent verify to the same task as before", () => {
  for (const fields of [{ verify: "auto" }, { verify: "human" }, {}, { verify: null }]) {
    const text = stringify([record("TEST-T1", {
      depends_on: ["TEST-T2"], risk: "low", priority: 0.5, status: "blocked", attempts: 2,
      files: ["src/lib/plan.ts"], acceptance: [{ claim: "fixture", proof: "unit test: fixture" }],
      ...fields,
    })]);
    const previous = parseTasksFromYaml(text, "valid.yaml", undefined, {}, "strict", "keep-raw");
    const parsed = parseTasksFromYaml(text, "valid.yaml");
    assert.deepEqual(parsed, previous);
    assert.equal(parsed[0]!.verify, fields.verify === "human" ? "human" : "auto");
  }
});
