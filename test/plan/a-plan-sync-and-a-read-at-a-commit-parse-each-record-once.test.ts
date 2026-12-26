/**
 * A process that syncs its plan and then reads it at a commit parses each record once. One fix round parsed core's
 * whole plan twice: its sync kept no parse, and its later read at origin/main could not find one.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadPlanAtRefAsync } from "#src/lib/plan.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { syncPlanFromOrigin, syncPlanFromOriginAsync } from "#test/helpers/run-task-test.js";

const record = (id: string, title = `${id} task`): string => `- id: ${id}
  title: ${title}
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  status: queued
  acceptance:
    - claim: the task works
      proof: 'unit test: a fixture'
`;

type Repo = ReturnType<typeof gitRepo>;
function write(repo: Repo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

/** A checkout whose origin is itself, so a fetch brings in what was just committed. */
function checkout(t: TestContext) {
  const repo = gitRepo({ scope: t, seedCommit: false });
  write(repo, "plan/tasks.yaml", "[]\n");
  write(repo, "plan/tasks.d/a.yaml", record("W1-T1"));
  write(repo, "plan/tasks.d/b.yaml", record("W1-T2"));
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "plan");
  repo.git("remote", "add", "origin", repo.dir);
  return repo;
}

const PLAN = "plan/tasks.yaml";

test("a read of the plan at origin/main reuses every record the plan sync parsed", async (t) => {
  const repo = checkout(t);
  const synced = syncPlanFromOrigin(repo.dir, PLAN).plan;
  const read = await loadPlanAtRefAsync(repo.dir, PLAN, "origin/main");
  assert.deepEqual(read.tasks.map((task) => task.id), ["W1-T1", "W1-T2"]);
  for (const task of read.tasks) assert.equal(task, synced.byId.get(task.id), `${task.id} was parsed again`);
});

test("a plan sync parses again only the record that changed since the last read", async (t) => {
  const repo = checkout(t);
  const first = (await syncPlanFromOriginAsync(repo.dir, PLAN)).plan;
  write(repo, "plan/tasks.d/b.yaml", record("W1-T2", "an edited title"));
  repo.git("commit", "-q", "-am", "edit");
  const second = syncPlanFromOrigin(repo.dir, PLAN).plan;
  assert.equal(second.byId.get("W1-T1"), first.byId.get("W1-T1"));
  assert.equal(second.byId.get("W1-T2")?.title, "an edited title");
  assert.equal(first.byId.get("W1-T2")?.title, "W1-T2 task", "the plan already handed out is unchanged");
});

test("a plan sync still refuses an id that two files name", (t) => {
  const repo = checkout(t);
  syncPlanFromOrigin(repo.dir, PLAN);
  write(repo, "plan/tasks.d/c.yaml", record("W1-T1"));
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "duplicate");
  assert.throws(() => syncPlanFromOrigin(repo.dir, PLAN), /duplicate task id 'W1-T1' \(origin\/main:plan\/tasks\.d\/c\.yaml/);
});
