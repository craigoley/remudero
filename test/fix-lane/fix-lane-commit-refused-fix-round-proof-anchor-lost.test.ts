import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readAssertionDropRefusal } from "#src/lib/fix-round-assertion-drop.js";
import { PROOF_ANCHOR_LOST, readProofAnchorRefusal } from "#src/lib/fix-round-proof-anchor.js";
import { resolveProofTestPath } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const cited = "test/anchor.test.ts";
const moved = "test/fix-lane/anchor.test.ts";
const proof = `grep: test("the acceptance anchor" in ${cited}`;
const content = 'test("the acceptance anchor", () => { checkBehavior(); });\n';
const neighbor = "test/neighbor.test.ts";
const neighborContent = 'test("a neighbor", () => { assert.equal(actual(), 1); });\n';

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

test("W1-T20682: fix-lane-commit-refused-fix-round-proof-anchor-lost clears without a person", async (t) => {
  const repo = gitRepo({ scope: t });
  put(repo.dir, cited, content);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed acceptance anchor");
  const base = repo.git("rev-parse", "HEAD");
  // A worker can move a test into its placement folder without changing the acceptance marker.
  put(repo.dir, moved, content);
  rmSync(join(repo.dir, cited));
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [proof]), undefined,
    "the precommit hook sees the untracked replacement and the removed old file");
  repo.git("add", "-A");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [proof]), undefined, "staged move");
  repo.git("commit", "-qm", "move acceptance test into its folder");
  assert.equal(resolveProofTestPath(proof, repo.dir).proof, proof.replace(cited, moved),
    "the reviewer executes the same surviving proof after commit");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, "HEAD", [proof]), undefined, "push hook");
  // The old path may already be stale at the next round's start. Its marker still needs protection.
  const nextBase = repo.git("rev-parse", "HEAD");
  put(repo.dir, moved, 'test("different test", () => { checkBehavior(); });\n');
  assert.match((await readProofAnchorRefusal(repo.dir, nextBase, undefined, [proof]))!, /^fix-round-proof-anchor-lost:/);
});

test("W1-T20682: fix-lane-commit-refused-fix-round-proof-anchor-lost leaves other blockers held", async (t) => {
  const repo = gitRepo({ scope: t });
  put(repo.dir, cited, content);
  put(repo.dir, neighbor, neighborContent);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed acceptance and neighboring assertion");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  put(repo.dir, moved, content);
  rmSync(join(repo.dir, cited));
  put(repo.dir, neighbor, neighborContent.replace("actual(), 1", "actual(), 2"));
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [proof]), undefined);
  assert.match((await readAssertionDropRefusal(repo.dir, base, undefined, [proof]))!, /^fix-round-assertion-drop:/,
    "the earlier production guard still holds a changed main assertion");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "move anchor and change neighboring assertion");
  assert.match((await readAssertionDropRefusal(repo.dir, base, "HEAD", [proof]))!, /^fix-round-assertion-drop:/);
});

test("W1-T20682: fix-lane-commit-refused-fix-round-proof-anchor-lost still refuses while its cause is real", async (t) => {
  const repo = gitRepo({ scope: t });
  put(repo.dir, cited, content);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed acceptance anchor");
  const base = repo.git("rev-parse", "HEAD");
  const refused = async (head?: "HEAD") => {
    assert.ok((await readProofAnchorRefusal(repo.dir, base, head, [proof]))?.startsWith(PROOF_ANCHOR_LOST));
  };
  rmSync(join(repo.dir, cited));
  await refused(); // No surviving test.
  put(repo.dir, moved, 'test("different test", () => { checkBehavior(); });\n');
  await refused(); // Same basename, lost marker.
  put(repo.dir, moved, content);
  put(repo.dir, "test/another/anchor.test.ts", content);
  await refused(); // Ambiguous basename is never guessed.
  rmSync(join(repo.dir, "test/another/anchor.test.ts"));
  put(repo.dir, cited, 'test("different test", () => { checkBehavior(); });\n');
  await refused(); // An existing exact target takes precedence over a matching sibling.
  rmSync(join(repo.dir, cited));
  renameSync(join(repo.dir, moved), join(repo.dir, "test/fix-lane/renamed.test.ts"));
  await refused(); // Moving the marker to a different identity still loses the proof.
  repo.git("add", "-A");
  repo.git("commit", "-qm", "remove the named test identity");
  await refused("HEAD");
});
