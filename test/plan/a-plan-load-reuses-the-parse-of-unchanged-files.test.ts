import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { loadPlan, PlanError, planFileParseCountsForTests } from "#src/lib/plan.js";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function record(id: string, file: string): string {
  return [`- id: ${id}`, `  title: Test task ${id}`, "  repo: remudero", "  type: implement", `  files: [${file}]`, ""].join("\n");
}

/** A checkout-shaped folder: plan/tasks.yaml holding one task, and one shard per entry of `shards`. */
function planDir(shards: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-plan-parse-reuse-"));
  scratch.push(root);
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), record("W1-T900001", "src/monolith.ts"));
  for (const [name, text] of Object.entries(shards)) writeFileSync(join(root, "plan", "tasks.d", name), text);
  return join(root, "plan", "tasks.yaml");
}

/** What `load` parsed and reused, from loadPlan's running counts. */
function counted<T>(load: () => T): { result: T; parsed: number; reused: number } {
  const before = planFileParseCountsForTests();
  const result = load();
  const after = planFileParseCountsForTests();
  return { result, parsed: after.parsedBlobs - before.parsedBlobs, reused: after.reusedBlobs - before.reusedBlobs };
}

test("a second plan load reuses each unchanged file's parse and parses a changed shard again", () => {
  const path = planDir({ "W1-T900002.yaml": record("W1-T900002", "src/a.ts"), "W1-T900003.yaml": record("W1-T900003", "src/b.ts") });
  loadPlan(path);
  const second = counted(() => loadPlan(path));
  assert.deepEqual([second.parsed, second.reused], [0, 3], "the monolith and both unchanged shards are answered from their parses");
  assert.equal(second.result.tasks.length, 3);

  writeFileSync(join(path, "..", "tasks.d", "W1-T900003.yaml"), record("W1-T900003", "src/changed.ts"));
  const third = counted(() => loadPlan(path));
  assert.deepEqual([third.parsed, third.reused], [1, 2], "only the changed shard is parsed again");
  assert.deepEqual(third.result.byId.get("W1-T900003")!.files, ["src/changed.ts"], "the changed shard's new content is read");
});

test("a reused parse hands each plan load its own task objects, named by the file it read", () => {
  const shards = { "W1-T900012.yaml": record("W1-T900012", "src/c.ts") };
  const one = planDir(shards);
  const other = planDir(shards);
  const first = loadPlan(one).byId.get("W1-T900012")!;
  first.title = "edited by one caller";
  first.files!.push("src/pushed-by-one-caller.ts");
  const second = counted(() => loadPlan(other));
  assert.equal(second.parsed, 0, "the same content in another checkout is not parsed again");
  const task = second.result.byId.get("W1-T900012")!;
  assert.equal(task.title, "Test task W1-T900012", "one caller's edit to a task never reaches another caller");
  assert.deepEqual(task.files, ["src/c.ts"], "nor does one caller's edit to one of its lists");
  assert.equal(task.sourcePath, join(other, "..", "tasks.d", "W1-T900012.yaml"), "the reused task names the file this load read");
});

test("a reused parse still refuses a shard that is not valid YAML, naming the file each load read", () => {
  const broken = { "W1-T900022.yaml": "- id: W1-T900022\n  title: [unclosed\n" };
  for (const path of [planDir(broken), planDir(broken)]) {
    assert.throws(() => loadPlan(path), (err: unknown) => err instanceof PlanError
      && err.message.startsWith(`plan is not valid YAML (${join(path, "..", "tasks.d", "W1-T900022.yaml")}): `));
  }
});
