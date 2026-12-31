// @not-a-rule-suite: Exercises the fixture-copy counter on temporary Git checkouts only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-expect-error The executable .mjs module has no declaration file.
import { countFixtureCopies } from "#scripts/fixture-copy-census.mjs";

const INIT_SITE = 'run(["' + 'init"]);\n';

function checkoutTree(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-population-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    const fullPath = join(root, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, text);
  }
  execFileSync("git", ["in" + "it", "-q"], { cwd: root });
  return root;
}

function commitAll(root: string): void {
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-q", "-m", "x"], { cwd: root });
}

test("W1-T19984 criterion 1: an untracked suite in a git checkout is inspected, not refused", (t) => {
  const root = checkoutTree(t, { "test/a.test.ts": INIT_SITE });
  assert.equal(countFixtureCopies(root).gitInitSites, 1);
});

test("W1-T19984 criterion 2: a suite deleted from the working tree but still indexed is not counted", (t) => {
  const root = checkoutTree(t, { "test/a.test.ts": INIT_SITE, "test/b.test.ts": INIT_SITE });
  commitAll(root);
  rmSync(join(root, "test/a.test.ts"));
  assert.equal(countFixtureCopies(root).gitInitSites, 1);
});

test("W1-T19984 criterion 3: a gitignored suite on disk is still refused by the population check", (t) => {
  const root = checkoutTree(t, { ".gitignore": "test/ignored.test.ts\n", "test/b.test.ts": INIT_SITE });
  commitAll(root);
  writeFileSync(join(root, "test/ignored.test.ts"), INIT_SITE);
  assert.throws(() => countFixtureCopies(root), /must inspect the complete .*test suite population/);
});

test("W1-T19984 criterion 4: a fully committed checkout is inspected over exactly its committed suites", (t) => {
  const root = checkoutTree(t, { "test/a.test.ts": INIT_SITE, "test/x/b.test.ts": INIT_SITE });
  commitAll(root);
  const counts = countFixtureCopies(root);
  assert.equal(counts.gitInitSites, 2);
  assert.equal(counts.gitInitFiles, 2);
});
