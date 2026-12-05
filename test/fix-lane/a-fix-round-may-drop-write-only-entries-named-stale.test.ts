import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { WRITE_ONLY_LEDGER_BASELINE as BASELINE_PATH } from "#src/lib/baseline-self-serve.js";
import type { Config } from "#src/lib/config.js";
import { requestScopeAmendment, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { prBranchRepo } from "#test/helpers/pr-branch-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T13354";
const branch = `run-${taskId}-1`;
const source = "src/lib/dispatch.ts";
const otherInstrument = "scripts/comment-load-baseline.json";
const stale = ["dispatch.lane_target", "dispatch.lane_target_held"];
const live = "dispatch.retained";
const recorded = { "dispatch.audit": "record only" };
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

function ledger(writeOnly = [live], recordOnly: Record<string, string> = recorded, note = "debt only shrinks") {
  return `${JSON.stringify({ _comment: note, writeOnly, recordOnly }, null, 2)}\n`;
}

function emits(...steps: string[]): string {
  return steps.map((step) => `log(${JSON.stringify(step)}, {});\n`).join("");
}

function scopeRequest(paths: string[]): WorkerResult {
  return {
    text: `REPORT:\nFIX_OUTCOME: NEEDS_SCOPE ${paths.join(",")}\nCOMMIT_MESSAGE: fix(dispatch): repair ledger baseline`,
    sessionId: "fix-session", costUsd: 1, numTurns: 1, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
    tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false, provider: "codex",
  };
}

test("W1-T16028 criterion 2: instrument growth and edits beyond stale debt removal still escalate", async (t) => {
  const cases = [
    { name: "writeOnly addition", edits: { [BASELINE_PATH]: ledger(["dispatch.new", live]) } },
    { name: "recordOnly addition", edits: { [BASELINE_PATH]: ledger([live], { ...recorded, "dispatch.new": "new audit row" }) } },
    { name: "live debt removal", edits: { [BASELINE_PATH]: ledger([]) } },
    { name: "recordOnly removal", edits: { [BASELINE_PATH]: ledger([live], {}) } },
    { name: "baseline metadata edit", edits: { [BASELINE_PATH]: ledger([live], recorded, "changed") } },
    { name: "another instrument alongside the stale removals", edits: { [BASELINE_PATH]: ledger(), [otherInstrument]: "{\"changed\":true}\n" } },
  ];
  for (const { name, edits } of cases) {
    await t.test(name, async (subtest) => {
      const { repo, head, write } = prBranchRepo(subtest, {
        kind: "write-only-instrument-scope", branch,
        main: { [BASELINE_PATH]: ledger([...stale, live]), [otherInstrument]: "{}\n",
          [source]: emits(...stale, live, "dispatch.audit") },
        pr: { [source]: emits(live, "dispatch.audit", "dispatch.new") },
      });
      const ratchet = spawnSync(process.execPath, ["--run", "write-only-ledger-step", "--", "--root", repo.dir],
        { cwd: REPO_ROOT, encoding: "utf8" });
      assert.equal(ratchet.status, 1, ratchet.stderr);
      const signature = ratchet.stdout;
      assert.match(signature, /^STALE [^\n]+\n  dispatch\.lane_target\n  dispatch\.lane_target_held\nRemove each/m);

      const requested = Object.keys(edits);
      const prUrl = "https://github.com/acme/remudero/pull/21613";
      for (const path of requested) {
        assert.deepEqual(requestScopeAmendment({ taskId, prUrl, headRef: branch, prNumber: 21613, headSha: head,
          paths: [path], changedPaths: requested }, {} as ProofAmendmentWritePorts),
        { kind: "refused", reason: "instrument-path", detail: path });
      }
      const rows: Array<{ step: string } & Record<string, unknown>> = [];
      const issues: string[] = [];
      const result = await runFixRung({
        taskId, branch, runId: "write-only-instrument-scope", worktreePath: repo.dir,
        task: { id: taskId, title: "repair dispatch lane targeting", files: [source] },
        prUrl, initialSessionId: "initial", mount,
        settingsFile: join(repo.dir, "settings.json"),
        config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
        budgetUsd: 5, strikeCap: 1,
        initialReview: { state: "failure", headSha: head, criteria: [], testTheater: false, summary: signature,
          floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "sweep-reconstructed-ci-log" },
        ciFailures: [{ name: "comment-load-ratchet", logTail: signature }],
        reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
        escalationJudge: async () => ({ decision: "deliver", reason: "instrument scope needs operator review" }),
        deps: {
          spawn: async () => {
            for (const [path, text] of Object.entries(edits)) write(path, text);
            return scopeRequest(requested);
          },
          fetchPrBody: async () => `Remudero-Task: ${taskId}\n`,
          fetchPrDiffFiles: async () => [source],
          push: () => assert.fail("an instrument scope escalation must leave the edit local"),
          waitForCiGreen: async () => assert.fail("an instrument scope escalation has no push to check"),
          runReview: async () => assert.fail("an instrument scope escalation has no push to review"),
          issues: { create: (_title, body) => { issues.push(body); return "https://github.com/acme/remudero/issues/1"; },
            listOpen: () => [], comment: () => {} },
          log: (step, fields) => { rows.push({ step, ...fields }); },
          ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows, say: () => {}, account: (worker) => worker,
        },
      });
      assert.equal(result.outcome, "stood_down");
      const standDown = rows.find((row) => row.step === "fix.stood_down");
      assert.equal(standDown?.site, "rung.instrument_scope");
      assert.deepEqual(standDown?.paths, [...requested].sort());
      assert.equal(issues.length, 1);
      assert.match(issues[0]!, /instrument-path/);
      assert.equal(repo.git("rev-parse", "HEAD"), head);
    });
  }
});
