import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { certainStaleProofs, grepOnlyBaseTargets, isDialectGrepProof } from "#src/lib/proof-base-stale.js";
import { grepProofTargetKindAt } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const proof = "grep: FROM in deploy/Dockerfile";
const readTargetKind = (path: string) => grepProofTargetKindAt(REPO_ROOT, path);

test("an extensionless grep proof already matching at the merge base is a certain stale finding", (t) => {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "extensionless-base" });
  mkdirSync(join(repo.dir, "deploy"));
  writeFileSync(join(repo.dir, "deploy/Dockerfile"), "FROM alpine\n");
  repo.git("add", "deploy/Dockerfile");
  repo.git("commit", "--quiet", "-m", "base");
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "change.txt"), "an unrelated change\n");
  repo.git("add", "change.txt");
  repo.git("commit", "--quiet", "-m", "head");

  const criterion = { claim: "the Dockerfile names a base image", proof };
  const facts = (path: string) => grepProofTargetKindAt(repo.dir, path);
  for (const reader of [undefined, facts]) {
    const stale = certainStaleProofs([criterion], repo.dir, base, {}, reader);
    assert.deepEqual(stale, [{
      ...criterion,
      why: `the same grep also matches at the merge base ${base.slice(0, 9)}, so proof-discrimination grades it executed_stale`,
    }]);
  }
});

test("grepOnlyBaseTargets names an extensionless checkout file as its grep-only target", () => {
  assert.equal(readTargetKind("deploy/Dockerfile"), "file");
  assert.deepEqual(grepOnlyBaseTargets([{ proof }]), []);
  assert.deepEqual(grepOnlyBaseTargets([{ proof }], readTargetKind), ["deploy/Dockerfile"]);
  assert.equal(grepOnlyBaseTargets([{ proof }, { proof: "unit test: another proof" }], readTargetKind), undefined);
});

test("isDialectGrepProof admits an extensionless file target only with checkout facts", () => {
  assert.equal(isDialectGrepProof(proof), false);
  assert.equal(isDialectGrepProof(proof, readTargetKind), true);
  for (const target of ["deploy/absent-Dockerfile", "src/lib"]) {
    const nonFileProof = `grep: FROM in ${target}`;
    assert.equal(isDialectGrepProof(nonFileProof, readTargetKind), false);
    assert.deepEqual(grepOnlyBaseTargets([{ proof: nonFileProof }], readTargetKind), []);
  }
  for (const target of ["src/lib/review.ts", "deploy/absent-Dockerfile.txt", "plan/tasks.d"]) {
    const existingProof = `grep: FROM in ${target}`;
    assert.equal(isDialectGrepProof(existingProof), true);
    assert.equal(isDialectGrepProof(existingProof, readTargetKind), true);
    assert.deepEqual(grepOnlyBaseTargets([{ proof: existingProof }], readTargetKind), [target]);
  }
});
