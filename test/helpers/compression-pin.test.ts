import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { compressionPinBase } from "#test/helpers/compression-pin.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const SOURCE = "src/lib/module.ts";
const PIN = "test/compress-module.test.ts";
const COMMENTED_SOURCE = "// Reads every listed file.\n// Missing entries are skipped.\n// Returns results.\nexport const x = 1;\n";

function fixture(pinAtBase: boolean, before = "// a long\n// explanation\nexport const x = 1;\n", after = "// short\nexport const x = 1;\n") {
  const repo = gitRepo({ kind: "compression-pin" });
  mkdirSync(join(repo.dir, "src/lib"), { recursive: true });
  mkdirSync(join(repo.dir, "test"), { recursive: true });
  writeFileSync(join(repo.dir, SOURCE), before);
  if (pinAtBase) writeFileSync(join(repo.dir, PIN), "// pin\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, SOURCE), after);
  writeFileSync(join(repo.dir, PIN), "// pin, edited\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "head");
  return { repo, pinUrl: pathToFileURL(join(repo.dir, PIN)).href };
}

test("compressionPinBase returns the merge-base source when the diff adds the pin", () => {
  const { repo, pinUrl } = fixture(false);
  assert.equal(compressionPinBase(SOURCE, pinUrl, repo.dir),
    "// a long\n// explanation\nexport const x = 1;\n");
});

test("compressionPinBase is inert once the pin exists at the merge base", () => {
  const { repo, pinUrl } = fixture(true, COMMENTED_SOURCE,
    "// Reads listed files. Missing entries are skipped. Returns results.\nexport const x = 1;\n");
  assert.equal(compressionPinBase(SOURCE, pinUrl, repo.dir), undefined);
});

test("compressionPinBase throws when the merge base cannot be resolved", () => {
  const { repo, pinUrl } = fixture(false);
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  assert.throws(() => compressionPinBase(SOURCE, pinUrl, repo.dir), /git merge-base failed/);
});

test("compressionPinBase refuses a pin outside the checkout", () => {
  const { repo } = fixture(false);
  assert.throws(() => compressionPinBase(SOURCE, import.meta.url, repo.dir), /must live inside/);
});

test("a compression that cuts a comment in mid-sentence fails its pin, and a whole-sentence one passes", () => {
  const before = "/** Blocks at high risk;\n *  a missing value stays silent. Why: the docs. */\nexport const x = 1;\n// One rule. It reads\n// two files.\nexport const y = 2;\n";
  const run = (after: string) => {
    const { repo, pinUrl } = fixture(false, before, after);
    return compressionPinBase(SOURCE, pinUrl, repo.dir);
  };
  assert.throws(() => run("/** Blocks at high risk;\n */\nexport const x = 1;\n// One rule. It reads\nexport const y = 2;\n"),
    (error: Error) => /mid-sentence/.test(error.message)
      && JSON.stringify((error as assert.AssertionError).actual) === JSON.stringify(["1: Blocks at high risk;", "4: One rule. It reads"]));
  // A rewrite that shortens a line and drops its continuation is a cut too.
  assert.throws(() => run("/** Blocks at high risk;\n *  a missing value stays silent. Why: the docs. */\nexport const x = 1;\n// One rule reads\nexport const y = 2;\n"),
    (error: Error) => JSON.stringify((error as assert.AssertionError).actual) === JSON.stringify(["4: One rule reads"]));
  assert.equal(run("/** Blocks at high risk; a missing value stays silent. */\nexport const x = 1;\n// One rule reads two files.\nexport const y = 2;\n"), before);
  assert.equal(run("export const x = 1;\nexport const y = 2;\n"), before, "removing a whole comment cuts no sentence");
});

test("rewrap criterion 1: a pin refuses a compression that only joins comment lines", () => {
  const { repo, pinUrl } = fixture(false, COMMENTED_SOURCE,
    "// Reads every listed file. Missing entries are skipped. Returns results.\nexport const x = 1;\n");
  assert.throws(() => compressionPinBase(SOURCE, pinUrl, repo.dir), /removed lines: 2, removed words: 0/);
});

test("rewrap criterion 2: a compression that removes text passes, and so does one that only shortens lines", () => {
  const run = (after: string) => {
    const { repo, pinUrl } = fixture(false, COMMENTED_SOURCE, after);
    return compressionPinBase(SOURCE, pinUrl, repo.dir);
  };
  assert.equal(run("// Reads listed files. Missing entries are skipped.\n// Returns results.\nexport const x = 1;\n"), COMMENTED_SOURCE);
  const shortened = COMMENTED_SOURCE.replace("every listed", "each listed");
  assert.equal(run(shortened), COMMENTED_SOURCE);
  assert.equal(run(shortened.trimEnd()), COMMENTED_SOURCE, "a missing final newline does not remove a physical line");
  assert.throws(() => run("// Reads listed files. Missing entries are skipped. Returns results.\nexport const x = 1;\n"),
    /removed lines: 2, removed words: 1/);
});
