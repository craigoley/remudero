import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { INSTRUMENT_GRANT_SHADOW_STEP } from "#src/lib/instrument-grant.js";
import { isUngrantableInstrumentPath } from "#src/lib/proof-amendment.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const baselinePath = "scripts/write-only-ledger-step-baseline.json";
const otherInstrument = "scripts/another-ratchet.mjs";
const ownPath = "src/read.ts";
const stale = ["dispatch.lane_target", "dispatch.lane_target_held"];
const live = "dispatch.live";
const recordOnly = { "dispatch.audit": "an audit row" };
const baseline = (writeOnly: string[], recorded: Record<string, string> = recordOnly) =>
  JSON.stringify({ _comment: "write-only debt", writeOnly, recordOnly: recorded }, null, 2) + "\n";
const shrink = baseline([live]);

function fixture(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "write-only-scope" });
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), content);
  };
  put(baselinePath, baseline([...stale, live]));
  put(otherInstrument, "export const bound = 1;\n");
  put("src/write.ts", [...stale, live].map((step) => `log(${JSON.stringify(step)}, {});`).join("\n"));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const taskId = "W1-T13354";
  const branch = `run-${taskId}-1`;
  repo.git("checkout", "-qb", branch);
  put(ownPath, `export const read = (row) => row.step === "${stale[0]}" || row.step === "${stale[1]}";\n`);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "read the two lane rows");
  return { repo, put, taskId, branch, headSha: repo.git("rev-parse", "HEAD") };
}

async function fixRound(scope: TestContext, example: { text: string; extraInstrument?: boolean; missingBase?: boolean }) {
  const { repo, put, taskId, branch, headSha } = fixture(scope);
  const prUrl = "https://github.com/acme/remudero/pull/21613";
  const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };
  const review = {
    state: "failure" as const, headSha, reviewerOutcome: "failure",
    criteria: [{ claim: "lane rows", proof: "unit test: lane rows", met: false,
      reason: "red", proof_exec: "not_executable" as const }],
    summary: "ratchet red", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
  };
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  let pushCount = 0;
  const result = await runFixRung({
    taskId, runId: "write-only-scope", branch, prUrl, worktreePath: repo.dir, initialSessionId: "initial", mount,
    settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    task: { id: taskId, title: "read lane rows", files: [ownPath] },
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "instrument scope" }),
    deps: {
      spawn: async () => {
        put(baselinePath, example.text);
        if (example.extraInstrument) put(otherInstrument, "export const bound = 2;\n");
        if (example.missingBase) repo.git("update-ref", "-d", "refs/remotes/origin/main");
        return {
          text: `FIX_OUTCOME: NEEDS_SCOPE ${baselinePath}\nCOMMIT_MESSAGE: fix(ledger): repair lane rows`,
          blocks: [], sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false,
          apiError: false, permissionDenials: [], childEnvKeys: [], tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          stderr: "", model: "sonnet", effort: "medium", compactionEvents: [], qualitySuspect: false, modelUsage: {}, provider: "codex",
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [ownPath],
      push: () => { pushCount++; },
      waitForCiGreen: async () => "green",
      runReview: async () => review,
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, ...fields }), say: () => {}, account: (worker) => worker,
    },
  });
  return { result, rows, pushCount, judgement: rows.find((row) => row.step === INSTRUMENT_GRANT_SHADOW_STEP) };
}

test("the instrument shadow judge verifies the two lane rows against the real ratchet", async (t) => {
  const { judgement } = await fixRound(t, { text: shrink });
  assert.equal(judgement?.verdict, "would_grant");
  assert.deepEqual(judgement?.stale_entries, stale);
  assert.equal((judgement?.judged as Array<{ verdict: string }>)[0]?.verdict, "stale-removal");
});

test("the instrument shadow judge records a failed ratchet measurement", async (t) => {
  const { judgement } = await fixRound(t, { text: shrink, missingBase: true });
  assert.equal(judgement?.verdict, "would_escalate");
  assert.match(String(judgement?.stale_check_error), /cannot resolve the merge base/);
});

test("W1-T16028 criterion 2: other instrument edits retain the fix rung's stand-down", async (t) => {
  assert.ok(isUngrantableInstrumentPath(baselinePath));
  assert.ok(isUngrantableInstrumentPath(otherInstrument));
  const cases = [
    { name: "writeOnly growth", text: baseline(["dispatch.added", ...stale, live]) },
    { name: "recordOnly growth", text: baseline([...stale, live], { "dispatch.added": "new audit row", ...recordOnly }) },
    { name: "recordOnly growth with stale deletions", text: baseline([live], { "dispatch.added": "new audit row", ...recordOnly }) },
    { name: "non-stale deletion", text: baseline([]) },
    { name: "partial stale deletion", text: baseline([stale[1]!, live]) },
    { name: "other baseline edit", text: shrink.replace("write-only debt", "edited comment") },
    { name: "another instrument path", text: shrink, extraInstrument: true },
  ];
  for (const example of cases) await t.test(example.name, async (scope) => {
    const { result, rows, judgement, pushCount } = await fixRound(scope, example);
    assert.equal(result.outcome, "stood_down");
    assert.ok(rows.some((row) => row.step === "fix.stood_down" && row.site === "rung.instrument_scope"));
    assert.equal(judgement?.verdict, "would_escalate");
    assert.equal(judgement.stale_entries, undefined);
    assert.equal(pushCount, 0);
  });
});
