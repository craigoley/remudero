import assert from "node:assert/strict";
import { cpSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { placePaths } from "#src/lib/test-placement.js";
import { observeComputedPlacement } from "#src/lib/test-path-resolver.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DECLARED = "test/declared-sketch/fixture-multiple-tests.test.ts";
const OTHER = "test/declared-sketch/fixture-other-test.test.ts";
const TITLE = "the candidate preserves its behavior";
const contents = (marker: string) =>
  `import { sameTestFile } from "#src/lib/test-path-resolver.js";\n// ${marker}\n` +
  `export const answer = sameTestFile("a", "a");\n`;

function fixture(t: TestContext) {
  const repo = gitRepo({ kind: "multiple-test-placement" });
  t.after(() => repo.cleanup());
  cpSync(join(REPO_ROOT, "scripts/test-placement"), join(repo.dir, "scripts/test-placement"), { recursive: true });
  const probe = "test/probe/fixture-multiple-tests.test.ts";
  mkdirSync(dirname(join(repo.dir, probe)), { recursive: true });
  writeFileSync(join(repo.dir, probe), contents(DECLARED));
  const folder = placePaths(repo.dir, [probe], repo.git("rev-parse", "HEAD^{tree}"))[0]!.placement.folder;
  const home = `test/${folder}/fixture-multiple-tests.test.ts`;
  assert.notEqual(dirname(home), dirname(DECLARED));
  mkdirSync(dirname(join(repo.dir, home)), { recursive: true });
  renameSync(join(repo.dir, probe), join(repo.dir, home));
  const observe = (proof: string, declaredFiles = [DECLARED, OTHER]) => observeComputedPlacement({
    root: repo.dir, declaredFiles, proofs: [proof], candidates: [home],
  });
  return { repo, home, observe };
}

test("W1-T20044 criterion 1: a proof that is the declared path ties the moved test beside a second declared test", (t) => {
  const { repo, home, observe } = fixture(t);
  const admitted = observe(`unit test: ${DECLARED}`);
  assert.deepEqual([...admitted.admitted], [home]);
  assert.equal(admitted.refusals.size, 0);

  writeFileSync(join(repo.dir, home), contents(TITLE));
  const missingMarker = observe(`unit test: ${DECLARED}`);
  assert.equal(missingMarker.admitted.size, 0);
  assert.equal(missingMarker.refusals.get(home), `criterion marker(s) not preserved: ${DECLARED}`);
});

test("W1-T20044 criterion 2: a title or another test's path ties no moved test beside a second declared test", (t) => {
  const { repo, home, observe } = fixture(t);
  for (const marker of [TITLE, OTHER]) {
    writeFileSync(join(repo.dir, home), contents(marker));
    const refused = observe(`unit test: ${marker}`);
    assert.equal(refused.admitted.size, 0, marker);
    assert.equal(refused.refusals.get(home), "no criterion marker ties the candidate to the declared test");
    assert.deepEqual([...observe(`unit test: ${marker}`, [DECLARED]).admitted], [home],
      "a sole declared test keeps the existing unit-proof marker rule");
  }
});
