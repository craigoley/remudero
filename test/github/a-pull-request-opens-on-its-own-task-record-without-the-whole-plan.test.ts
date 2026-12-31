// Before a build's pull request opens, the opener reads the filed criteria of that one task. It used to load the whole plan for
// it: every record opened, read and parsed, and one unrelated damaged record refused every open. These tests give it a seam that
// counts the full loads, so a green result means the committed record alone answered.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPlan, PlanError } from "#src/lib/plan.js";
import { filedTaskRecord } from "#src/lib/pr-open.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const record = (id: string, extra = "", verify = "auto"): string => [
  `- id: ${id}`, `  title: "the title of ${id}"`, "  repo: remudero", "  type: implement", `  verify: ${verify}`, "  risk: low", "  status: queued",
  "  depends_on: []", ...(extra === "" ? [] : [`  ${extra}`]), "  acceptance:", `    - claim: "${id} works"`, `      proof: "unit test: ${id} works"`, "",
].join("\n");

const TASKS = "plan/tasks.yaml";

/** A checkout whose one commit holds `files`, and a reader that counts how often the whole plan was loaded. */
function committed(t: TestContext, files: Record<string, string>) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "one-filed-record" });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo.dir, path), text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "chore: plan");
  let loads = 0;
  const read = (id: string) => filedTaskRecord(id, repo.dir, (task, root) => { loads += 1; return loadPlan(join(root, TASKS)).byId.get(task); });
  return { dir: repo.dir, read, loads: () => loads, planFile: join(repo.dir, TASKS) };
}

test("a pull request opens on its own task's committed record, with no load of the whole plan", async (t) => {
  const { read, loads, planFile } = committed(t, {
    [TASKS]: record("W1-T1"),
    "plan/tasks.d/W1-T2-two.yaml": record("W1-T2"),
    "plan/tasks.d/W1-T20-twenty.yaml": record("W1-T20", "goal: \"follows W1-T2, W1-T1 and W1-T404\""),
  });
  const whole = loadPlan(planFile);
  for (const id of ["W1-T1", "W1-T2", "W1-T20"]) {
    const { sourcePath, ...own } = (await read(id))!;
    const { sourcePath: loadedFrom, ...loaded } = whole.byId.get(id)!;
    assert.deepEqual(own, loaded, id);
    assert.ok(loadedFrom!.endsWith(sourcePath!), "it names the same file");
  }
  assert.equal(await read("W1-T404"), undefined, "an id that other records only mention has no record");
  assert.equal(await read("W1-T9"), undefined, "an id nothing names has none either");
  assert.equal(loads(), 0);
});

test("a damaged record of another task no longer stops a pull request from opening", async (t) => {
  const { read, loads, planFile } = committed(t, {
    [TASKS]: record("W1-T1"),
    "plan/tasks.d/W1-T2-two.yaml": record("W1-T2", "", "sometimes"),
  });
  assert.throws(() => loadPlan(planFile), PlanError, "the whole plan is refused");
  assert.equal((await read("W1-T1"))?.title, "the title of W1-T1");
  assert.equal(loads(), 0);
});

test("the full load still refuses a task whose own record is damaged, filed twice, or in no committed plan", async (t) => {
  const damaged = committed(t, { [TASKS]: record("W1-T1"), "plan/tasks.d/W1-T2-two.yaml": record("W1-T2", "", "sometimes") });
  await assert.rejects(() => damaged.read("W1-T2"), PlanError);
  assert.equal(damaged.loads(), 1);

  const twice = committed(t, { [TASKS]: record("W1-T1"), "plan/tasks.d/W1-T1-again.yaml": record("W1-T1") });
  await assert.rejects(() => twice.read("W1-T1"), /duplicate task id 'W1-T1'/);
  assert.equal(twice.loads(), 1);

  const uncommitted = committed(t, { "README.md": "no plan\n" });
  await assert.rejects(() => uncommitted.read("W1-T1"), PlanError, "no plan at all");
  writeFileSync(uncommitted.planFile, record("W1-T1"));
  assert.equal((await uncommitted.read("W1-T1"))?.id, "W1-T1", "a plan git does not hold yet is read from the files");
  assert.equal(uncommitted.loads(), 2);

  const noGit = committed(t, { [TASKS]: record("W1-T1") });
  rmSync(join(noGit.dir, ".git"), { recursive: true });
  assert.equal((await noGit.read("W1-T1"))?.id, "W1-T1", "a folder git cannot read is read from the files");
  assert.equal(noGit.loads(), 1);
});
