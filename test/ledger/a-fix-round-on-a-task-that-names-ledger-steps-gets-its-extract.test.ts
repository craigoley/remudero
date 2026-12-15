// A fix round cannot read the state directory either. A task naming ledger steps gets the same extract its build had,
// so a "unmeasured" report under review can be answered by the fix lane instead of parking for an operator.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { LedgerEvidenceSpec } from "#src/lib/plan.js";
import type { CriterionVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const criteria: CriterionVerdict[] = [
  { claim: "lists every npm install", proof: "grep: ## npm invocations in docs/x.md", met: false, reason: "every cell reads unmeasured", proof_exec: "executed_pass" },
];
const mount = { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 };
type Row = Record<string, unknown> & { step: string };

async function fixRound(ledgerEvidence?: LedgerEvidenceSpec): Promise<{ prompt: string; rows: Row[] }> {
  const task = { id: "W1-T9001", title: "measure npm installs", files: ["docs/x.md"], acceptance: criteria,
    ...(ledgerEvidence === undefined ? {} : { ledger_evidence: ledgerEvidence }) };
  const runId = "W1-T9001-1791151948510";
  const ledger = writeLedger([
    { ts: fixedClock(Date.now() - 3_600_000).iso(), step: "deps.installed", run_id: "W1-T1-1", hash: "h1" },
    { ts: fixedClock(Date.now() - 3_600_000).iso(), step: "worker.activity", run_id: "W1-T1-1" },
  ]);
  const worktree = gitRepo({ kind: "fix-ledger-evidence" }).dir;
  const initialReview = {
    state: "failure" as const, criteria, testTheater: false, summary: "every figure is unmeasured",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    headSha: "a".repeat(40), reviewerOutcome: "success",
  };
  const prompts: string[] = [];
  const rows: Row[] = [];
  try {
    await runFixRung({
      task, taskId: task.id, runId, prUrl: "https://github.com/acme/remudero/pull/1",
      branch: `run-${runId}`, worktreePath: worktree, initialSessionId: "", initialReview,
      mount, settingsFile: join(worktree, "settings.json"), config: {} as Config, budgetUsd: 1, strikeCap: 1,
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: worktree, reviewerMount: mount },
      deps: {
        ledgerLines: () => [], ledgerPath: ledger.path,
        spawn: async (args) => {
          prompts.push(args.prompt);
          return {
            sessionId: "fix", costUsd: 0, numTurns: 1, text: "fixed", blocks: [], stderr: "",
            subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          } satisfies WorkerResult;
        },
        waitForCiGreen: async () => "green",
        runReview: async () => ({ ...initialReview, state: "success", criteria: criteria.map((c) => ({ ...c, met: true })), headSha: "d".repeat(40) }),
        push: () => {}, fetchPrBody: async () => "implemented", fetchPrDiffFiles: async () => task.files,
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        log: (step, extra) => rows.push({ ...extra, step }), say: () => {}, account: (worker) => worker,
      },
    });
    assert.equal(prompts.length, 1, "the fixture dispatches exactly one fix worker");
    return { prompt: prompts[0]!, rows };
  } finally {
    rmSync(ledger.dir, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
  }
}

test("a fix round on a task that names ledger steps is told where its extract is and what it holds", async () => {
  const { prompt, rows } = await fixRound({ steps: ["deps.installed"], window_days: 1 });
  assert.match(prompt, /# LEDGER EVIDENCE\n- LEDGER EVIDENCE for W1-T9001: the daemon extracted 1 host ledger rows/);
  assert.match(prompt, /deps\.installed=1/);
  assert.deepEqual(rows.filter((row) => row.step.startsWith("ledger_evidence.")).map((row) => row.step), ["ledger_evidence.staged"]);
});

test("a fix round on a task that names no ledger steps gets no extract and no evidence row", async () => {
  const { prompt, rows } = await fixRound();
  assert.ok(!prompt.includes("LEDGER EVIDENCE"));
  assert.equal(rows.some((row) => row.step.startsWith("ledger_evidence.")), false);
});
