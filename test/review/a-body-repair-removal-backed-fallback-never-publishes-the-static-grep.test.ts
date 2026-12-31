import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixCommandHelpers, runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { diffAnchor } from "#src/lib/main-repair-acceptance.js";
import { acceptanceAuthorTimeCheck, execWhitelistedProof, parseWhitelistedProof, type ReviewVerdict } from "#src/lib/review.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const REMOVED = "export const obsoleteMarker = 18985;";
const KEPT = "export const retainedMarker = true;";
const STATIC = "grep: ^export function acceptanceAuthorTimeCheck in src/lib/review.ts";
const ABSENT = `grep-absent: ${REMOVED} in census.txt`;
const TRUNCATED = "## Acceptance\n- first claim | grep: retainedMarker in census.txt\n  wrapped claim\n- second claim | grep: obsoleteMarker in census.txt\n";
const removal = (line = REMOVED) => [
  "diff --git a/census.txt b/census.txt", "--- a/census.txt", "+++ b/census.txt", "@@ -1,2 +1 @@",
  `-${line}`, ` ${KEPT}`, "",
].join("\n");
const host = fixCommandHost();
const { bodyRepairFallback } = fixCommandHelpers(host);

test("W1-T18985 criterion 1: a truncated body on a removal-backed diff gets a grep-absent proof, not the static grep", async (t) => {
  assert.equal(acceptanceAuthorTimeCheck(TRUNCATED).defect, "unparseable");
  const { dir } = ownedFixtureDir(t, "body-repair-removal");
  const path = join(dir, "census.txt");
  writeFileSync(path, `${KEPT}\n`);
  let reads = 0;
  const selected = bodyRepairFallback(TRUNCATED, [], () => { reads++; return removal(); }, undefined, {}, dir);
  assert.equal(reads, 1);
  assert.equal(selected[0].proof, ABSENT);
  const parsed = parseWhitelistedProof(selected[0].proof!);
  assert.ok(parsed);
  assert.equal(execWhitelistedProof(parsed, dir), "pass");
  writeFileSync(path, `${REMOVED}\n${KEPT}\n`);
  assert.equal(execWhitelistedProof(parsed, dir), "fail");
  writeFileSync(path, `${KEPT}\n`);

  // Exercise the sweep's extracted rung route, with its ordinary host and the worktree's real head text.
  const review = { state: "failure", criteria: [], testTheater: false, summary: "", floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false, headSha: "deadbeef", reviewerOutcome: "success" } as ReviewVerdict & { headSha: string; reviewerOutcome: string };
  const mount = { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 } as const;
  const gate = { name: "acceptance-author-gate", logTail: "REFUSED (unparseable)" };
  const stop = new Error("fallback observed at body-repair boundary");
  let observed: unknown;
  await assert.rejects(() => runFixRung({
    taskId: "PR-18985", runId: "PR-18985-1", task: { id: "PR-18985", title: "remove obsolete line" },
    prUrl: "https://github.com/acme/remudero/pull/18985", branch: "run-unfiled-18985", worktreePath: dir,
    initialSessionId: "s", mount, settingsFile: join(dir, "settings.json"), config: {} as Config,
    budgetUsd: 1, strikeCap: 1, initialReview: review, ciFailures: [gate],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: dir, reviewerMount: mount },
    deps: {
      spawn: async () => { throw new Error("unexpected worker"); }, waitForCiGreen: async () => "red",
      fetchPrBody: async () => TRUNCATED, addedTestsAtHead: () => ({ kind: "read", files: [] }),
      diffAtHead: () => removal(), runReview: async () => review, push: () => {},
      issues: { create: () => "unused", listOpen: () => [], comment() {} },
      ledgerPath: join(dir, "ledger.ndjson"), log: () => {}, say: () => {}, account: (result) => result,
    },
  }, { ...host, acceptanceGateBodyRepair: (_body, fallback) => { observed = fallback; throw stop; } }), stop);
  assert.deepEqual(observed, selected, "the production caller supplies opts.worktreePath to the fallback");
});

test("W1-T18985 criterion 2: a truncated body on a removal-backed diff with no qualifying removed line is not given the static grep", (t) => {
  const { dir } = ownedFixtureDir(t, "body-repair-removal-refused");
  const path = join(dir, "census.txt");
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const log = (step: string, extra?: Record<string, unknown>) => rows.push({ step, extra });
  for (const text of [`${REMOVED}\n`, `prefix ${REMOVED} suffix\n`, undefined]) {
    if (text === undefined) unlinkSync(path);
    else writeFileSync(path, text);
    assert.throws(() => bodyRepairFallback(TRUNCATED, [], () => removal(), log, { pr_url: "pr" }, dir),
      /acceptance fallback refused: no removed line qualifies/);
  }
  assert.throws(() => bodyRepairFallback(TRUNCATED, [], () => removal("}"), log, {}, dir), /acceptance fallback refused/);
  assert.equal(rows.filter((row) => row.step === "acceptance.fallback.removal_refused").length, 4);
  assert.equal(rows[0].extra?.site, "body-repair");
  assert.equal(rows[0].extra?.pr_url, "pr");
});

test("W1-T18985 criterion 3: an added test still wins the body-repair fallback over a removal-backed diff", () => {
  const headOnly = [{ claim: "added regression", proof: "unit test: added regression" }];
  assert.equal(bodyRepairFallback(TRUNCATED, headOnly, () => { throw new Error("must not read diff"); }), headOnly);
});

test("W1-T18985 criterion 4: a missing-header body with a safe added line keeps its anchored grep proof", () => {
  const diff = `${removal()}+export const replacementMarker = 18985;\n`;
  const anchor = diffAnchor(diff);
  assert.equal(anchor.kind, "anchored");
  assert.ok(anchor.kind === "anchored");
  for (const body of ["no acceptance header", "Acceptance:\n- a claim without a proof\n"]) {
    assert.equal(bodyRepairFallback(body, [], () => diff)[0].proof, anchor.proof);
  }
});

test("body repair preserves static fallback for healthy bodies and other non-removal diffs", () => {
  const healthy = "## Acceptance\n- retained | grep: retainedMarker in census.txt\n";
  assert.equal(acceptanceAuthorTimeCheck(healthy).ok, true);
  assert.equal(bodyRepairFallback(healthy, [], () => { throw new Error("must not read diff"); })[0].proof, STATIC);
  for (const diff of [undefined, "", "--- a/census.txt\n+++ b/census.txt\n@@ -0,0 +1 @@\n+// comment only\n",
    "--- a/census.txt\n+++ b/census.txt\n@@ -0,0 +1 @@\n+export const addedMarker = 18985;\n"]) {
    assert.equal(bodyRepairFallback(TRUNCATED, [], () => diff)[0].proof, STATIC);
  }
});
