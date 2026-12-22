import assert from "node:assert/strict";
import { test } from "node:test";
import { ciFrictionRecordVerdict, ciFrictionShardStem, ciFrictionShardYaml, type CiFrictionDraft } from "#src/lib/ci-friction-gardener.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { sizingViolation } from "#src/lib/task-linter.js";

const ID = "W1-T17731";
const KEY = "ci-log:coverage-shard:no-daemon-loop-path-arms-a-wall-clock";

function drafted(name: string, rung: number): { contents: string; path: string } {
  const draft = {
    price: { cause: { kind: "check", name }, minutes: 12, rounds: 31, prs: 24 },
    rung, owner: { files: ["src/lib/worker.ts"], why: ["src/lib/worker.ts: imported by the failing test"] }, rounds: [], prior: undefined,
  } as unknown as CiFrictionDraft;
  return { contents: ciFrictionShardYaml(draft, ID), path: `plan/tasks.d/${ID}-${ciFrictionShardStem(`check:${name}`)}.yaml` };
}

function assertPassesItsOwnLint(rung: number): void {
  const { contents, path } = drafted(KEY, rung);
  assert.match(contents, /no-daemon-loop-path/, "the fixture quotes the cause key");
  assert.deepEqual(ciFrictionRecordVerdict(contents, path), { ok: true, reason: "" });
}

// Titles are written out in full: the reviewer finds a proof's file by searching for its exact title.
test("W1-T17731: a rung 1 record whose cause key names the daemon passes its own lint", () => assertPassesItsOwnLint(1));

test("W1-T17731: a rung 3 record whose cause key names the daemon passes its own lint", () => assertPassesItsOwnLint(3));

test("W1-T17731: a cause key a proof title reworded is still masked", () => {
  for (const key of ["a red in the daemon loop", "a red within the daemon loop", "a red in one pass within the daemon loop"]) {
    const { contents, path } = drafted(`ci-log:coverage-shard:${key}`, 1);
    assert.match(contents, /within the daemon loop/, "the title writes in as within");
    assert.deepEqual(ciFrictionRecordVerdict(contents, path), { ok: true, reason: "" }, key);
  }
});

test("W1-T17731: a machine record whose own claim names a second concern is still refused", () => {
  const { contents, path } = drafted(KEY, 1);
  const widened = contents.replace("is prevented or self-healed", "is prevented by restarting the daemon, or self-healed");
  assert.notEqual(widened, contents);
  assert.match(ciFrictionRecordVerdict(widened, path).reason, /block:sizing/);
});

test("W1-T17731: an operator record is read as written", () => {
  const { contents, path } = drafted(KEY, 1);
  const operator = contents.replace("  author_class: machine\n", "");
  assert.notEqual(operator, contents);
  assert.equal(sizingViolation(loadPlanFromYaml(operator, path).tasks[0]!)?.severity, "block");
});
