import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify } from "yaml";
import {
  inboxDraftExampleFragmentYaml, lintDraftedFragment, lintDraftedFragmentWithRepair, relintRatificationFragment,
} from "#src/lib/inbox.js";
import { shardShapeViolations } from "#src/lib/task-linter.js";
import {
  loadPlan, loadPlanQuarantiningDuplicates, mergePlanBlobs,
  mergePlanBlobsQuarantiningDuplicates, parseTasksFromYaml, PlanBlobCache, PlanError,
} from "#src/lib/plan.js";
import { composeSecondaryPlan } from "#src/lib/task-lookup.js";
import { withTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const invalidValues: Array<[string, unknown]> = [
  ["mapping", { proof: "private record text" }],
  ["mapping", {}],
  ["list", ["private record text"]],
  ["list", []],
  ["number", 42],
  ["number", 0],
  ["boolean", true],
  ["boolean", false],
  ["string", "manual"],
  ["string", ""],
  ["string", "AUTO"],
  ["string", " auto "],
  ["string", "private record text\nsecond line"],
  ["string", "private record text".repeat(100)],
];

function record(id: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, title: `task ${id}`, repo: "remudero", type: "implement", ...fields };
}

function blob(label: string, ...records: Record<string, unknown>[]): { label: string; text: string } {
  return { label, text: stringify(records) };
}

function verifyError(id: string, kind: string): (error: unknown) => boolean {
  return error => {
    assert.ok(error instanceof PlanError);
    assert.equal(error.message, `task ${id}: invalid verify ${kind} (must be auto|human)`);
    return true;
  };
}

test("W1-T13460 criterion 1: invalid verify kinds refuse without record text and legal defaults stay unchanged", () => {
  for (const [kind, verify] of invalidValues) {
    const input = blob("input.yaml", record("TEST-T1", { verify }));
    assert.throws(() => parseTasksFromYaml(input.text, input.label), verifyError("TEST-T1", kind));

    // The inbox draft producer must still get the raw value so its shard-shape lint can guide repair.
    const draftViolations = lintDraftedFragment(input.text, "P-verify");
    assert.ok(draftViolations.some(violation => violation.check === "shard-shape"),
      `${kind} reaches inbox draft lint`);
    assert.ok(!draftViolations.some(violation => violation.check === "draft-parse"),
      `${kind} is not collapsed into draft-parse`);
  }
  const omitted = parseTasksFromYaml(blob("valid.yaml", record("TEST-T1")).text, "valid.yaml")[0]!;
  for (const verify of ["auto", "human", null]) {
    const parsed = parseTasksFromYaml(blob("valid.yaml", record("TEST-T1", { verify })).text, "valid.yaml")[0]!;
    assert.deepEqual(parsed, { ...omitted, verify: verify ?? "auto" });
  }
  assert.equal(omitted.verify, "auto");

  // Reproduce the reported producer path: manual is linted, then repaired before the draft retries.
  const dirtyDraft = inboxDraftExampleFragmentYaml().replace("verify: auto", "verify: manual");
  assert.notEqual(dirtyDraft, inboxDraftExampleFragmentYaml(), "fixture: the example draft has verify: auto");
  const repairedDraft = lintDraftedFragmentWithRepair(dirtyDraft, "P-verify", "STAMP: verify repair");
  assert.ok(repairedDraft.violations.every(violation => violation.check !== "draft-parse"));
  assert.ok(repairedDraft.repaired.includes("verify:NEW-1"), "the draft rung repairs the malformed verify");
  assert.match(repairedDraft.fragmentYaml, /verify: auto/);
});

test("lint parsing preserves malformed verify values for shard-shape diagnostics and draft repair", async () => {
  for (const [kind, verify] of invalidValues) {
    const task = parseTasksFromYaml(blob("lint.yaml", record("TEST-T1", { verify })).text, "lint.yaml",
      undefined, {}, "strict", "preserve-invalid")[0]!;
    assert.deepEqual(task.verify, verify, `${kind} stays available to lint`);
    assert.ok(shardShapeViolations(task).some(violation => violation.check === "shard-shape"),
      `${kind} reaches the shard-shape diagnostic`);

    // The `rmd approve` relint is the same class of draft reader: it refuses on the shape, not a parse error.
    const relinted = relintRatificationFragment(blob("approve.yaml", record("TEST-T1", { verify })).text, "P-verify");
    assert.equal(relinted.ok, false, `${kind} is refused on the approve path`);
    if (!relinted.ok) {
      assert.match(relinted.reason, /\[shard-shape\] task TEST-T1: verify must be "auto" or "human"/,
        `${kind} is named as a shard-shape defect on the approve path`);
      assert.doesNotMatch(relinted.reason, /draft-parse/, `${kind} is not collapsed into draft-parse on the approve path`);
    }
  }

  await withTempDir("lint-verify", dir => {
    const path = join(dir, "tasks.yaml");
    writeFileSync(path, blob(path, record("TEST-T1", { verify: "manual" })).text);
    const lintPlan = loadPlan(path, undefined, undefined, "preserve-invalid");
    assert.equal(lintPlan.tasks[0]!.verify as unknown, "manual");
    assert.throws(() => loadPlan(path), verifyError("TEST-T1", "string"));
  });
});

test("W1-T13460 criterion 2: a mapping verify quarantines its disk shard and dependents before ops composition", async () => {
  await withTempDir("verify-quarantine", dir => {
    const path = join(dir, "tasks.yaml");
    const shardDir = join(dir, "tasks.d");
    mkdirSync(shardDir);
    writeFileSync(path, blob(path, record("TEST-T1")).text);
    const badPath = join(shardDir, "bad.yaml");
    writeFileSync(badPath, blob(badPath, record("TEST-T2", { verify: { proof: "private record text" } })).text);
    writeFileSync(join(shardDir, "child.yaml"), blob("child", record("TEST-T3", { depends_on: ["TEST-T2"] })).text);
    writeFileSync(join(shardDir, "grandchild.yaml"), blob("grandchild", record("TEST-T4", { depends_on: ["TEST-T3"] })).text);
    writeFileSync(join(shardDir, "safe.yaml"), blob("safe", record("TEST-T5", { verify: "human", depends_on: ["TEST-T1"] })).text);

    assert.throws(() => loadPlan(path), verifyError("TEST-T2", "mapping"));
    const { plan, quarantined } = loadPlanQuarantiningDuplicates(path);
    assert.deepEqual(plan.tasks.map(task => task.id), ["TEST-T1", "TEST-T5"]);
    assert.deepEqual([...plan.byId.keys()], ["TEST-T1", "TEST-T5"]);
    assert.deepEqual(quarantined, [
      { id: "TEST-T2", files: [badPath], reason: "shard_invalid", error: "task TEST-T2: invalid verify mapping (must be auto|human)" },
      { id: "TEST-T3", files: [join(shardDir, "child.yaml")], reason: "depends_on_quarantined" },
      { id: "TEST-T4", files: [join(shardDir, "grandchild.yaml")], reason: "depends_on_quarantined" },
    ]);
    const ops = mergePlanBlobs([blob("ops/tasks.yaml", record("OPS-T1", { depends_on: ["TEST-T5"] }))], {}, { dependencyMode: "preserve-external" });
    const composed = composeSecondaryPlan(plan, ops);
    assert.equal(composed.outcome, "ok");
    if (composed.outcome === "ok") assert.deepEqual([...composed.secondaryIds], ["OPS-T1"]);
  });
});

test("W1-T13460 criterion 3: strict loading accepts the real public plan with at least one task per shard", () => {
  const shards = readdirSync(join(REPO_ROOT, "plan", "tasks.d"), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".yaml"));
  assert.ok(shards.length > 0, "the shard census must see the real plan");
  const plan = loadPlan(join(REPO_ROOT, "plan", "tasks.yaml"));
  assert.ok(plan.tasks.length >= shards.length, `${plan.tasks.length} tasks for ${shards.length} shard files`);
  assert.equal(plan.byId.size, plan.tasks.length);
  for (const task of plan.tasks) assert.ok(task.verify === "auto" || task.verify === "human", task.id);
});

test("W1-T13460 criterion 4: a-bad-verify-holds-out-one-shard-not-the-catalog in both quarantining loaders", async () => {
  await withTempDir("verify-invariant", dir => {
    const path = join(dir, "tasks.yaml");
    const shardDir = join(dir, "tasks.d");
    mkdirSync(shardDir);
    const badPath = join(shardDir, "bad.yaml");
    const healthy = [
      blob(path, record("TEST-T1")),
      blob(join(shardDir, "child.yaml"), record("TEST-T3", { depends_on: ["TEST-T2"] })),
      blob(join(shardDir, "grandchild.yaml"), record("TEST-T4", { depends_on: ["TEST-T3"] })),
      blob(join(shardDir, "safe.yaml"), record("TEST-T5", { verify: "human", depends_on: ["TEST-T1"] })),
    ];
    for (const input of healthy) writeFileSync(input.label, input.text);
    const valid = blob(badPath, record("TEST-T2", { verify: "auto" }));
    writeFileSync(badPath, valid.text);
    const original = loadPlan(path);
    assert.deepEqual(mergePlanBlobs([healthy[0]!, valid, ...healthy.slice(1)]), original);
    const expectedTasks = original.tasks.filter(task => ["TEST-T1", "TEST-T5"].includes(task.id));
    const expected = { tasks: expectedTasks, byId: new Map(expectedTasks.map(task => [task.id, task])) };
    const cache = new PlanBlobCache();
    for (const [kind, verify] of invalidValues) {
      const bad = blob(badPath, record("TEST-T2", { verify }));
      writeFileSync(badPath, bad.text);
      const inputs = [healthy[0]!, bad, ...healthy.slice(1)];
      assert.throws(() => mergePlanBlobs(inputs), verifyError("TEST-T2", kind));
      for (const loaded of [
        loadPlanQuarantiningDuplicates(path),
        mergePlanBlobsQuarantiningDuplicates(inputs),
        mergePlanBlobsQuarantiningDuplicates(inputs, cache),
        mergePlanBlobsQuarantiningDuplicates(inputs, cache),
      ]) {
        assert.deepEqual(loaded.plan, expected);
        assert.deepEqual(loaded.quarantined.map(row => [row.id, row.reason]), [
          ["TEST-T2", "shard_invalid"], ["TEST-T3", "depends_on_quarantined"], ["TEST-T4", "depends_on_quarantined"],
        ]);
        assert.equal(loaded.quarantined[0]!.error, `task TEST-T2: invalid verify ${kind} (must be auto|human)`);
        assert.deepEqual(loaded.quarantined[0]!.files, [badPath]);
      }
    }
    writeFileSync(badPath, valid.text);
    assert.deepEqual(loadPlanQuarantiningDuplicates(path), { plan: original, quarantined: [] });
    assert.deepEqual(mergePlanBlobsQuarantiningDuplicates([healthy[0]!, valid, ...healthy.slice(1)], cache), { plan: original, quarantined: [] });
    const badMonolith = blob(path, record("TEST-T1", { verify: false }));
    writeFileSync(path, badMonolith.text);
    assert.throws(() => loadPlanQuarantiningDuplicates(path), verifyError("TEST-T1", "boolean"));
    assert.throws(() => mergePlanBlobsQuarantiningDuplicates([badMonolith]), verifyError("TEST-T1", "boolean"));
  });
});
