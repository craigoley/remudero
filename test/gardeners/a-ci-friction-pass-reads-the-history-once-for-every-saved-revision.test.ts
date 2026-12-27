import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { gitCiFrictionOwnerSearch } from "#src/lib/ci-friction-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

/** Five commits that each add one file, a change to one of them, and a merged side branch that adds another. */
function past(scope: TestContext) {
  const repo = gitRepo({ scope });
  const revisions: string[] = [];
  const commit = (file: string, text = ""): void => {
    writeFileSync(join(repo.dir, file), text);
    repo.git("add", file);
    repo.git("commit", "-qm", `test: ${file}`);
    revisions.push(repo.git("rev-parse", "HEAD").trim());
  };
  for (const name of ["a", "b", "c"]) commit(`${name}.test.ts`);
  repo.git("checkout", "-qb", "side");
  commit("side.test.ts");
  repo.git("checkout", "-q", "main");
  commit("d.test.ts");
  repo.git("merge", "-q", "--no-ff", "-m", "chore: merge side", "side");
  commit("a.test.ts", "changed\n");
  commit("e.test.ts");
  return { repo, revisions };
}

test("a CI friction pass reads the history once however many revisions its journal saved", (t) => {
  const { repo, revisions } = past(t);
  let calls = 0;
  const search = gitCiFrictionOwnerSearch((args) => { calls++; return repo.git(...args); }, "main");
  search.addedSince!(revisions[0]!);
  const once = calls;
  for (const revision of revisions) search.addedSince!(revision);
  assert.equal(calls, once);
});

test("the paths added since each saved revision are the ones git's own range read names", (t) => {
  const { repo, revisions } = past(t);
  const search = gitCiFrictionOwnerSearch((args) => repo.git(...args), "main");
  for (const revision of revisions) {
    const range = repo.git("log", "--diff-filter=A", "--name-only", "--format=", `${revision}..main`).split("\n").filter(Boolean);
    assert.deepEqual([...search.addedSince!(revision)!].sort(), [...new Set(range)].sort(), revision);
  }
});

test("a saved revision that main's history does not hold vouches for nothing", (t) => {
  const { repo } = past(t);
  repo.git("checkout", "-qb", "unmerged");
  repo.git("commit", "-q", "--allow-empty", "-m", "test: never merged");
  const search = gitCiFrictionOwnerSearch((args) => repo.git(...args), "main");
  assert.equal(search.addedSince!(repo.git("rev-parse", "unmerged").trim()), undefined);
  assert.equal(search.addedSince!("f".repeat(40)), undefined);
});
