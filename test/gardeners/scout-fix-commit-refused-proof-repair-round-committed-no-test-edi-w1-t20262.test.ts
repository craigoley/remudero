import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { runFixRung } from "#src/cli/commands/fix.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";

async function repair(report: string, commitOutsideScope = false) {
  const repo = gitRepo({ kind: "proof-repair-hand-off" });
  const rows: Array<Record<string, unknown>> = [];
  const head = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", head);
  const proof = "unit test: repair";
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  let pushes = 0;
  try {
    const result = await runFixRung({
      taskId: "W1-T20262", runId: "proof-repair-hand-off",
      task: { id: "W1-T20262", title: "repair proof", files: ["test/repair.test.ts"] },
      prUrl: "https://github.com/acme/remudero/pull/20262", branch: "run-W1-T20262-1",
      worktreePath: repo.dir, initialSessionId: "", mount,
      settingsFile: join(repo.dir, "settings.json"), config: {} as Config, budgetUsd: 5, strikeCap: 1,
      initialReview: {
        state: "failure", criteria: [{ claim: "repair", proof, met: true, reason: "proof also passes at base", proof_exec: "executed_stale" }],
        testTheater: false, summary: "stale proof", floorDegraded: false, capped: true,
        keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "sweep-reconstructed",
      },
      proofDiscrimination: { source: "gate-log", proofs: [{ claim: "repair", proof, proofExec: "executed_stale" }] },
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
      escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
      deps: {
        spawn: async () => {
          if (commitOutsideScope) {
            writeFileSync(join(repo.dir, "README.md"), "worker edit\n");
            repo.git("add", "README.md");
            repo.git("commit", "-qm", "worker edit");
          }
          return { sessionId: "fix-session", text: report, blocks: [], stderr: "", subtype: "success",
            isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
            costUsd: 0, numTurns: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false } as WorkerResult;
        },
        waitForCiGreen: async () => "red",
        runReview: async () => { throw new Error("unexpected review"); },
        fetchPrBody: async () => "Remudero-Task: W1-T20262",
        push: () => { pushes++; },
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
        log: (step, extra) => rows.push({ step, task_id: "W1-T20262", ...extra }),
        say: () => {}, account: r => r,
      },
    }, fixCommandHost());
    return { result, rows, pushes };
  } finally {
    repo.cleanup();
  }
}

test("W1-T20262: fix.commit_refused no longer recurs", async () => {
  const { result, rows, pushes } = await repair("REPORT\nFIX_OUTCOME: NEEDS_DESIGN clarify retry ownership");
  assert.equal(result.outcome, "needs_design");
  assert.equal(rows.find(row => row.step === "fix.needs_design")?.reason, "clarify retry ownership");
  assert.equal(rows.filter(row => row.step === "fix.commit_refused").length, 0);
  assert.equal(pushes, 0);
});

test("W1-T20262: the symptom is still recorded when its failure occurs", async () => {
  const { rows, pushes } = await repair("REPORT\nCOMMIT_MESSAGE: test(proof): repair title");
  assert.equal(rows.find(row => row.step === "fix.commit_refused")?.reason,
    "proof-repair round committed no test edit — nothing was pushed");
  assert.equal(pushes, 0);
});

test("W1-T20262: a hand-off with a worker commit still validates test scope", async () => {
  const { rows, pushes } = await repair("REPORT\nFIX_OUTCOME: NEEDS_DESIGN clarify retry ownership", true);
  assert.match(String(rows.find(row => row.step === "fix.commit_refused")?.reason), /outside the PR's test files/);
  assert.equal(pushes, 0);
});
