import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { branch, fixture, prUrl, source, taskId } from "#test/helpers/fix-preflight-round.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

async function runPreflight(t: TestContext, unreadProbes: "none" | "first" | "all") {
  const second = "test/fix-lane/second.test.ts";
  const fx = fixture(t, false, false, {
    [second]: `import assert from "node:assert/strict";
import { test } from "node:test";
import { revision } from "#src/cli/commands/fix.js";
test("reads the candidate revision", () => assert.equal(revision, 1));\n`,
  });
  const origin = fx.repo.git("remote", "get-url", "origin");
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: fx.start, reviewerOutcome: "ci-log" };
  const result = await runFixRung({
    taskId, runId: "preflight-head-read", task: { id: taskId, title: "repair the original check", files: [source] },
    prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial", mount,
    settingsFile: join(fx.repo.dir, "settings.json"),
    config: { root: fx.repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: review, fixPreflightBudgetMs: 120_000,
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        fx.writeSource("stored", 1);
        return { provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false,
          apiError: false, text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(ci): repair the original check",
          blocks: [], stderr: "", permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          qualitySuspect: false, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
          compactionEvents: [] } satisfies WorkerResult;
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }), fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readRemoteBranchHead: async () => fx.remoteHead(), readHeadShaForProvenance: () => fx.remoteHead(),
      push: async (_dir, ref, sha, lease) => {
        if (unreadProbes === "all") fx.repo.git("remote", "set-url", "origin", origin);
        assert.equal(lease, fx.start);
        fx.repo.git("push", "-q", `--force-with-lease=refs/heads/${ref}:${lease}`, "origin", `${sha}:refs/heads/${ref}`);
      },
      waitForCiGreen: async () => "green", runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => {
        rows.push({ step, ...fields });
        if (unreadProbes !== "none" && step === "fix.preflight_started") {
          fx.repo.git("remote", "set-url", "origin", join(fx.repo.dir, "missing-origin"));
        }
        if (unreadProbes === "first" && step === "fix.gate_read_error" && fields?.site === "rung.preflight") {
          fx.repo.git("remote", "set-url", "origin", origin);
        }
      },
      say: () => {}, account: worker => worker,
    },
  }, { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => ({}) });
  const done = rows.find(row => row.step === "fix.done");
  assert.ok(done?.commit_preflight, JSON.stringify(rows));
  const errors = rows.filter(row => row.step === "fix.gate_read_error" && row.site === "rung.preflight");
  return { outcome: result.outcome, preflight: done.commit_preflight as Record<string, unknown>, errors };
}

test("W1-T18639 criterion 1: an unreadable remote-head probe is counted on the commit_preflight row", async t => {
  const { preflight, errors } = await runPreflight(t, "first");
  assert.equal(preflight.outcome, "passed");
  assert.equal(preflight.suites, 2);
  assert.equal(errors.length, 1);
  assert.equal(preflight.unread_head_reads, 1);
});

test("W1-T18639 criterion 2: an answered remote-head probe adds no unread count to the preflight row", async t => {
  const unread = await runPreflight(t, "all");
  assert.equal(unread.preflight.unread_head_reads, 2);
  const answered = await runPreflight(t, "none");
  assert.equal(answered.preflight.outcome, "passed");
  assert.equal(answered.preflight.suites, 2);
  assert.equal(answered.errors.length, 0);
  assert.equal(Object.hasOwn(answered.preflight, "unread_head_reads"), false);
});

test("W1-T18639 criterion 3: an unreadable remote-head probe still lets the round pass and still logs its gate read error", async t => {
  const { outcome, preflight, errors } = await runPreflight(t, "all");
  assert.equal(outcome, "fixed");
  assert.equal(preflight.outcome, "passed");
  assert.equal(preflight.suites, 2);
  assert.equal(errors.length, 2);
  for (const error of errors) {
    assert.equal(error.read, "remote_head_reapply");
    assert.match(String(error.reason), /ls-remote.*missing-origin/s);
  }
  assert.equal(preflight.unread_head_reads, errors.length);
});
