/**
 * W1-T15677. A `grep: <pattern> in <path> >= N` proof keeps the clause-free argv, so its base side is the same grep
 * tree: the blobs it names, never a checkout. The base run answers `pass` only at N or more matched lines.
 */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { buildBaseProofDir, buildBaseProofDirAsync, type BaseProofDir } from "#src/lib/check-proof.js";
import { certainStaleProofs, staleAtDispatchBase } from "#src/lib/proof-base-stale.js";
import { judgeReview, judgeReviewAsync, parseAcceptanceBlock } from "#src/lib/review.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TOKEN = "evidence_token";
const lines = (n: number): string => `unrelated\n${`${TOKEN}\n`.repeat(n)}`;

/** A repo whose `origin/main` holds `baseCounts[path]` matched lines in each file, and whose head holds three. */
function fixture(t: TestContext, baseCounts: Record<string, number>): GitRepo {
  const repo = gitRepo({ kind: "counted-grep-base", scope: t });
  mkdirSync(join(repo.dir, "docs"));
  const write = (count: (path: string) => number): void => {
    for (const path of Object.keys(baseCounts)) writeFileSync(join(repo.dir, path), lines(count(path)));
    repo.git("add", "-A");
  };
  write((path) => baseCounts[path]!);
  writeFileSync(join(repo.dir, "docs/unnamed.txt"), "a checkout would hold this\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(() => 3);
  repo.git("commit", "--quiet", "-m", "head");
  return repo;
}

/** Both base builders over `proofs`, each asserted to have made a grep tree of exactly `targets`. */
async function grepTrees(t: TestContext, repo: GitRepo, proofs: string[], targets: string[]): Promise<BaseProofDir[]> {
  const criteria = proofs.map((proof) => ({ proof }));
  const worktrees: string[] = [];
  const built = [
    buildBaseProofDir(criteria, repo.dir, {
      makeDir: () => ownedFixtureDir(t, "counted-grep-tree").dir,
      addWorktree: (_repo, path) => void worktrees.push(path),
    }),
    await buildBaseProofDirAsync(criteria, repo.dir, { makeDir: () => ownedFixtureDir(t, "counted-grep-tree-async").dir }),
  ];
  for (const base of built) {
    assert.equal(base.baseIsGrepTree, true);
    assert.equal(base.baseIsCheckout, false);
    assert.equal(base.baseWorktreeFailure, undefined);
    const held = readdirSync(base.baseCheckoutDir!, { recursive: true, encoding: "utf8" });
    assert.deepEqual(held.sort(), ["docs", ...targets].sort(), "the tree holds the named blobs and nothing else");
  }
  assert.deepEqual(worktrees, []);
  assert.equal(repo.git("worktree", "list").split("\n").length, 1, "no worktree was added by either builder");
  return built;
}

/** Each proof's `proof_exec` against `base`, from the sync reviewer, which the awaited one must match. */
async function verdicts(repo: GitRepo, base: BaseProofDir, proofs: string[]): Promise<(string | undefined)[]> {
  const body = ["## Acceptance", "", ...proofs.map((proof) => `- claim: The required lines contain evidence\n  proof: ${proof}`)];
  const criteria = parseAcceptanceBlock(body.join("\n"));
  const evidence = { diff: "", report: "", headCheckoutDir: repo.dir, baseCheckoutDir: base.baseCheckoutDir };
  const sync = judgeReview(criteria, evidence).criteria.map((c) => c.proof_exec);
  assert.deepEqual((await judgeReviewAsync(criteria, evidence)).criteria.map((c) => c.proof_exec), sync);
  return sync;
}

test("a counted grep proof materialises its base as a grep tree and never a worktree", async (t) => {
  const repo = fixture(t, { "docs/two.txt": 2 });
  await grepTrees(t, repo, [`grep: ${TOKEN} in docs/two.txt >= 3`], ["docs/two.txt"]);
});

test("a counted proof reads executed_stale at N or more base matches", async (t) => {
  const counts = { "docs/below.txt": 1, "docs/at.txt": 2, "docs/above.txt": 3 };
  const repo = fixture(t, counts);
  const proofs = Object.keys(counts).map((path) => `grep: ${TOKEN} in ${path} >= 2`);
  const expected = ["executed_pass", "executed_stale", "executed_stale"];
  for (const base of await grepTrees(t, repo, proofs, Object.keys(counts))) {
    assert.deepEqual(await verdicts(repo, base, proofs), expected);
  }

  const criteria = proofs.map((proof) => ({ claim: proof, proof }));
  assert.deepEqual(certainStaleProofs(criteria, repo.dir, "origin/main").map((row) => row.proof), proofs.slice(1));
  const dispatch = await staleAtDispatchBase(criteria, repo.dir, "origin/main");
  assert.deepEqual(dispatch.stale.map((row) => row.proof), proofs.slice(1));
  assert.deepEqual(dispatch.unknown, []);
});

test("clause-free and counted grep both read the base as a grep tree", async (t) => {
  const repo = fixture(t, { "docs/one.txt": 1 });
  const clauseFree = `grep: ${TOKEN} in docs/one.txt`;
  const counted = `grep: ${TOKEN} in docs/one.txt >= 2`;
  for (const proofs of [[clauseFree], [counted], [clauseFree, counted]]) {
    await grepTrees(t, repo, proofs, ["docs/one.txt"]);
  }
  for (const base of await grepTrees(t, repo, [clauseFree, counted], ["docs/one.txt"])) {
    assert.deepEqual(await verdicts(repo, base, [clauseFree, counted]), ["executed_stale", "executed_pass"]);
  }
});
