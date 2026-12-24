import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { listShardFiles, parseTasksFromYaml } from "#src/lib/plan.js";
import { planTasksNaming, planTextTaskIds } from "#src/lib/plan-text-scan.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T18554: on 2026-12-24 an approval held 1.3 to 1.5 GiB for up to nine minutes while the new task's proofs ran. It had
// parsed the whole private plan twice: once for its ids, once for the files of the task it had just written.

const parsedIds = (text: string, label: string): string[] => parseTasksFromYaml(text, label, undefined, {}, "preserve-external").map((task) => task.id);

test("W1-T18554 criterion 3: the text gives the ids the plan parser gives, and refuses what holds none", (t) => {
  const dir = join(REPO_ROOT, "plan", "tasks.d");
  const own = listShardFiles(dir).filter((_, i) => i % 40 === 0);
  assert.ok(own.length > 50, "the repository's own records are sampled");
  for (const name of own) {
    const text = readFileSync(join(dir, name), "utf8");
    assert.deepEqual(planTextTaskIds(text, name), parsedIds(text, name), name);
  }
  // Shapes no writer here produces: a quoted id, a comment after it, an id that is not the first key, two records, none.
  const plain = readFileSync(join(dir, own[0]!), "utf8");
  const id = parsedIds(plain, "x")[0]!;
  const line = `- id: ${id}`;
  assert.ok(plain.startsWith(line) || plain.includes(`\n${line}`), "the sample opens with a bare id line");
  for (const text of [plain.replace(line, `- id: "${id}"`), plain.replace(line, `${line} # note`), plain.replace(line, `- attempts: 0\n  id: ${id}`).replace(/^  attempts: .*\n/m, ""),
    plain + plain.replaceAll(id, "W1-T2"), "[]\n"]) assert.deepEqual(planTextTaskIds(text, "x"), parsedIds(text, "x"), text.slice(0, 60));
  assert.throws(() => planTextTaskIds("title: not a list\n", "x"));
  assert.throws(() => planTextTaskIds("- title: no id\n", "x"));

  const root = ownedFixtureDir(t, "plan").dir;
  mkdirSync(join(root, "tasks.d"), { recursive: true });
  writeFileSync(join(root, "tasks.yaml"), "[]\n");
  writeFileSync(join(root, "tasks.d", "a.yaml"), plain);
  writeFileSync(join(root, "tasks.d", "b.yaml"), '- id: W1-T3\n  title: "never closed\n');
  assert.deepEqual(planTasksNaming(join(root, "tasks.yaml"), [id]).tasks.map((task) => task.id), [id]);
  assert.equal(planTasksNaming(join(root, "tasks.yaml"), []).total, 2);
  assert.throws(() => planTasksNaming(join(root, "tasks.yaml"), ["never closed"]), "a record that is needed is parsed, and refused");
});
