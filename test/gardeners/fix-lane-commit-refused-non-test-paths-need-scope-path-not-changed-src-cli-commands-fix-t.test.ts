import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runFixRung } from "#src/cli/commands/fix.js";
import { defectEventsOf, fixLaneInventoryOf } from "#src/lib/fix-lane-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

test("W1-T11060: fix-lane-commit-refused-non-test-paths-need-scope-path-not-changed-src-cli-commands-fix-t clears without a person (W1-T11060 criterion 1)", async t => {
  const taskId = "W1-T11060";
  const branch = `run-${taskId}-1`;
  const repo = gitRepo({ scope: t });
  repo.git("config", "user.name", "fix lane fixture");
  repo.git("config", "user.email", "fix-lane@example.invalid");
  mkdirSync(join(repo.dir, "src"), { recursive: true });
  const declared = "src/declared.ts";
  const untouched = "src/earlier-pr-edit.ts";
  const touched = "src/round-edit.ts";
  for (const [path, content] of [[declared, "export const declared = 1;\n"],
    [untouched, "export const earlier = 1;\n"], [touched, "export const current = 1;\n"]]) {
    writeFileSync(join(repo.dir, path), content);
  }
  repo.git("add", "src");
  repo.git("commit", "-qm", "seed fix scope paths");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("switch", "-qc", branch);
  writeFileSync(join(repo.dir, untouched), "export const earlier = 2;\n");
  repo.git("commit", "-qam", "edit path before fix round");
  const headSha = repo.git("rev-parse", "HEAD");
  const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };
  const review = { state: "failure" as const, criteria: [], summary: "required checks red", testTheater: false,
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha, reviewerOutcome: "failure" };
  const rows: LedgerRecord[] = [];
  const opened: string[] = [];
  const result = await runFixRung({
    taskId, runId: `${taskId}-test`, task: { id: taskId, title: "repair declared source", files: [declared] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Parameters<typeof runFixRung>[0]["config"],
    budgetUsd: 5, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        writeFileSync(join(repo.dir, touched), "export const current = 2;\n");
        repo.git("add", touched);
        return { text: `FIX_OUTCOME: NEEDS_SCOPE ${untouched},${touched}`, blocks: [], sessionId: "fix",
          costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false, permissionDenials: [],
          childEnvKeys: [], tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, stderr: "",
          model: "sonnet", effort: "medium", compactionEvents: [], qualitySuspect: false, modelUsage: {} };
      },
      fetchPrDiffFiles: async () => [untouched],
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      scopeAmendmentWritePorts: {
        repoDir: repo.dir,
        findShard: () => ({ path: `plan/tasks.d/${taskId}-fixture.yaml`,
          text: `- id: ${taskId}\n  files: [${declared}]\n  acceptance:\n    - claim: repair\n      proof: 'unit test: repair'\n` }),
        probeExisting: () => undefined, lookupIdentity: () => undefined,
        worktreePathFor: () => "/unused", worktreeAdd: () => {}, worktreeRemove: () => {},
        writeFile: () => {}, gitAdd: () => {}, gitCommit: () => "amendment-sha", gitPush: () => {},
        createPr: ({ head }) => { opened.push(head); return { prUrl: "https://github.com/acme/remudero/pull/99", prNumber: 99 }; },
        recordIdentity: () => {}, updateBranch: () => assert.fail("amendment should not need a branch update"),
      },
      waitForCiGreen: async () => assert.fail("fix commit must wait for its scope amendment"),
      runReview: async () => assert.fail("fix commit must wait for its scope amendment"),
      push: () => assert.fail("fix commit must wait for its scope amendment"),
      issues: { create: () => assert.fail("no operator escalation expected"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {}, account: value => value,
    },
  }, fixCommandHost());

  const amendment = rows.find(row => row.step === "fix.scope_amendment");
  assert.equal(amendment?.outcome, "created");
  assert.deepEqual(amendment?.paths, [touched]);
  assert.deepEqual(amendment?.dropped_paths, [untouched]);
  assert.deepEqual(rows.filter(row => row.step === "fix.commit_refused"), []);
  assert.deepEqual(opened, [`scope-amendment/${taskId}-7`]);
  assert.equal(result.reason, "awaiting scope amendment merge");
  const now = Date.now();
  const defects = defectEventsOf(rows, now).filter(event => event.key === "commit-refused:non-test paths need scope");
  assert.deepEqual(defects, [], "the fix-lane gardener sees no refusal to price or hand to a person");
  const inventory = fixLaneInventoryOf(rows, [], new Map(), { ok: true, interventions: [] }, now);
  assert.equal(inventory.priced.some(price => price.key === "commit-refused:non-test paths need scope"), false);
});
