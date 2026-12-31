import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { diffAnchor } from "#src/lib/main-repair-acceptance.js";
import { execWhitelistedProof, parseAcceptanceBlock, parseWhitelistedProof } from "#src/lib/review.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import {
  bodyRepairFallback,
  ghPrCreateFillCommand,
  repairRetroAcceptanceBlock,
  runFixRung,
} from "#test/helpers/acceptance-fallback-surface.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const REMOVED = "export const obsoleteMarker = 18984;";
const KEPT = "export const retainedMarker = true;";
const STATIC = "grep: ^export function acceptanceAuthorTimeCheck in src/lib/review.ts";
const ABSENT = `grep-absent: ${REMOVED} in census.txt`;
const PR = "https://github.com/acme/remudero/pull/18984";
const removal = (...lines: string[]) => [
  "diff --git a/census.txt b/census.txt", "--- a/census.txt", "+++ b/census.txt", "@@ -2,2 +1,0 @@",
  ...lines.map((line) => `-${line}`),
].join("\n");

type Rows = Array<{ step: string; extra?: Record<string, unknown> }>;

function openBody(dir: string): string {
  const command = withLiveWritesAllowed(() => ghPrCreateFillCommand(dir, "acme", "remudero", "run-unfiled-18984", "remove obsolete line"));
  const body = command.args.find((arg) => arg.startsWith("body="));
  assert.ok(body);
  return body.slice(5);
}

async function fixBody(t: TestContext, survives = false) {
  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "census.txt"), `${KEPT}\n${REMOVED}\n${survives ? `${REMOVED}\n` : ""}`);
  repo.git("add", "census.txt");
  repo.git("commit", "-qm", "seed removed line");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  writeFileSync(join(repo.dir, "census.txt"), `${KEPT}\n${survives ? `${REMOVED}\n` : ""}`);
  repo.git("commit", "-qam", "remove obsolete line");
  const headSha = repo.git("rev-parse", "HEAD");
  const review = { state: "failure", criteria: [], testTheater: false, summary: "", floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false, headSha, reviewerOutcome: "success" } as ReviewVerdict & { headSha: string; reviewerOutcome: string };
  const gate = { name: "acceptance-author-gate", logTail: "REFUSED (no-header)" };
  const mount = { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 } as const;
  const written: string[] = [];
  const rows: Rows = [];
  const run = () => runFixRung({
    taskId: "PR-18984", runId: "PR-18984-1", task: { id: "PR-18984", title: "remove obsolete line" },
    prUrl: PR, branch: "run-unfiled-18984", worktreePath: repo.dir, initialSessionId: "s", mount,
    settingsFile: join(repo.dir, "settings.json"), config: {} as Config, budgetUsd: 1, strikeCap: 1,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    initialReview: review, ciFailures: [gate], deps: {
      spawn: async () => ({ isError: false } as WorkerResult), waitForCiGreen: async () => "red",
      fetchCiFailures: async () => [gate], fetchPrBody: async () => "no acceptance block",
      updatePrBody: async (_url, body) => { written.push(body); },
      addedTestsAtHead: () => ({ kind: "read", files: [] }), runReview: async () => review,
      push: () => {}, issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment() {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), log: (step, extra) => rows.push({ step, extra }),
      say: () => {}, account: (result) => result,
    },
  });
  return { run, written, rows, repo, base };
}

test("W1-T18984 criterion 1: a removal-backed diff gets a grep-absent proof of its removed line", async (t) => {
  const selected = bodyRepairFallback("no block", [], () => removal(KEPT, REMOVED), undefined, {}, () => `${KEPT}\n`);
  assert.equal(selected[0].proof, ABSENT, "skip a removed line that still survives and use the first qualifying one");
  const { repo, base } = await fixBody(t);
  assert.equal(parseAcceptanceBlock(openBody(repo.dir))[0].proof, ABSENT, "PR creation supplies its real head reader");
  const parsed = parseWhitelistedProof(ABSENT);
  assert.ok(parsed);
  assert.equal(execWhitelistedProof(parsed, repo.dir), "pass");
  const before = repo.addWorktree(join(repo.dir, "base"), "proof-base", base);
  assert.equal(execWhitelistedProof(parsed, before.dir), "fail");

  const fix = await fixBody(t);
  // Dirty worktree text must not override the reviewed commit's contents.
  writeFileSync(join(fix.repo.dir, "census.txt"), `${KEPT}\n${REMOVED}\n`);
  await fix.run();
  assert.equal(fix.written.length, 1);
  assert.equal(parseAcceptanceBlock(fix.written[0])[0].proof, ABSENT, "the fix host reads the diff's commit");
});

test("W1-T18984 criterion 2: a removal-backed diff whose removed line survives at head is refused, not given the static grep", async (t) => {
  for (const text of [`${REMOVED}\n`, `prefix ${REMOVED} suffix\n`, undefined]) {
    const rows: Rows = [];
    assert.throws(() => bodyRepairFallback("no block", [], () => removal(REMOVED),
      (step, extra) => rows.push({ step, extra }), { pr_url: PR }, () => text), /acceptance fallback refused/);
    const refused = rows.find((row) => row.step === "acceptance.fallback.removal_refused");
    assert.equal(refused?.extra?.site, "body-repair");
    assert.equal(refused?.extra?.pr_url, PR);
    assert.match(String(refused?.extra?.reason), /no removed line qualifies/);
  }
  const { repo } = await fixBody(t, true);
  assert.throws(() => openBody(repo.dir), /acceptance fallback refused/, "PR creation publishes no static proof");
  const fix = await fixBody(t, true);
  await assert.rejects(fix.run, /acceptance fallback refused/);
  assert.deepEqual(fix.written, [], "the production fix rung never writes the static fallback");
  assert.ok(fix.rows.some((row) => row.step === "acceptance.fallback.removal_refused"));
});

test("W1-T18984 criterion 3: a diff with a safe added line keeps its anchored grep proof", () => {
  const diff = `${removal(REMOVED)}\n+export const replacementMarker = 18984;\n`;
  const anchor = diffAnchor(diff);
  assert.equal(anchor.kind, "anchored");
  assert.ok(anchor.kind === "anchored");
  const actual = bodyRepairFallback("no block", [], () => diff, undefined, {}, () => { throw Error("must not read head for an added anchor"); });
  assert.equal(actual[0].proof, anchor.proof);
  const commentOnly = "--- a/feature.ts\n+++ b/feature.ts\n@@ -0,0 +1 @@\n+// comment only\n";
  assert.equal(bodyRepairFallback("no block", [], () => commentOnly, undefined, {}, () => "")[0].proof, STATIC);
});

test("W1-T18984 criterion 4: the retro site still refuses a readable no-safe diff as unrepresentable", () => {
  const writes: string[] = [];
  const rows: Rows = [];
  const outcome = repairRetroAcceptanceBlock(PR, (step, extra) => rows.push({ step, extra }), {
    fetchBody: () => "no block", diff: removal(REMOVED), editBody: (_url, body) => writes.push(body),
  });
  assert.equal(outcome, "unrepresentable");
  assert.deepEqual(writes, []);
  assert.ok(rows.some((row) => row.step === "acceptance.repair.unrepresentable"));
  assert.ok(!rows.some((row) => row.step === "acceptance.fallback.removal_refused"));
});
