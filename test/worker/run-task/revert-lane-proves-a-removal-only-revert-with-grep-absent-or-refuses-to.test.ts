/**
 * W1-T15605 — a revert that only removes lines proves one of them gone with `grep-absent:`, and a revert with no
 * discriminating proof is refused before push instead of opening on a proof that passes at every merge base.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { mainRepairRevertCriteria, type BaseProofGrader } from "#src/lib/main-repair-acceptance.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { execWhitelistedProof, parseAcceptanceBlock, parseWhitelistedProof } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { openMainRepairRevertPr } from "#src/run-task.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";

const REVERT_PR = "https://github.com/craigoley/remudero/pull/10103";
/** The proof every merge base already passes: the PR-open-time static fallback names this reviewer export. */
const STATIC_FALLBACK = /acceptanceAuthorTimeCheck/;
const KEPT = "recorded 33/53";
const ADDED = "introduced by #10092";

/** A real origin and clone whose `main` head is an offending merge taking `census.txt` from `green` to `red`; its
 *  revert goes through the production opener. */
function revertWorld(t: TestContext, green: string, red: string) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15605-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { origin, clone } = originWithClone(join(root, "repos", "fixture-repo"), { scope: t, seed: { "census.txt": green } });
  writeFileSync(join(clone.dir, "census.txt"), red);
  clone.git("commit", "--quiet", "-am", "the offending merge");
  clone.git("push", "--quiet", "origin", "main");
  const offending = clone.git("rev-parse", "HEAD");
  const prs: string[] = [];
  const fetch = ((args: string[]) => {
    prs.push(args.find((arg) => arg.startsWith("body="))!.slice("body=".length));
    return { html_url: REVERT_PR };
  }) as GhApiFetcher;
  const ledgerPath = join(root, "ledger.ndjson");
  return {
    prs,
    origin,
    clone,
    rows: (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step),
    branches: () => origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n").sort(),
    revert: async (grader?: () => BaseProofGrader | undefined) => {
      const identity = {
        GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
        GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
        GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
        GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
      };
      const saved = { ...process.env };
      Object.assign(process.env, identity);
      const request = {
        branch: "main", headSha: offending, offendingSha: offending, failingChecks: ["ci"], whyFixInsufficient: "no progress",
      };
      try {
        return await withLiveWritesAllowed(() =>
          openMainRepairRevertPr("craigoley", "fixture-repo", { root } as Config, request, ledgerPath, "R-15605", fetch, [], grader));
      } finally {
        for (const key of Object.keys(identity)) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    },
  };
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
  const world = revertWorld(t, `${KEPT}\n`, `${KEPT}\n${ADDED}\n`);
  assert.deepEqual(await world.revert(), { prUrl: REVERT_PR });

  const proofs = proofsOf(parseAcceptanceBlock(world.prs[0]!));
  const absent = `grep-absent: ${ADDED} in census.txt`;
  assert.ok(proofs.includes(absent), proofs.join("\n"));
  assert.doesNotMatch(world.prs[0]!, STATIC_FALLBACK);
  assert.equal(world.rows("main-repair.revert_pr_opened")[0]?.stale_proofs, undefined, "the real grader kept every proof");

  // The proof fails on the offending head and passes on the pushed revert.
  const branch = world.branches().find((name) => name !== "main")!;
  for (const [ref, verdict] of [["main", "fail"], [branch, "pass"]] as const) {
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15605-tree-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "census.txt"), `${world.origin.git("show", `${ref}:census.txt`)}\n`);
    assert.equal(execWhitelistedProof(parseWhitelistedProof(absent)!, dir), verdict, ref);
  }
});

test("a removal-only revert with no distinctive removed line is refused and opens no PR", async (t) => {
  const cases = [
    { name: "a blank line", added: "" },
    { name: "a line too short to tell apart", added: "});" },
    { name: "a line the reverted file still holds", added: KEPT },
  ];
  for (const { name, added } of cases) {
    await t.test(name, async (sub) => {
      const world = revertWorld(sub, `${KEPT}\n`, `${KEPT}\n${added}\n`);
      const graded: string[] = [];
      // No tree-state proof discriminates here, so only a distinctive removed line could have carried the revert.
      const outcome = await world.revert(() => async (proof) => {
        graded.push(proof);
        return "stale";
      });

      assert.deepEqual(outcome, { refused: "no-discriminating-proof" });
      assert.ok(graded.length > 0 && graded.every((proof) => !proof.startsWith("grep-absent:")), graded.join("\n"));
      assert.equal(world.rows("main-repair.revert_refused_no_discriminator").length, 1);
      assert.deepEqual(world.branches(), ["main"], "nothing was pushed");
      assert.deepEqual(world.prs, []);
    });
  }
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

test("a revert without a discriminator is refused before push and never uses the static fallback", async (t) => {
  const world = revertWorld(t, `${KEPT}\n`, `${KEPT}\n\n`);
  const outcome = await world.revert(() => async () => "head-failed");

  assert.deepEqual(outcome, { refused: "no-discriminating-proof" });
  const [refused] = world.rows("main-repair.revert_refused_no_discriminator");
  assert.equal(refused?.reason, "no-discriminating-proof");
  assert.deepEqual(world.branches(), ["main"]);
  assert.deepEqual(world.prs, []);

  // An ungraded revert still opens on its own tree-state proof, never on the fallback.
  assert.deepEqual(await world.revert(() => undefined), { prUrl: REVERT_PR });
  assert.ok(parseAcceptanceBlock(world.prs[0]!).length > 0);
  assert.doesNotMatch(world.prs[0]!, STATIC_FALLBACK);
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
