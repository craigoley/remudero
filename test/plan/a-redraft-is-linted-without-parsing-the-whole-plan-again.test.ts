// A triage round lints the plan after every draft, on the daemon's loop. Each lint parsed every task file again, though a
// redraft changes only the record this run filed.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadPlan, planFileParseCountsForTests } from "#src/lib/plan.js";
import { lintFiledTasks, type RelintViolation } from "#src/lib/relint.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const record = (id: string, dependsOn = "[]", title = `Task ${id}`): string => [
  `- id: ${id}`,
  `  title: ${title}`,
  "  repo: remudero",
  `  depends_on: ${dependsOn}`,
  "  type: implement",
  "  verify: auto",
  "  status: queued",
  "  files: [src/lib/relint.ts]",
  "  design: |",
  "    NO-INVARIANTS: a fixture record with no standing guarantee.",
  "  acceptance:",
  `    - claim: "${id} works"`,
  `      proof: "unit test: ${id} works"`,
  "",
].join("\n");

/** A plan of a monolith and one file for each record. Ids are this test's own, so no other test has parsed the same text. */
function planOf(t: TestContext, records: Record<string, string>): { root: string; write(id: string, text: string): void } {
  const root = ownedFixtureDir(t, "redraft-lint").dir;
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), record("W1-T918200"));
  const write = (id: string, text: string): void => writeFileSync(join(root, "plan", "tasks.d", `${id}.yaml`), text);
  for (const [id, text] of Object.entries(records)) write(id, text);
  return { root, write };
}

/** What `run` answers, and how many plan files it parsed and how many it answered from an earlier parse. */
function counted<T>(run: () => T): { answer: T; files: { parsed: number; reused: number } } {
  const before = planFileParseCountsForTests();
  const answer = run();
  const now = planFileParseCountsForTests();
  return { answer, files: { parsed: now.parsedBlobs - before.parsedBlobs, reused: now.reusedBlobs - before.reusedBlobs } };
}

const loadRefusals = (violations: RelintViolation[]): string[] =>
  violations.filter((v) => v.check === "plan-load").map((v) => v.message);

test("a redraft is linted by parsing only the record that changed", (t) => {
  const { root, write } = planOf(t, {
    "W1-T918201": record("W1-T918201"),
    "W1-T918202": record("W1-T918202"),
    "W1-T918203": record("W1-T918203", "[W1-T918299]"),
  });
  const first = counted(() => lintFiledTasks(root, ["W1-T918201"]));
  assert.deepEqual(first.files, { parsed: 4, reused: 0 }, "the first lint parses the monolith and the three files");
  assert.deepEqual(loadRefusals(first.answer), [], "a record of another run keeps an edge that this plan does not hold");

  write("W1-T918201", record("W1-T918201", "[W1-T918202]", "A redraft"));
  const redraft = counted(() => lintFiledTasks(root, ["W1-T918201"]));
  assert.deepEqual(redraft.files, { parsed: 1, reused: 3 });
  assert.deepEqual(loadRefusals(redraft.answer), []);
});

test("a lint after another read of the same plan parses nothing", (t) => {
  const { root } = planOf(t, { "W1-T918211": record("W1-T918211") });
  loadPlan(join(root, "plan", "tasks.yaml"));
  assert.deepEqual(counted(() => lintFiledTasks(root, ["W1-T918211"])).files, { parsed: 0, reused: 2 });
});

test("a filed record that does not load is refused in the same words on every lint", (t) => {
  const cases: Record<string, [text: string, refusal: RegExp]> = {
    "an edge to a task that is nowhere": [record("W1-T918221", "[W1-T918298]"), /W1-T918298/],
    "a depends_on that is no list": [record("W1-T918221", "W1-T918200"), /depends_on/],
    "broken YAML": ["- id: W1-T918221\n  title: [unclosed\n", /not valid YAML/],
  };
  for (const [name, [text, refusal]] of Object.entries(cases)) {
    const { root, write } = planOf(t, { "W1-T918221": text });
    const first = loadRefusals(lintFiledTasks(root, ["W1-T918221"]));
    assert.equal(first.length, 1, name);
    assert.match(first[0]!, refusal, name);
    assert.deepEqual(loadRefusals(lintFiledTasks(root, ["W1-T918221"])), first, `${name}, linted again`);
    write("W1-T918221", record("W1-T918221"));
    assert.deepEqual(loadRefusals(lintFiledTasks(root, ["W1-T918221"])), [], `${name}, repaired`);
  }
});
