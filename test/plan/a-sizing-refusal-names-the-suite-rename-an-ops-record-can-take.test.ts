// W1-T17546: a Rule 19 sizing refusal whose span exists only because the own-falsifier suite's stem
// differs from the shard's slug names the SUITE rename (`<suite folder>/<shard slug>.test.ts`) as its
// remedy. An ops-catalog record can take that rename; the ops gate counts a renamed shard as a
// deletion (ops #5341 refused, ops #5362 took the suite rename). Only the exit's wording changes:
// severity, concern count and when the exit appears are exactly as before.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadPlan, type Task } from "#src/lib/plan.js";
import {
  lintTask,
  ownFalsifierRenameCandidates,
  ownFalsifierRenameExit,
  shardSlugFromPath,
  sizingViolation,
  subsystemsOf,
} from "#src/lib/task-linter.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

interface Fixture {
  readonly name: string;
  readonly sourcePath: string;
  readonly files: readonly string[];
  readonly suite: string;
  readonly risk: Task["risk"];
}

/** The ops gate labels a record by its full checkout path; core's own reads label it from plan/. */
const FIXTURES: readonly Fixture[] = [
  {
    name: "an ops-labelled record with a test/plan suite",
    sourcePath: "plan/tasks.d/W1-T1-the-widget-codec-round-trips.yaml",
    files: ["src/lib/widget-codec.ts", "test/plan/widget-codec-suite.test.ts"],
    suite: "test/plan/the-widget-codec-round-trips.test.ts",
    risk: "medium",
  },
  {
    name: "the observed W1-T15142 shape under the ops gate's full path",
    sourcePath:
      "/home/runner/work/remudero-ops/remudero-ops/plan/tasks.d/" +
      "W1-T15142-trace-derived-heap-and-blob-read-budget-bounds-in-ops-catalog-source.yaml",
    files: ["src/lib/ops-catalog-source.ts", "test/github/ops-catalog-derived-bounds.test.ts"],
    suite: "test/github/trace-derived-heap-and-blob-read-budget-bounds-in-ops-catalog-source.test.ts",
    risk: "low",
  },
];

function record(f: Fixture, files: readonly string[] = f.files): Task {
  return {
    id: shardSlugFromPath(f.sourcePath)?.id ?? "W1-T1",
    title: "a record whose own-falsifier suite stem differs from its shard slug",
    repo: "remudero",
    status: "queued",
    risk: f.risk,
    depends_on: [],
    files: [...files],
    sourcePath: f.sourcePath,
    acceptance: [{ claim: "the encoded value round-trips", proof: "grep: round-trips in src/lib" }],
  } as unknown as Task;
}

function sizingBlocks(task: Task): string[] {
  return lintTask(task, { proofResolvability: "warn" }).violations
    .filter((v) => v.check === "sizing" && v.severity === "block")
    .map((v) => v.message);
}

/** The suite path the message names as the rename to make. */
function namedSuite(message: string): string | undefined {
  return /rename that suite to `([^`]+)`/.exec(message)?.[1];
}

for (const f of FIXTURES) {
  test(`W1-T17546 criterion 1: ${f.name} — the sizing block names the suite rename, and that rename alone clears it`, () => {
    const task = record(f);
    const v = sizingViolation(task);
    assert.ok(v, "the mismatched stem spans two concerns");
    assert.equal(v.severity, "block");
    assert.equal(namedSuite(v.message), f.suite, "names <suite folder>/<shard slug>.test.ts");
    assert.match(v.message, /ops gate counts a renamed shard as a deletion/, "says why this is the ops record's remedy");

    const renamed = record(f, f.files.map((p) => (p.startsWith("test/") ? f.suite : p)));
    assert.equal(renamed.sourcePath, f.sourcePath, "the shard path is unchanged");
    assert.deepEqual(sizingBlocks(renamed), [], "renaming only the files: entry lints with no sizing block");
    assert.equal(sizingViolation(renamed), undefined);
  });
}

test("W1-T17546 criterion 1: without a known shard slug the exit names no suite path, as before", () => {
  const exit = ownFalsifierRenameExit(["test/plan/widget-codec-suite.test.ts"]);
  assert.equal(namedSuite(exit), undefined);
  assert.match(exit, /rename this shard so its filename slug is `widget-codec-suite`/);
});

test("W1-T17546 criterion 2: the exit keeps its ONLY IF condition, gaming-Rule-19 warning, decompose clause and shard alternative", () => {
  const v = sizingViolation(record(FIXTURES[0]));
  assert.ok(v);
  for (const clause of [
    "ONLY IF `test/plan/widget-codec-suite.test.ts` is THIS task's own falsifier",
    "the suite written to prove THESE acceptance criteria",
    "rename this shard so its filename slug is `widget-codec-suite`",
    "gaming Rule 19, not satisfying it",
    "decompose instead",
  ]) {
    assert.ok(v.message.includes(clause), `the exit lost its "${clause}" clause`);
  }
  const suiteAt = v.message.indexOf("rename that suite");
  assert.ok(suiteAt === -1 || v.message.indexOf("ONLY IF") < suiteAt, "any suite rename sits under ONLY IF");
});

test("W1-T17546 criterion 2: no exit appears when no rename resolves the span", () => {
  const f = FIXTURES[0];
  const wide = record(f, ["src/lib/widget-codec.ts", "src/lib/frame-parser.ts", "test/plan/widget-codec-suite.test.ts"]);
  assert.deepEqual(ownFalsifierRenameCandidates(wide, "the-widget-codec-round-trips"), []);
  const v = sizingViolation(wide);
  assert.ok(v);
  assert.equal(v.severity, "block", "a real span is still refused");
  assert.doesNotMatch(v.message, /ONLY IF|rename that suite|rename this shard/);
});

test("W1-T17546 criterion 2: every core record's sizing severity, concern count and message are origin/main's apart from the suite clause", () => {
  const plan = loadPlan(join(REPO_ROOT, "plan", "tasks.yaml"));
  assert.ok(plan.tasks.length > 1000, `positive control: the catalog loaded (${plan.tasks.length} records)`);
  let compared = 0;
  let exits = 0;
  for (const task of plan.tasks) {
    const v = sizingViolation(task);
    if (v === undefined) continue;
    compared++;
    // origin/main's text is the same exit with no suite clause: strip exactly that clause.
    const mainText = v.message.replace(/rename that suite to `[^`]+` [^]*?or, for a public-plan record, /, "");
    const slug = task.sourcePath ? shardSlugFromPath(task.sourcePath)?.text.toLowerCase() : undefined;
    const candidates = ownFalsifierRenameCandidates(task, slug);
    if (!v.message.includes("ONLY IF")) {
      assert.equal(mainText, v.message, `${task.id}: no exit, no change`);
      continue;
    }
    exits++;
    assert.ok(candidates.length > 0, `${task.id}: the exit appears only when a rename resolves the span`);
    assert.ok(mainText.includes(ownFalsifierRenameExit(candidates)), `${task.id}: main's exit text survives`);
    const count = /^spans (\d+) distinct/.exec(v.message)?.[1];
    if (count !== undefined) {
      assert.equal(Number(count), subsystemsOf(task, undefined, undefined, slug).size, `${task.id}: concern count unchanged`);
    }
  }
  assert.ok(compared > 0, "positive control: some record carries a sizing verdict");
  assert.ok(exits > 0, "positive control: some record carries the third exit");
});
