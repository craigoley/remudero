/**
 * W1-T15570: the secondary plan snapshot check reads a plan back one task at a time. It no longer writes the whole
 * task list into one string and parses that into a second whole-plan array. JSON is watched to see what it holds.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { loadPlanFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { composeSecondaryPlan, snapshotParseCount } from "#src/lib/task-lookup.js";

/** Ids are padded, so every record of one prefix has the same size whatever the plan's size. */
function plan(prefix: string, count: number): Plan {
  const rows = Array.from({ length: count }, (_, i) => {
    const n = String(i + 1).padStart(4, "0");
    return `- id: ${prefix}${n}\n  title: ${prefix} task ${n}\n  repo: remudero\n  type: implement\n  rationale: ${"why ".repeat(40)}\n`;
  });
  return loadPlanFromYaml(rows.join(""), `${prefix} plan`);
}

interface Watched<T> {
  result: T;
  /** The longest JSON text written or read. */
  longest: number;
  /** The most items in any list handed to JSON.stringify. */
  longestWritten: number;
  /** The item count of every list JSON.parse returned. */
  lists: number[];
  /** Canonical parses of a whole snapshot. */
  parses: number;
}

function watched<T>(t: TestContext, run: () => T): Watched<T> {
  const { parse, stringify } = JSON;
  let longest = 0;
  let longestWritten = 0;
  const lists: number[] = [];
  const written = t.mock.method(JSON, "stringify", (value: unknown) => {
    const text = stringify(value);
    longest = Math.max(longest, text?.length ?? 0);
    if (Array.isArray(value)) longestWritten = Math.max(longestWritten, value.length);
    return text;
  });
  const read = t.mock.method(JSON, "parse", (text: string) => {
    longest = Math.max(longest, text.length);
    const value: unknown = parse(text);
    if (Array.isArray(value)) lists.push(value.length);
    return value;
  });
  const before = snapshotParseCount();
  try {
    const result = run();
    return { result, longest, longestWritten, lists, parses: snapshotParseCount() - before };
  } finally {
    written.mock.restore();
    read.mock.restore();
  }
}

const compose = (t: TestContext, primary: Plan, secondary: Plan) => watched(t, () => composeSecondaryPlan(primary, secondary));
const ones = (count: number): number[] => Array.from({ length: count }, () => 1);
const largestRecord = (...plans: Plan[]): number =>
  Math.max(...plans.flatMap(p => p.tasks.map(task => JSON.stringify([task]).length)));

/** Watches every Set and Map `run` puts a task id into: how many went into Sets, and the most ids any one collection held. */
function trackedTaskIdSetAdds<T>(t: TestContext, plans: Plan[], run: () => T): { result: T; adds: number; largest: number } {
  const ids = new Set<unknown>(plans.flatMap(p => p.tasks.map(task => task.id)));
  const { add } = Set.prototype;
  const { set } = Map.prototype;
  let adds = 0;
  let largest = 0;
  const added = t.mock.method(Set.prototype, "add", function (this: Set<unknown>, value: unknown) {
    add.call(this, value);
    if (ids.has(value)) { adds++; largest = Math.max(largest, this.size); }
    return this;
  });
  const stored = t.mock.method(Map.prototype, "set", function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    set.call(this, key, value);
    if (ids.has(key)) largest = Math.max(largest, this.size);
    return this;
  });
  try {
    const result = run();
    return { result, adds, largest };
  } finally {
    added.mock.restore();
    stored.mock.restore();
  }
}

/** The most task ids one collection holds while a plan of `count` tasks, never checked before, is validated. Its last
 *  task is spoiled, so validation reads the whole plan and stops before the composition builds its own id sets. */
function largestIdCollection(t: TestContext, prefix: string, count: number, spoilLast: (p: Plan, last: Task) => void): number {
  const primary = plan(prefix, count);
  spoilLast(primary, primary.tasks[count - 1]!);
  const secondary = plan("OPS-H", 3);
  const seen = trackedTaskIdSetAdds(t, [primary, secondary], () => composeSecondaryPlan(primary, secondary));
  assert.equal(seen.result.outcome, "malformed");
  return seen.largest;
}
const unindexed = (p: Plan, last: Task): void => { p.byId.set(last.id, { ...last }); };
const untitled = (_: Plan, last: Task): void => { last.title = ""; };

/** `task` still reads as itself, but serializes as `record`. */
function serializingAs(secondary: Plan, index: number, record: unknown): void {
  Object.defineProperty(secondary.tasks[index]!, "toJSON", { enumerable: false, value: () => record });
}

test("secondary plan snapshot validation preserves canonical rejection behavior", t => {
  const primary = plan("W1-R", 6);
  const structural = { outcome: "malformed" };
  const field = (name: string, taskId: string) => ({ outcome: "malformed", field: name, side: "secondary", taskId });
  const cases: Array<[string, (s: Plan) => void, object]> = [
    ["an invalid not_before", s => { s.tasks[4]!.not_before = "not a date"; }, structural],
    ["an invalid precondition", s => { (s.tasks[2] as { precondition?: unknown }).precondition = { read: ["rm"], expect: "x" }; }, structural],
    ["an empty title", s => { s.tasks[1]!.title = ""; }, field("title", "OPS-R20002")],
    ["a type outside the list", s => { s.tasks[3]!.type = "chore" as Task["type"]; }, field("type", "OPS-R30004")],
    ["two records with one serialized id", s => serializingAs(s, 3, { ...s.tasks[0]! }), structural],
    ["a record that serializes to nothing", s => serializingAs(s, 2, undefined), structural],
    ["a record that cannot serialize", s => { (s.tasks[2] as { principles?: unknown }).principles = { big: 1n }; }, structural],
    ["a byId map that does not match", s => { s.byId.set(s.tasks[0]!.id, { ...s.tasks[0]! }); }, structural],
    // New rows go last: the row number is part of every id above.
    ["an empty id", s => { s.tasks[2]!.id = ""; }, field("id", "OPS-R80003")],
    ["one task listed twice, with an unlisted task in byId", s => { s.tasks[5] = s.tasks[0]!; }, structural],
    ["a repeated task before an empty title", s => { s.tasks[1] = s.tasks[0]!; s.tasks[4]!.title = ""; }, structural],
  ];
  cases.forEach(([name, spoil, expected], i) => {
    const secondary = plan(`OPS-R${i}`, 6);
    spoil(secondary);
    const seen = compose(t, primary, secondary);
    assert.deepEqual(seen.result, expected, name);
    assert.deepEqual(seen.lists, ones(seen.lists.length), `${name}: each canonical read holds one record`);
  });
});

test("secondary plan snapshot validation bounds scratch memory for a large plan", t => {
  const primary = plan("W1-L", 2000);
  const secondary = plan("OPS-L", 20);
  const bound = largestRecord(primary, secondary);
  const seen = compose(t, primary, secondary);
  assert.equal(seen.result.outcome, "ok");
  assert.ok(seen.longest <= bound, `scratch text of ${seen.longest} characters exceeds the ${bound} of one record`);
  assert.deepEqual(seen.lists, ones(2020), "every record was validated, one per read");

  primary.tasks[1999]!.not_before = "not a date";
  assert.deepEqual(compose(t, primary, secondary).result, { outcome: "malformed" }, "the last record is still checked");

  delete primary.tasks[1999]!.not_before;
  primary.byId.set(primary.tasks[1999]!.id, { ...primary.tasks[1999]! });
  const malformed = trackedTaskIdSetAdds(t, [primary, secondary], () => composeSecondaryPlan(primary, secondary));
  assert.deepEqual(malformed.result, { outcome: "malformed" });
  assert.equal(malformed.adds, 0, "structural validation retains no plan-sized set of task ids");

  // An unseen plan runs the canonical pass too. The first spoiler reaches its duplicate check, the second the structural one.
  for (const [prefix, spoil] of [["W1-M", unindexed], ["W1-N", untitled]] as const) {
    const held = largestIdCollection(t, prefix, 2000, spoil);
    assert.ok(held <= 256, `${prefix}: one collection held ${held} of 2,000 task ids, past the 256 of one chunk`);
  }

  // Ids repeated further apart than one chunk are still found, by the task's own id and by the id its text gives.
  const repeated = plan("W1-O", 2000);
  repeated.tasks[1999] = repeated.tasks[0]!;
  assert.deepEqual(composeSecondaryPlan(repeated, secondary), { outcome: "malformed" }, "a task listed twice");
  const rewritten = plan("W1-P", 600);
  serializingAs(rewritten, 599, { ...rewritten.tasks[0]! });
  assert.deepEqual(composeSecondaryPlan(rewritten, secondary), { outcome: "malformed" }, "one serialized id twice");
});

test("secondary plan snapshot validation reuses content verdicts while running structural checks", t => {
  const primary = plan("W1-C", 30);
  const secondary = plan("OPS-C", 5);
  const first = compose(t, primary, secondary);
  assert.equal(first.result.outcome, "ok");
  assert.deepEqual([first.parses, first.lists], [2, ones(35)]);

  const repeat = compose(t, plan("W1-C", 30), plan("OPS-C", 5));
  assert.equal(repeat.result.outcome, "ok");
  assert.deepEqual([repeat.parses, repeat.lists], [0, []], "equal content reuses both verdicts");

  secondary.byId.set(secondary.tasks[1]!.id, { ...secondary.tasks[1]! });
  const mismatched = compose(t, primary, secondary);
  assert.deepEqual(mismatched.result, { outcome: "malformed" }, "byId identity is checked under a kept verdict");
  assert.equal(mismatched.parses, 0);
});

test("in-place secondary plan snapshot changes invalidate cached canonical verdicts", t => {
  const primary = plan("W1-I", 12);
  const secondary = plan("OPS-I", 8);
  assert.equal(compose(t, primary, secondary).result.outcome, "ok");

  // Give every record new content so the reads show where validation stops.
  const originalTitles = secondary.tasks.map(task => task.title);
  for (const task of secondary.tasks) task.title += " (edited)";
  secondary.tasks[5]!.not_before = "tomorrow-ish";
  const spoiled = compose(t, primary, secondary);
  assert.deepEqual(spoiled.result, { outcome: "malformed" });
  assert.deepEqual([spoiled.parses, spoiled.lists], [1, ones(6)], "read record by record up to the refused one");

  delete secondary.tasks[5]!.not_before;
  secondary.tasks.forEach((task, index) => { task.title = originalTitles[index]!; });
  assert.equal(compose(t, primary, secondary).parses, 0, "the earlier content's verdict is still kept");

  let reads = 0;
  Object.defineProperty(secondary.tasks[2]!, "title", { enumerable: true, get: () => `read ${reads++}` });
  for (const call of ["first", "repeat"]) {
    const unstable = compose(t, primary, secondary);
    assert.deepEqual(unstable.result, { outcome: "malformed" }, `${call}: content that moves between reads is refused`);
    assert.equal(unstable.parses, 1, `${call}: and its verdict is not kept`);
  }
});

test("secondary plan snapshot validation bounds auxiliary memory without whole-plan copies", t => {
  const [small, large] = [50, 500].map(count => {
    const secondary = plan("OPS-W", 3);
    const primary = plan("W1-W", count);
    const cold = compose(t, primary, secondary);
    const warm = compose(t, primary, secondary);
    for (const seen of [cold, warm]) {
      assert.equal(seen.result.outcome, "ok");
      assert.ok(seen.longestWritten <= 1, "no list of more than one task is serialized");
      assert.deepEqual(seen.lists, ones(seen.lists.length), "no parsed array of more than one task is built");
    }
    assert.equal(cold.longestWritten, 1, "the first check serializes each task alone");
    return Math.max(cold.longest, warm.longest);
  });
  assert.equal(large, small, "ten times the tasks needs no longer a scratch text");

  const secondary = plan("OPS-W", 3);
  const primary = plan("W1-W", 500);
  primary.byId.set(primary.tasks[499]!.id, { ...primary.tasks[499]! });
  const malformed = trackedTaskIdSetAdds(t, [primary, secondary], () => composeSecondaryPlan(primary, secondary));
  assert.deepEqual(malformed.result, { outcome: "malformed" });
  assert.equal(malformed.adds, 0, "ordinary multi-task validation retains no whole-plan ID set");

  for (const [prefix, spoil] of [["W1-T", unindexed], ["W1-U", untitled]] as const) {
    const [some, many] = [600, 1800].map(count => largestIdCollection(t, `${prefix}${count}-`, count, spoil));
    assert.equal(many, some, `${prefix}: three times the tasks needs no larger collection of task ids`);
  }
});
