import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { mainHeldRebuildFileParses, readMainHeldRebuilds } from "#src/lib/sweep.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// The daemon reads every task file on origin/main for held rebuilds on each parked pull request pass. On the Azure host
// on 2026-12-15 that YAML parse of thousands of unchanged files cost about 120 s of blocked loop in 6.4 hours.

const PR_URL = "https://github.com/o/remudero/pull/21068";
const HEAD = "2106800".padEnd(40, "1");

const heldShard = (id: string) => [`- id: ${id}`, "  title: \"Rebuild a fixture task (held rebuild)\"", "  repo: remudero",
  "  status: held", "  rationale: |",
  `    REBUILD of W1-T90000, filed by the sweep (W1-T12709) from ${PR_URL} at ${HEAD}: a fixture.`, ""].join("\n");
const plainShard = (id: string, title: string) => [`- id: ${id}`, `  title: "${title}"`, "  repo: remudero", "  status: queued",
  "  rationale: |", "    WHY: a fixture.", ""].join("\n");

function mainWith(t: Parameters<typeof ownedFixtureDir>[0], name: string, seed: Record<string, string>) {
  const fixture = ownedFixtureDir(t, name);
  return originWithClone(join(fixture.dir, "checkout"), { scope: t, seed });
}

function pushChange(clone: { dir: string; git: (...args: string[]) => string }, rel: string, content: string): void {
  writeFileSync(join(clone.dir, rel), content);
  clone.git("add", "-A");
  clone.git("commit", "--quiet", "-m", "chore: change a task file");
  clone.git("push", "--quiet", "origin", "HEAD:main");
}

test("an unchanged task file on origin/main is parsed once across held-rebuild reads, and a changed one is parsed again", async t => {
  const main = mainWith(t, "held-rebuild-parse-once", {
    "plan/tasks.d/W1-T90001-held.yaml": heldShard("W1-T90001"),
    "plan/tasks.d/W1-T90002-plain.yaml": plainShard("W1-T90002", "A plain fixture task"),
  });
  const expected = [{ id: "W1-T90001", prUrl: PR_URL, headSha: HEAD }];

  let parses = mainHeldRebuildFileParses();
  assert.deepEqual(await readMainHeldRebuilds(main.clone.dir), expected);
  assert.equal(mainHeldRebuildFileParses() - parses, 2, "the first read parses both task files");

  parses = mainHeldRebuildFileParses();
  assert.deepEqual(await readMainHeldRebuilds(main.clone.dir), expected);
  assert.equal(mainHeldRebuildFileParses() - parses, 0, "a second read of unchanged files parses none");

  pushChange(main.clone, "plan/tasks.d/W1-T90002-plain.yaml", plainShard("W1-T90002", "A renamed fixture task"));
  parses = mainHeldRebuildFileParses();
  assert.deepEqual(await readMainHeldRebuilds(main.clone.dir), expected);
  assert.equal(mainHeldRebuildFileParses() - parses, 1, "only the changed task file is parsed again");

  pushChange(main.clone, "plan/tasks.d/W1-T90003-held.yaml", heldShard("W1-T90003"));
  assert.deepEqual(await readMainHeldRebuilds(main.clone.dir),
    [...expected, { id: "W1-T90003", prUrl: PR_URL, headSha: HEAD }], "a new held rebuild on main is found");
});

test("held-rebuild parses of one checkout survive a read of another checkout", async t => {
  const first = mainWith(t, "held-rebuild-parse-first", { "plan/tasks.d/W1-T90011-held.yaml": heldShard("W1-T90011") });
  const second = mainWith(t, "held-rebuild-parse-second", {
    "plan/tasks.d/W1-T90012-plain.yaml": plainShard("W1-T90012", "Another plain fixture task"),
  });
  await readMainHeldRebuilds(first.clone.dir);
  await readMainHeldRebuilds(second.clone.dir);

  const parses = mainHeldRebuildFileParses();
  assert.deepEqual(await readMainHeldRebuilds(first.clone.dir), [{ id: "W1-T90011", prUrl: PR_URL, headSha: HEAD }]);
  assert.deepEqual(await readMainHeldRebuilds(second.clone.dir), []);
  assert.equal(mainHeldRebuildFileParses() - parses, 0, "neither checkout's unchanged files are parsed again");
});
