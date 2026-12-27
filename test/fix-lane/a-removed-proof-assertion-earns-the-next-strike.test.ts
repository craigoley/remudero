import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T999998";
const branch = `run-${taskId}-1`;
const path = "test/sweep/fix-review.test.ts";
const title = "a pull request dispatches when no review is in flight";
const acceptance = [{ claim: "dispatch when no review is in flight", proof: `unit test: ${title}` }];
const assertion = 'assert.equal(deferrals(rows).length, 0, "there were no deferrals");';
const before = [
  `test("${title}", () => {`,
  `  ${assertion}`,
  '  assert.ok(dispatched);',
  '});',
  '',
].join("\n");
const weakened = before.replace(`  ${assertion}\n`, "");
const restored = before.replace("  assert.ok(dispatched);", "  assert.ok(dispatched);\n  assert.ok(rows.length > 0);");
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

type Row = { step: string } & Record<string, unknown>;

/** One rung over a branch whose proof-named test holds `before`; the worker commits `edits[n]` on strike n+1. */
async function rung(t: TestContext, edits: readonly string[], { strikeCap, priorRows = [] }: { strikeCap: number; priorRows?: Row[] }) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ bare: true, scope: t });
  repo.git("config", "user.name", "Fix fixture");
  repo.git("config", "user.email", "fix-fixture@example.invalid");
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
  };
  write(".gitignore", "state/\n");
  write("README.md", "fixture\n");
  write(path, before);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  write("README.md", "fixture branch\n");
  repo.git("add", "--", "README.md");
  repo.git("commit", "-qm", "open a proof repair");
  repo.git("push", "-q", "origin", branch);
  const start = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  const rows: Row[] = [...priorRows];
  const pushed: string[] = [];
  const prompts: string[] = [];
  const issues: string[] = [];
  const review = {
    state: "failure", criteria: [{ ...acceptance[0]!, met: false, reason: "red", proof_exec: "not_executable" }],
    summary: "red", headSha: start, reviewerOutcome: "failure", capped: false, floorDegraded: false,
    keywordOnly: false, planOnly: false, testTheater: false,
  } as const;
  const noWrite = () => assert.fail("the fixture has no shard to amend");
  const result = await runFixRung({
    taskId, runId: "removed-assertion-strike", task: { id: taskId, title, acceptance, files: [path] },
    prUrl: "https://github.com/craigoley/remudero/pull/8", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: false } } as Config,
    budgetUsd: 10, strikeCap, guardRoundHead: true, initialReview: { ...review, criteria: [...review.criteria] },
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async (args) => {
        const strike = prompts.push(String(args.prompt));
        write(path, edits[Math.min(strike, edits.length) - 1]!);
        if (repo.git("status", "--porcelain")) repo.git("commit", "-qam", `fix(review): repair proof ${strike}`);
        return {
          provider: "claude", sessionId: "worker", costUsd: 0, numTurns: 1, text: "FIX_OUTCOME: FIXED",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: mount.model, effort: mount.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [path],
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readRemoteBranchHead: async () => remoteHead(),
      readHeadShaForProvenance: () => remoteHead(),
      push: (_cwd, ref, head) => {
        assert.ok(head);
        pushed.push(head);
        repo.git("push", "-q", "origin", `${head}:refs/heads/${ref}`);
      },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, criteria: [], state: "success", reviewerOutcome: "pass", headSha: remoteHead() }),
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => undefined, lookupIdentity: () => undefined, probeExisting: () => undefined,
        worktreePathFor: noWrite, worktreeAdd: noWrite, worktreeRemove: noWrite,
        writeFile: noWrite, gitAdd: noWrite, gitCommit: noWrite, gitPush: noWrite,
        createPr: noWrite, recordIdentity: noWrite, updateBranch: noWrite,
      },
      issues: { create: () => { issues.push("needs-human"); return "https://github.com/craigoley/remudero/issues/8"; },
        listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, pr_number: 8, ...fields }),
      say: () => {}, account: (worker) => worker,
    },
  }, fixCommandHost());
  return { result, rows, pushed, prompts, issues, start, remote: remoteHead() };
}

test("W1-T16626 criterion 1: a removed proof assertion spends the strike, pushes nothing, and the rung goes on; a removed proof assertion spends a strike and lets the next strike repair it", async (t) => {
  const final = await rung(t, [weakened], { strikeCap: 1 });
  assert.equal(final.result.outcome, "stood_down");
  assert.equal(final.result.reason, "assertion-removed");
  assert.deepEqual(final.pushed, []);
  assert.equal(final.remote, final.start);
  assert.deepEqual(final.issues, []);

  const run = await rung(t, [weakened, restored], { strikeCap: 2 });
  assert.equal(run.prompts.length, 2, JSON.stringify(run.rows));
  assert.equal(run.rows.some((row) => row.step === "fix.stood_down"), false);
  const refusal = run.rows.find((row) => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.file, refusal?.test_title, refusal?.count, refusal?.strike],
    ["assertion-removed", path, title, 1, 1]);
  assert.equal(run.rows.find((row) => row.step === "fix.done")?.subtype, "commit_refused");
  // The second strike restored the assertion and added one, so only that commit reaches the remote.
  assert.equal(run.pushed.length, 1, JSON.stringify(run.rows));
  assert.equal(run.remote, run.pushed[0]);
  assert.notEqual(run.result.reason, "assertion-removed");
  assert.equal(run.result.outcome, "fixed");
  assert.deepEqual(run.issues, []);
});

test("a final-strike proof-assertion refusal parks the pull request without opening a needs-human issue", async (t) => {
  const run = await rung(t, [weakened, weakened + "// reworded\n"], { strikeCap: 2 });
  assert.deepEqual(run.pushed, []);
  assert.equal(run.remote, run.start);
  assert.equal(run.prompts.length, 2);
  assert.deepEqual(run.issues, []);
  assert.equal(run.result.outcome, "stood_down");
  assert.equal(run.result.reason, "assertion-removed");
  assert.equal(run.result.strikes, 2);
  assert.equal(run.rows.filter(row => row.step === "fix.stood_down").length, 1);
  const hold = run.rows.find(row => row.step === "fix.stood_down");
  assert.deepEqual([hold?.site, hold?.reason, hold?.strike, hold?.head_sha, hold?.read_head_sha],
    ["rung.strike", "assertion-removed", 2, run.start, run.start]);
  assert.equal(typeof hold?.read_contract_revision, "string");
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused").map(row => row.strike), [1, 2]);
  const refusal = run.rows.findLast(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.file, refusal?.test_title, refusal?.count],
    ["assertion-removed", path, title, 1]);
  assert.deepEqual([hold?.round_id, hold?.round, hold?.mode],
    [refusal?.round_id, refusal?.round, refusal?.mode]);
  assert.equal(run.rows.find(row => row.step === "fix.done")?.subtype, "commit_refused");
  assert.equal(run.rows.some(row => row.step === "fix.exhausted"), false);
});

test("W1-T16626 criterion 2: the next strike's prompt names the file, the test title and the count", async (t) => {
  const run = await rung(t, [weakened, restored], { strikeCap: 2 });
  const [first, second] = run.prompts;
  assert.equal(first?.includes("assertion-removed"), false);
  assert.match(second ?? "", /LAST ROUND'S CHANGE WAS REFUSED — assertion-removed/);
  assert.ok(second?.includes(`${path} — "${title}" (1 assertion(s) removed)`), second);
  assert.match(second ?? "", /restore every assertion listed above[^\n]*add new assertions beside them[^\n]*NEEDS_DESIGN/);

  // A later dispatch is a new invocation that reads only the ledger rows the first one wrote.
  const ledger = run.rows.slice(0, run.rows.findIndex((row) => row.step === "fix.done") + 1)
    .filter((row) => row.step === "fix.commit_refused" || row.step === "fix.done");
  const later = await rung(t, [restored], { strikeCap: 3, priorRows: ledger });
  assert.ok(later.prompts[0]?.includes(`${path} — "${title}" (1 assertion(s) removed)`), later.prompts[0]);
  assert.match(later.prompts[0] ?? "", /restore every assertion listed above/);

  // A round writes one row per refused test, and the prompt names each.
  const second_test = { ...ledger[0]!, test_title: "another proof-named test", count: 2 };
  const done = ledger.find((row) => row.step === "fix.done")!;
  const both = await rung(t, [restored], { strikeCap: 3, priorRows: [ledger[0]!, second_test, done] });
  assert.ok(both.prompts[0]?.includes(`"${title}" (1 assertion(s) removed)`));
  assert.ok(both.prompts[0]?.includes('"another proof-named test" (2 assertion(s) removed)'));
});

test("W1-T16626 criterion 3: a refused removal is never pushed, is still compared with the round start, and the last strike ends the rung", async (t) => {
  // The weakened commit must not become the next round's baseline: a second round that keeps it is refused again.
  const kept = await rung(t, [weakened, weakened + "// reworded\n"], { strikeCap: 2 });
  assert.deepEqual(kept.pushed, [], JSON.stringify(kept.rows));
  assert.equal(kept.remote, kept.start);
  assert.equal(kept.rows.filter((row) => row.step === "fix.commit_refused" && row.reason === "assertion-removed").length, 2);
  assert.equal(kept.prompts.length, 2);

  // The last strike still ends the rung without a push.
  const last = await rung(t, [weakened], { strikeCap: 1 });
  assert.deepEqual(last.pushed, []);
  assert.equal(last.remote, last.start);
  assert.equal(last.prompts.length, 1);
  assert.equal(last.rows.find((row) => row.step === "fix.commit_refused")?.reason, "assertion-removed");
});
