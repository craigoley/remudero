import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { loadPlanAtRefAsync, loadPlanFromYaml, MOVED_FROM_VALUE, parseTasksFromYaml, PlanError, type Plan } from "#src/lib/plan.js";
import { createPlanRevisionStore } from "#src/lib/plan-revision-store.js";
import * as taskLookup from "#src/lib/task-lookup.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

const { composeSecondaryPlan } = taskLookup;

function makePlan(prefix: string, count: number): Plan {
  const rows = Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index + 1}`, title: `Task ${index + 1}`, repo: "remudero", type: "implement",
  }));
  return loadPlanFromYaml(JSON.stringify(rows), prefix);
}

function appendTask(plan: Plan, prefix: string) {
  const task = makePlan(prefix, 1).tasks[0]!;
  plan.tasks.push(task);
  plan.byId.set(task.id, task);
  return task;
}

test("W1-T14232 criterion 1: only the changed and added tasks are parsed after a snapshot change", () => {
  const primary = makePlan("W1-A", 2_000);
  const secondary = makePlan("OPS-A", 20);
  assert.equal(composeSecondaryPlan(primary, secondary).outcome, "ok");

  let before = taskLookup.snapshotParsedTaskCount();
  primary.tasks[5]!.title = "Retitled in place";
  assert.equal(composeSecondaryPlan(primary, secondary).outcome, "ok");
  assert.equal(taskLookup.snapshotParsedTaskCount() - before, 1);

  before = taskLookup.snapshotParsedTaskCount();
  appendTask(primary, "W1-ADDED");
  for (const index of [50, 500, 1_999]) primary.tasks[index]!.title = "Revised title";
  assert.equal(composeSecondaryPlan(primary, secondary).outcome, "ok");
  assert.equal(taskLookup.snapshotParsedTaskCount() - before, 4);

  const parses = taskLookup.snapshotParseCount();
  primary.tasks.reverse();
  const reordered = composeSecondaryPlan(primary, secondary);
  assert.equal(reordered.outcome, "ok");
  assert.equal(reordered.plan.tasks[0]!.id, primary.tasks[0]!.id);
  assert.equal(taskLookup.snapshotParseCount(), parses, "an unseen order of already verified records needs no parse");
});

test("W1-T14232 criterion 2: refusals stay malformed and retain none of the failed batch's task verdicts", () => {
  const primary = makePlan("W1-B", 4);
  const secondary = makePlan("OPS-B", 2);
  const compose = () => composeSecondaryPlan(primary, secondary).outcome;
  assert.equal(compose(), "ok");

  const first = primary.tasks[0]!;
  first.not_before = "not a date";
  assert.equal(compose(), "malformed");
  assert.equal(compose(), "malformed");
  delete first.not_before;
  Object.assign(first, { precondition: { read: ["rm", "-rf"] } });
  assert.equal(compose(), "malformed");
  assert.equal(compose(), "malformed");
  delete first.precondition;
  assert.equal(compose(), "ok");

  const kept = primary.tasks[1]!;
  const beforeDuplicate = taskLookup.snapshotParsedTaskCount();
  Object.defineProperty(first, "toJSON", {
    configurable: true, value: () => ({ ...first, id: kept.id }),
  });
  assert.equal(compose(), "malformed", "a newly parsed record repeats the serialized id of a kept record");
  assert.equal(taskLookup.snapshotParsedTaskCount() - beforeDuplicate, 1);
  Reflect.deleteProperty(first, "toJSON");
  first.id = kept.id;
  assert.equal(compose(), "malformed", "the live task ids must also be unique");
  first.id = "W1-B1";
  assert.equal(compose(), "ok");

  first.title = "Edited before the refusal";
  primary.tasks[2]!.title = "Also edited before the refusal";
  const added = appendTask(primary, "W1-BAD");
  Object.assign(added, { risk: "unknown" });
  const before = taskLookup.snapshotParsedTaskCount();
  assert.equal(compose(), "malformed");
  assert.equal(taskLookup.snapshotParsedTaskCount() - before, 3);
  assert.equal(compose(), "malformed");
  assert.equal(taskLookup.snapshotParsedTaskCount() - before, 3, "the refused snapshot is kept");

  added.risk = kept.risk;
  assert.equal(compose(), "ok");
  assert.equal(taskLookup.snapshotParsedTaskCount() - before, 6, "all three records are parsed again after correction");
});

test("W1-T14232 criterion 3: only retained snapshots keep task verdicts alive", () => {
  const compose = (primary: Plan) => composeSecondaryPlan(primary, makePlan("OPS-C", 1)).outcome;
  for (let index = 0; index < 5; index++) assert.equal(compose(makePlan(`W1-C${index}-`, 2)), "ok");
  assert.equal(taskLookup.keptTaskVerdictCount(), 7, "three primaries and the refreshed secondary each retain their tasks");

  const before = taskLookup.snapshotParsedTaskCount();
  assert.equal(compose(makePlan("W1-C0-", 2)), "ok");
  assert.equal(taskLookup.snapshotParsedTaskCount() - before, 2, "the evicted primary's records need fresh verdicts");
  assert.equal(taskLookup.keptTaskVerdictCount(), 7);

  const edited = makePlan("W1-C0-", 2);
  edited.tasks[0]!.title = "One changed record in the new snapshot";
  assert.equal(compose(edited), "ok");
  assert.equal(taskLookup.keptTaskVerdictCount(), 6, "two kept snapshots share a task's verdict");
});

const MONOLITH = "plan/tasks.yaml";
const SHARD = "plan/tasks.d/edited.yaml";

function commitPlanFiles(repo: GitRepo, files: Record<string, string>): void {
  for (const [relPath, text] of Object.entries(files)) {
    const path = join(repo.dir, relPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  repo.git("add", "--", ...Object.keys(files));
  repo.git("commit", "-qm", "plan revision");
}

function readOpsPlan(repo: GitRepo, store: ReturnType<typeof createPlanRevisionStore>): Plan {
  const commit = repo.git("rev-parse", "HEAD");
  return store.adopt({ key: commit, commit, repoDir: "", relPath: "" }, [
    { label: "tasks.yaml", text: repo.git("show", `${commit}:${MONOLITH}`) },
    { label: "tasks.d/edited.yaml", text: repo.git("show", `${commit}:${SHARD}`) },
  ]).plan;
}

/** Whole-list verdict and an independent projection for these fixtures' pending moves and direct ops edges. */
function wholePlanComposition(primary: Plan, secondary: Plan) {
  const publicTasks = primary.tasks;
  const opsTasks = secondary.tasks;
  try {
    for (const tasks of [publicTasks, opsTasks]) {
      if (parseTasksFromYaml(JSON.stringify(tasks), "whole-plan verdict").length !== tasks.length) return { outcome: "malformed" };
    }
  } catch (error) {
    if (error instanceof PlanError) return { outcome: "malformed" };
    throw error;
  }
  const publicIds = new Set(publicTasks.map(task => task.id));
  const pending = opsTasks.filter(task => publicIds.has(task.id) && MOVED_FROM_VALUE.test(task.moved_from ?? ""));
  const pendingMoveIds = new Set(pending.map(task => task.id));
  const opsOnly = opsTasks.filter(task => !publicIds.has(task.id));
  const catalogIds = new Set([...publicTasks, ...opsOnly].map(task => task.id));
  const held = new Map<string, taskLookup.CompositionHold>();
  for (const task of opsOnly) {
    for (const dependency of task.depends_on) {
      if (!catalogIds.has(dependency)) {
        held.set(task.id, { reason: "invalid_cross_catalog_dependency", task: task.id, dependsOn: dependency });
        break;
      }
    }
  }
  const secondaryIds = new Set(opsOnly.filter(task => !held.has(task.id)).map(task => task.id));
  const ids = [...publicTasks.filter(task => !pendingMoveIds.has(task.id)).map(task => task.id), ...secondaryIds];
  return { outcome: "ok", ids, secondaryIds, pendingMoveIds, held };
}

const publicShard = (title: string) => `- id: W1-T14232
  title: "${title}: keep # in a quoted title"
  repo: remudero
  type: implement
  depends_on: [W1-T14231]
  dispatch_hold: true
  verify: human
`;
const opsShard = (dependency: string) => `- id: OPS-T14232
  title: "Ops: keep # in a quoted title"
  repo: remudero
  type: implement
  depends_on: [${dependency}]
`;

test("W1-T14232 criterion 4: committed public and ops revisions compose like the whole-plan YAML verdict", async t => {
  const publicRepo = gitRepo({ scope: t });
  const opsRepo = gitRepo({ scope: t });
  const opsStore = createPlanRevisionStore({ strict: true, yamlLogLevel: "error", dependencyMode: "preserve-external" });
  commitPlanFiles(publicRepo, {
    [MONOLITH]: `- id: W1-T14230
  title: |-
    Public: keep # in a block title
  repo: remudero
  type: implement
  acceptance:
    - claim: "Retain punctuation: # in a claim"
      proof: "unit test: fixture claim"
  not_before: '2099-12-31T00:00:00Z'
  precondition:
    read: [status, --json]
    expect: "ready: # confirmed"
- id: W1-T14231
  title: Pending move
  repo: remudero
  type: implement
`,
    [SHARD]: publicShard("Before"),
  });
  commitPlanFiles(opsRepo, {
    [MONOLITH]: `- id: W1-T14231
  title: Pending move in ops
  repo: remudero
  type: implement
  moved_from: remudero@${publicRepo.git("rev-parse", "HEAD")}
- id: OPS-T14230
  title: Depends on public work
  repo: remudero
  type: implement
  depends_on: [W1-T14230]
`,
    [SHARD]: opsShard("W1-T99999"),
  });

  const compare = async () => {
    const primary = await loadPlanAtRefAsync(publicRepo.dir, MONOLITH, "HEAD");
    const secondary = readOpsPlan(opsRepo, opsStore);
    const expected = wholePlanComposition(primary, secondary);
    const actual = composeSecondaryPlan(primary, secondary);
    assert.equal(actual.outcome, "ok");
    const { outcome, plan, secondaryIds, pendingMoveIds, held } = actual;
    assert.deepEqual({ outcome, ids: plan.tasks.map(task => task.id), secondaryIds, pendingMoveIds, held }, expected);
    assert.deepEqual([...pendingMoveIds], ["W1-T14231"]);
    return held;
  };

  const first = await compare();
  assert.deepEqual(first.get("OPS-T14232"), {
    reason: "invalid_cross_catalog_dependency", task: "OPS-T14232", dependsOn: "W1-T99999",
  });
  commitPlanFiles(publicRepo, { [SHARD]: publicShard("After") });
  commitPlanFiles(opsRepo, { [SHARD]: opsShard("W1-T14230") });
  const before = taskLookup.snapshotParsedTaskCount();
  assert.equal((await compare()).size, 0);
  assert.equal(taskLookup.snapshotParsedTaskCount() - before, 2, "one changed record per catalog is parsed");
});
