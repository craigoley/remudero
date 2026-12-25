/**
 * W1-T15605 — a revert that only removes lines proves one of them gone with `grep-absent:`, and a revert with no
 * discriminating proof is refused before push instead of opening on a proof that passes at every merge base.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { readRevertProofText, readRevertTreeChecks } from "#src/lib/file-state-proof.js";
import {
  mainRepairRevertCriteria,
  publishRevertOrRefuse,
  type BaseProofGrader,
} from "#src/lib/main-repair-acceptance.js";
import { checkProofBaseGrader, runCheckProofChild } from "#src/lib/repair-proof-grader.js";
import { execWhitelistedProof, parseWhitelistedProof } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** The proof every merge base already passes: the PR-open-time static fallback names this reviewer export. */
const STATIC_FALLBACK = /acceptanceAuthorTimeCheck/;
const KEPT = "recorded 33/53";
const ADDED = "introduced by #10092";

/** A real repository whose offending commit takes `census.txt` from `green` to `red`, then is reverted; `evidence` is
 *  what the revert lane reads off that revert's tree. */
async function revertEvidenceFor(t: TestContext, green: string, red: string) {
  const repo = gitRepo({ scope: t });
  const path = "census.txt";
  writeFileSync(join(repo.dir, path), green);
  repo.git("add", path);
  repo.git("commit", "-qm", "green");
  writeFileSync(join(repo.dir, path), red);
  repo.git("commit", "-qam", "the offending merge");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  repo.git("revert", "--no-edit", base);
  const text = await readRevertProofText(repo.dir, path);
  const evidence = {
    revertDiff: repo.git("diff", "-U0", base, "HEAD"),
    readFile: (asked: string) => (asked === path ? text : undefined),
    treeChecks: await readRevertTreeChecks(repo.dir),
  };
  return { repo, base, path, evidence };
}

/** The lane's last step, with the branch push and the PR open recorded in place of run. */
async function publish(criteria: ReadonlyArray<{ claim: string; proof?: string }>) {
  const rows: Array<Record<string, unknown>> = [];
  const published: string[] = [];
  const outcome = await publishRevertOrRefuse(
    criteria as Array<{ claim: string; proof: string }>,
    { branch: "run-revert" },
    (step, extra) => rows.push({ step, ...extra }),
    async () => {
      published.push(...criteria.map(({ proof }) => proof ?? ""));
      return { prUrl: "opened" };
    },
  );
  return { outcome, rows, published };
}

/** A `git diff -U0` that only removes `lines` from `path`. */
function removal(path: string, ...lines: string[]): string {
  return [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -2,${lines.length} +1,0 @@`,
    ...lines.map((line) => `-${line}`),
  ].join("\n");
}

const request = { offendingSha: "abc123" };
const proofsOf = (criteria: ReadonlyArray<{ proof?: string }>) => criteria.map(({ proof }) => proof ?? "");

test("a removal-only revert proves itself with grep-absent on a line the revert removes", async (t) => {
  const { repo, base, path, evidence } = await revertEvidenceFor(t, `${KEPT}\n`, `${KEPT}\n${ADDED}\n`);
  const grade = checkProofBaseGrader(REPO_ROOT, base, (argv, options) => runCheckProofChild(argv, { ...options, cwd: repo.dir }));
  const { criteria, stale } = await mainRepairRevertCriteria({ offendingSha: base }, evidence, grade);

  const absent = `grep-absent: ${ADDED} in ${path}`;
  assert.ok(proofsOf(criteria).includes(absent), proofsOf(criteria).join("\n"));
  assert.deepEqual(stale, [], "the real grader kept every proof");
  const { published } = await publish(criteria);
  assert.ok(published.includes(absent));
  assert.ok(published.every((proof) => !STATIC_FALLBACK.test(proof)));

  // The proof fails on the offending commit and passes on the revert.
  const atBase = repo.addWorktree(join(repo.dir, "proof-base"), "proof-base", base);
  assert.equal(execWhitelistedProof(parseWhitelistedProof(absent)!, atBase.dir), "fail");
  assert.equal(execWhitelistedProof(parseWhitelistedProof(absent)!, repo.dir), "pass");
});

test("a removal-only revert with no distinctive removed line is refused and opens no PR", async (t) => {
  const assertRefused = async (criteria: ReadonlyArray<{ claim: string; proof?: string }>) => {
    assert.deepEqual(proofsOf(criteria), []);
    const { outcome, rows, published } = await publish(criteria);
    assert.deepEqual(outcome, { refused: "no-discriminating-proof" });
    assert.deepEqual(published, [], "nothing was pushed or opened");
    assert.equal(rows.filter((row) => row.step === "main-repair.revert_refused_no_discriminator").length, 1);
  };
  const cases = [
    { name: "a line too short to tell apart", added: "});" },
    { name: "a duplicated line the reverted file still holds", added: KEPT },
    { name: "a line the reverted file holds inside a longer one", added: "recorded" },
    { name: "a blank line beside a duplicated one", added: `\n${KEPT}` },
  ];
  // These line counts and blobs differ from the base, so a grader would pass them: none is offered.
  const graders: Array<BaseProofGrader | undefined> = [undefined, async () => "discriminates"];
  for (const { name, added } of cases) {
    await t.test(name, async (sub) => {
      const { base, evidence } = await revertEvidenceFor(sub, `${KEPT}\n`, `${KEPT}\n${added}\n`);
      assert.ok(evidence.treeChecks.length > 0, "the tree state was there to be offered");
      for (const grade of graders) {
        await assertRefused((await mainRepairRevertCriteria({ offendingSha: base }, evidence, grade)).criteria);
      }
    });
  }

  await t.test("a blank line whose count the grader rejects", async (sub) => {
    const { base, evidence } = await revertEvidenceFor(sub, `${KEPT}\n`, `${KEPT}\n\n`);
    await assertRefused((await mainRepairRevertCriteria({ offendingSha: base }, evidence, async () => "stale")).criteria);
  });

  await t.test("a suite inferred from the diff and never compared with the base", async () => {
    const evidence = { revertDiff: removal("test/census.test.ts", "});"), readFile: () => `${KEPT}\n` };
    await assertRefused((await mainRepairRevertCriteria(request, evidence, undefined)).criteria);
    assert.deepEqual(proofsOf((await mainRepairRevertCriteria(request, evidence, async () => "discriminates")).criteria),
      ["unit test: test/census.test.ts"], "a suite that fails at the base is still a proof");
  });

  await t.test("a duplicated line under a path git quotes", async () => {
    const revertDiff = [
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"', '--- "a/caf\\303\\251.txt"', '+++ "b/caf\\303\\251.txt"',
      "@@ -2 +1,0 @@", `-${KEPT}`,
    ].join("\n");
    const treeChecks = [{ kind: "entry" as const, path: "café.txt", mode: "100644", oid: "a".repeat(40) }];
    const readFile = (path: string) => (path === "café.txt" ? `${KEPT}\n` : undefined);
    await assertRefused((await mainRepairRevertCriteria(request, { revertDiff, readFile, treeChecks }, undefined)).criteria);
  });
});

test("mainRepairRevertCriteria never returns the static fallback", async () => {
  const absent = `grep-absent: ${ADDED} in census.txt`;
  const evidence = { revertDiff: removal("census.txt", ADDED), readFile: () => `${KEPT}\n` };
  for (const grade of [undefined, async () => "discriminates" as const, async () => "unknown" as const]) {
    const { criteria } = await mainRepairRevertCriteria(request, evidence, grade);
    assert.ok(proofsOf(criteria).includes(absent), proofsOf(criteria).join("\n"));
    assert.ok(proofsOf(criteria).every((proof) => !STATIC_FALLBACK.test(proof)));
  }
  assert.deepEqual(await mainRepairRevertCriteria(request, {}, undefined), { criteria: [], stale: [] });
  assert.deepEqual((await mainRepairRevertCriteria(request, evidence, async () => "stale")).criteria, []);

  // A BRE metacharacter is escaped, so the proof still names the literal line.
  const bracketed = await mainRepairRevertCriteria(
    request, { revertDiff: removal("census.txt", "  seen[index] = true; // why?"), readFile: () => "" }, undefined);
  assert.ok(proofsOf(bracketed.criteria).includes("grep-absent: seen\\[index\\] = true; // why[?] in census.txt"),
    proofsOf(bracketed.criteria).join("\n"));

  // None of these can be stated as an absence that discriminates.
  const unusable = [
    { path: "census.txt", line: "x".repeat(513), text: "" },
    { path: "census.txt", line: "written in census.txt", text: "" },
    { path: "census.txt", line: "replaced \uFFFD byte", text: "" },
    { path: "census.txt", line: ADDED, text: `prefix ${ADDED} suffix\n` },
    { path: "census.txt", line: ADDED, text: undefined },
    { path: "Makefile", line: ADDED, text: "" },
    { path: "build scripts/check.sh", line: ADDED, text: "" },
  ];
  for (const { path, line, text } of unusable) {
    const { criteria } = await mainRepairRevertCriteria(
      request, { revertDiff: removal(path, line), readFile: () => text }, undefined);
    assert.ok(proofsOf(criteria).every((proof) => !proof.startsWith("grep-absent:")), `${path}: ${line.slice(0, 40)}`);
  }
});

test("a revert without a discriminator is refused before push and never uses the static fallback", async () => {
  // Graded or not: an ungraded revert with no candidate at all is the case that used to open on the fallback.
  const rejecting: BaseProofGrader[] = [async () => "head-failed", async () => "stale"];
  for (const grade of [undefined, ...rejecting]) {
    const evidence = grade ? { revertDiff: removal("census.txt", ADDED), readFile: () => `${KEPT}\n` } : {};
    const { criteria } = await mainRepairRevertCriteria(request, evidence, grade);
    const { outcome, rows, published } = await publish(criteria);
    assert.deepEqual(outcome, { refused: "no-discriminating-proof" });
    assert.deepEqual(published, []);
    assert.deepEqual(rows.map((row) => [row.step, row.branch, row.reason]), [
      ["main-repair.revert_refused_no_discriminator", "run-revert", "no-discriminating-proof"],
      ["main-repair.revert_refused", "run-revert", "no-discriminating-proof"],
    ]);
  }
});

test("a removed line is the last discriminator when the changed suite and tree state prove nothing", async () => {
  const revertDiff = [removal("census.txt", ADDED), removal("test/census.test.ts", "assert.fail();")].join("\n");
  const absent = `grep-absent: ${ADDED} in census.txt`;
  const verdict = await mainRepairRevertCriteria(
    request,
    { revertDiff, readFile: (path) => (path === "census.txt" ? `${KEPT}\n` : undefined) },
    async (proof) => (proof === absent ? "discriminates" : "stale"),
  );
  assert.deepEqual(proofsOf(verdict.criteria), [absent]);
});
