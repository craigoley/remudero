/**
 * W1-T18623 — A MODULE COMPRESSED A SECOND TIME IS STILL COMPARED WITH THE CODE IT HAD BEFORE.
 *
 * OBSERVED on #23658, 2026-12-24: status.ts was compressed again and its two new proofs joined the pin file of the first
 * time. compressionPinBase answered only for an added file, so both proofs passed without comparing anything. Six pull
 * requests before it each carried their own copy of a way round this.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { compressionPinBase } from "#test/helpers/compression-pin.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const MODULE = "src/lib/module.ts";
const PIN = "test/compress-module.test.ts";
const LONG = "// one\n// two\n// three\nexport const value = 1;\n";
const SHORT = "// one to three\nexport const value = 1;\n";
const proof = (id: number, title = "comment compression preserves executable code") => `test("W1-T${id}: ${title}", () => {});\n`;

/** origin/main holds LONG and a pin with one proof; the branch's commit writes `module` and `pin`. */
function branch(t: TestContext, module: string, pin: string) {
  const repo = gitRepo({ kind: "reused-compression-pin" });
  t.after(() => repo.cleanup());
  for (const dir of ["src/lib", "test"]) mkdirSync(join(repo.dir, dir), { recursive: true });
  const write = (source: string, test: string) => {
    writeFileSync(join(repo.dir, MODULE), source);
    writeFileSync(join(repo.dir, PIN), test);
  };
  const commit = (message: string) => { repo.git("add", MODULE, PIN); repo.git("commit", "--quiet", "-m", message); };
  write(LONG, proof(1));
  commit("base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(module, pin);
  commit("head");
  return { repo, write, commit, before: () => compressionPinBase(MODULE, pathToFileURL(join(repo.dir, PIN)).href, repo.dir) };
}

test("W1-T18623 criterion 1: a pull request that adds a compression proof to an existing pin gets the code from before it", async (t) => {
  for (const title of ["comment compression preserves executable code", "the compressed file keeps its executable tokens"]) {
    await t.test(title, (t) => {
      assert.equal(branch(t, SHORT, proof(1) + proof(2, title)).before(), LONG);
    });
  }
});

test("W1-T18623 criterion 2: the reviewer's run on the merge base compares the reused pin too, so it fails there", (t) => {
  const { repo, before } = branch(t, SHORT, proof(1) + proof(2));
  const pin = readFileSync(join(repo.dir, PIN), "utf8");
  repo.git("reset", "--quiet", "--hard", "origin/main");
  assert.equal(before(), undefined, "positive control: the merge base's own pin compares nothing");
  writeFileSync(join(repo.dir, PIN), pin);
  assert.equal(before(), LONG);
  assert.equal(readFileSync(join(repo.dir, MODULE), "utf8"), LONG, "nothing was compressed there, so a proof of fewer lines fails");
});

test("W1-T18623 criterion 3: invariant:a-pin-never-freezes-its-module — a later change to the module or to its pin compares nothing", async (t) => {
  const feature = `${LONG}export const more = 2;\n`;
  await t.test("the module alone", (t) => assert.equal(branch(t, feature, proof(1)).before(), undefined));
  await t.test("the pin's own lines", (t) => assert.equal(branch(t, feature, `// reworded\n${proof(1)}`).before(), undefined));
  await t.test("another kind of test in the pin file", (t) =>
    assert.equal(branch(t, feature, `${proof(1)}test("W1-T2: the module exports more", () => {});\n`).before(), undefined));
  await t.test("after the second compression has merged", (t) => {
    const { repo, write, commit, before } = branch(t, SHORT, proof(1) + proof(2));
    assert.equal(before(), LONG, "positive control: it compares on its own pull request");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    write(feature, proof(1) + proof(2));
    commit("feature");
    assert.equal(before(), undefined);
  });
});
