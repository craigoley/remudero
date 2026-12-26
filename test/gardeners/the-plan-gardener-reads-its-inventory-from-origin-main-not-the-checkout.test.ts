import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { planCandidates, planGardenSpec, type PlanOpsRead } from "#src/lib/plan-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const localTask = "W1-T1";
const dependency = "W1-T2";
const dependent = "W1-T3";

function record(id: string, dependencies: string[] = []): string {
  return `- id: ${id}
  title: Implement ${id}
  repo: remudero
  type: implement
  status: queued
  verify: auto
  depends_on: [${dependencies.join(", ")}]
  files: [src/${id}.ts]
  acceptance:
    - claim: A unique literal is present
      proof: 'grep: never-implemented-${id} in src/${id}.ts'
`;
}

function world(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "plan-inventory-base" });
  const dir = join(repo.dir, "plan", "tasks.d");
  mkdirSync(dir, { recursive: true });
  const monolith = join(repo.dir, "plan", "tasks.yaml");
  writeFileSync(monolith, record(localTask));
  repo.git("add", "plan");
  repo.git("commit", "-qm", "checkout with a queued task");
  const checkoutHead = repo.git("rev-parse", "HEAD");
  const publishMain = (message: string, edit: () => void) => {
    edit();
    repo.git("add", "-A");
    repo.git("commit", "-qm", message);
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.git("reset", "-q", "--hard", checkoutHead);
  };
  const inventory = (opsRead: PlanOpsRead = { outcome: "off" }) => {
    const spec = planGardenSpec({
      repoRoot: repo.dir,
      stateDir: join(repo.dir, "state"),
      openWorkspace: () => { throw new Error("this proof only reads inventory"); },
      log: () => {},
    }, { read: () => opsRead, land: () => assert.fail("inventory must never land an edit") });
    assert.ok(spec.inventoryAsync);
    return spec.inventoryAsync();
  };
  return { repo, dir, monolith, publishMain, inventory };
}

function opsDependent(): PlanOpsRead {
  const path = `plan/tasks.d/${dependent}-dependent.yaml`;
  const text = record(dependent, [dependency]);
  const plan = mergePlanBlobs([{ label: path, text }], {}, { dependencyMode: "preserve-external" });
  return { outcome: "ok", pin: "a".repeat(40), tasks: plan.tasks,
    shards: new Map([[dependent, path]]), sources: new Map([[path, text]]) };
}

test("W1-T19076 criterion 1: a dependency held only on origin/main is not retired as unknown", async (t) => {
  const w = world(t);
  w.publishMain("file the dependency", () => writeFileSync(join(w.dir, `${dependency}-new.yaml`), record(dependency)));
  const inventory = await w.inventory(opsDependent());
  assert.ok(inventory.known?.has(dependency));
  assert.deepEqual(planCandidates(inventory, w.repo.dir), []);
});

test("W1-T19076 criterion 2: a task merged on origin/main but not in the checkout is not reopened", async (t) => {
  const w = world(t);
  w.publishMain(`implement task\n\nRemudero-Task: ${localTask}`, () => writeFileSync(join(w.repo.dir, "implementation.ts"), "export {};\n"));
  const inventory = await w.inventory();
  assert.equal(inventory.all[0]?.id, localTask);
  assert.deepEqual(inventory.open, []);
});

test("W1-T19076 criterion 3: an unparseable origin/main plan retires no dependent as unknown", async (t) => {
  const w = world(t);
  w.publishMain("introduce an unreadable plan", () => writeFileSync(w.monolith, "[unclosed\n"));
  const inventory = await w.inventory(opsDependent());
  assert.equal(inventory.known, undefined);
  assert.deepEqual(planCandidates(inventory, w.repo.dir), []);
});

test("W1-T19076 criterion 4: a dependency neither ref holds still retires its dependent", async (t) => {
  const w = world(t);
  w.publishMain("add an unrelated file", () => writeFileSync(join(w.repo.dir, "unrelated"), "other\n"));
  const inventory = await w.inventory(opsDependent());
  assert.deepEqual(planCandidates(inventory, w.repo.dir).map(({ target, retirement }) => [target, retirement]), [[dependent, "retired"]]);
});

test("W1-T19076 criterion 5: a task merged on neither ref stays open", async (t) => {
  const w = world(t);
  w.publishMain("add an unrelated file", () => writeFileSync(join(w.repo.dir, "unrelated"), "other\n"));
  const inventory = await w.inventory();
  assert.deepEqual(inventory.open.map(task => task.id), [localTask]);
  assert.deepEqual(planCandidates(inventory, w.repo.dir), []);
});
