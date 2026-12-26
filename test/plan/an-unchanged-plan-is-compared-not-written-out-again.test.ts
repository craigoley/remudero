/**
 * W1-T19136: joining the public and the ops plan wrote every task out as text and hashed it, on every join, only to see
 * that nothing had changed. The join now compares the tasks with the values its last verdict was reached on. JSON is
 * watched to see whether a join wrote the plan out again.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { loadPlanFromYaml, type Plan } from "#src/lib/plan.js";
import { composeSecondaryPlan, snapshotParseCount } from "#src/lib/task-lookup.js";

const COUNT = 40;
const plan = (prefix: string, count = COUNT): Plan => loadPlanFromYaml(Array.from({ length: count }, (_, i) =>
  `- id: ${prefix}${i + 1}\n  title: ${prefix} task ${i + 1}\n  repo: remudero\n  type: implement\n  files: [src/a.ts, src/b.ts]\n`
  + "  acceptance:\n    - claim: it holds\n      proof: \"unit test: it holds\"\n").join(""), `${prefix} plan`);

/** One join: its outcome, how many tasks it wrote out as text, and how many plans it parsed. */
function join(t: TestContext, primary: Plan, secondary: Plan): { outcome: string; written: number; parses: number } {
  const { stringify } = JSON;
  let written = 0;
  const watch = t.mock.method(JSON, "stringify", (value: unknown) => {
    if (Array.isArray(value) && value.length === 1 && value[0]?.repo !== undefined) written++;
    return stringify(value);
  });
  const before = snapshotParseCount();
  try {
    return { outcome: composeSecondaryPlan(primary, secondary).outcome, written, parses: snapshotParseCount() - before };
  } finally {
    watch.mock.restore();
  }
}

type Loose = Record<string, unknown>;
/** The task every change below is made to, typed so that a change may break its type. */
const target = (p: Plan): Loose => p.tasks[COUNT - 1] as unknown as Loose;

test("W1-T19136: joining two unchanged plans again writes no task out as text", t => {
  const primary = plan("W1-A");
  const secondary = plan("OPS-A", 5);
  const first = join(t, primary, secondary);
  assert.equal(first.outcome, "ok");
  assert.ok(first.written >= COUNT + 5, "the first join writes out every task");
  for (const call of ["second", "third"]) {
    assert.deepEqual(join(t, primary, secondary), { outcome: "ok", written: 0, parses: 0 }, `the ${call} join`);
  }
  target(primary).title = "retitled in place";
  assert.deepEqual(join(t, primary, secondary), { outcome: "ok", written: 2 * COUNT, parses: 1 }, "only the changed plan is read again");
  assert.equal(join(t, primary, secondary).written, 0, "and then it is known too");
});

test("W1-T19136: a change made in place is seen at every depth", t => {
  const changes: Array<[string, (task: Loose) => void]> = [
    ["a changed value", task => { task.title = "another title"; }],
    ["a value that changes type but prints the same", task => { (task.files as unknown[])[0] = 1; }],
    ["an added key", task => { task.note = "new"; }],
    ["a removed key", task => { delete task.files; }],
    ["a key set to undefined", task => { task.files = undefined; }],
    ["keys in another order", task => { const { title } = task; delete task.title; task.title = title; }],
    ["a reordered list", task => { (task.files as string[]).reverse(); }],
    ["a longer list", task => { (task.files as string[]).push("src/c.ts"); }],
    ["a shorter list", task => { (task.files as string[]).pop(); }],
    ["a list in place of a record", task => { (task.acceptance as unknown[])[0] = ["it holds"]; }],
    ["a record in place of a list", task => { task.files = { 0: "1", 1: "src/b.ts" }; }],
    ["a value in place of a list", task => { task.files = "1"; }],
    ["a list in place of a value", task => { task.title = ["1"]; }],
    ["a changed value two levels down", task => { (task.acceptance as Loose[])[0]!.claim = "it does not"; }],
    ["an added key two levels down", task => { (task.acceptance as Loose[])[0]!.kind = "guard"; }],
    ["a removed key two levels down", task => { delete (task.acceptance as Loose[])[0]!.proof; }],
    ["a task that brings its own text", task => { Object.defineProperty(task, "toJSON", { enumerable: false, value: () => null }); }],
    ["a record of a class", task => { (task.acceptance as unknown[])[0] = Object.assign(new (class Claim {})(), (task.acceptance as object[])[0]); }],
  ];
  changes.forEach(([name, change], i) => {
    const primary = plan(`W1-B${i}-`);
    const secondary = plan(`OPS-B${i}-`, 2);
    (target(primary).files as string[])[0] = "1";
    join(t, primary, secondary);
    assert.equal(join(t, primary, secondary).written, 0, `${name}: known before the change`);
    change(target(primary));
    assert.ok(join(t, primary, secondary).written >= COUNT, `${name}: the plan is written out and checked again`);
  });

  const primary = plan("W1-C");
  const secondary = plan("OPS-C", 2);
  assert.equal(join(t, primary, secondary).outcome, "ok");
  target(primary).not_before = "not a date";
  assert.equal(join(t, primary, secondary).outcome, "malformed", "a change the parser refuses is refused");
  assert.deepEqual(join(t, primary, secondary), { outcome: "malformed", written: 0, parses: 0 }, "the refusal is known as well");
  delete target(primary).not_before;
  assert.equal(join(t, primary, secondary).outcome, "ok", "and it does not outlive the change");
});

test("W1-T19136: a plan that is not plain data is written out on every join", t => {
  const spoilers: Array<[string, (task: Loose) => void]> = [
    ["a getter", task => { const { title } = task; Object.defineProperty(task, "title", { enumerable: true, configurable: true, get: () => title }); }],
    ["a proxy", task => { task.files = new Proxy(task.files as string[], {}); }],
    ["a function", task => { task.note = () => "text"; }],
    ["a function in a list", task => { (task.files as unknown[]).push(() => "text"); }],
  ];
  spoilers.forEach(([name, spoil], i) => {
    const primary = plan(`W1-D${i}-`);
    const secondary = plan(`OPS-D${i}-`, 2);
    spoil(target(primary));
    const { outcome, parses } = join(t, primary, secondary);
    assert.equal(parses, 2, `${name}: the first join parses both plans`);
    assert.deepEqual(join(t, primary, secondary), { outcome, written: COUNT, parses: 0 }, name);
  });
});

test("W1-T19136: the values of only the last few plans are held", t => {
  const secondary = plan("OPS-E", 2);
  const oldest = plan("W1-E0-");
  join(t, oldest, secondary);
  assert.equal(join(t, oldest, secondary).written, 0);
  for (let i = 1; i <= 4; i++) join(t, plan(`W1-E${i}-`), secondary);
  assert.ok(join(t, oldest, secondary).written >= COUNT, "four newer plans have taken its place");
});
