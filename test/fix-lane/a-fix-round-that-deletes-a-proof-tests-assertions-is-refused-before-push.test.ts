import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T999999";
const branch = `run-${taskId}-1`;
const path = "test/sweep/fix-review.test.ts";
const outsideScope = "src/outside-scope.ts";
const title = "a pull request dispatches when no review is in flight";
const acceptance = [{ claim: "dispatch when no review is in flight", proof: `unit test: ${title}` }];
const assertion = 'assert.equal(deferrals(rows).length, 0, "there were no deferrals");';
const contextAssertion = 't.assert["equal"](claimKeys, 1);';
const expectAssertion = 'expect(state).not.toBe("pending");';
const before = [
  `test("${title}", (t: TestContext) => {`,
  `  ${assertion}`,
  `  ${contextAssertion}`,
  `  ${expectAssertion}`,
  '  assert.throws(check, TypeError, "check rejects the bad input");',
  '  assert.doesNotThrow(checkValid, "valid input passes the check");',
  '  assert.ok(dispatched);',
  '});',
  'test("another scenario", () => {',
  `  ${assertion}`,
  '});',
  '',
].join("\n");
const deleted = before.replace(`  ${assertion}\n  ${contextAssertion}\n  ${expectAssertion}\n`, "");
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

const branchAssertion = "  assert.ok(rows.length > 0);\n";
const beforeWithBranchAssertion = before.replace("  assert.ok(dispatched);\n", `  assert.ok(dispatched);\n${branchAssertion}`);

async function round(t: TestContext, after: string, kind: "worker" | "scope" | "design", {
  criteria = acceptance, destination = path, mainRewrite, unrelatedMain = false,
}: { criteria?: typeof acceptance | null; destination?: string; mainRewrite?: string; unrelatedMain?: boolean } = {}) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ bare: true, scope: t });
  repo.git("config", "user.name", "Fix fixture");
  repo.git("config", "user.email", "fix-fixture@example.invalid");
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
  };
  write(".gitignore", "state/\n");
  write(outsideScope, "export const original = true;\n");
  if (mainRewrite !== undefined) write(path, before);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  write(path, mainRewrite === undefined ? before : beforeWithBranchAssertion);
  repo.git("add", "--", path);
  repo.git("commit", "-qm", "add a dispatch assertion");
  if (mainRewrite !== undefined) {
    repo.git("checkout", "-q", "main");
    write(path, mainRewrite);
    repo.git("commit", "-qam", "main updates the proof");
    repo.git("push", "-q", "origin", "main");
    repo.git("checkout", "-q", branch);
  }
  repo.git("push", "-q", "origin", branch);
  if (unrelatedMain) {
    const root = repo.git("commit-tree", repo.git("rev-parse", "main^{tree}"), "-m", "unrelated main");
    repo.git("update-ref", "refs/remotes/origin/main", root);
  }
  const start = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const pushed: string[] = [];
  const review = {
    state: "failure", criteria: [{ ...acceptance[0]!, met: false, reason: "red", proof_exec: "not_executable" }],
    summary: "red", headSha: start, reviewerOutcome: "failure", capped: false, floorDegraded: false,
    keywordOnly: false, planOnly: false, testTheater: false,
  } as const;
  const noAmendmentWrite = () => assert.fail("the fixture has no shard to amend");
  const result = await runFixRung({
    taskId, runId: "proof-assertion-removal", task: { id: taskId, title, acceptance: criteria ?? undefined, files: [path] },
    prUrl: "https://github.com/craigoley/remudero/pull/7", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: kind !== "worker" } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: { ...review, criteria: [...review.criteria] },
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async () => {
        if (mainRewrite !== undefined) repo.git("merge", "--no-edit", "origin/main");
        if (destination !== path) repo.git("mv", path, destination);
        write(destination, after);
        if (kind === "worker" && repo.git("status", "--porcelain")) repo.git("commit", "-qam", "fix(review): repair proof");
        if (kind === "scope") write(outsideScope, "export const original = false;\n");
        return {
          provider: kind === "worker" ? "claude" : "codex", sessionId: "worker", costUsd: 0, numTurns: 1,
          text: kind === "worker" ? "FIX_OUTCOME: FIXED"
            : kind === "design" ? "FIX_OUTCOME: NEEDS_DESIGN the cause of the timeouts is unknown; which retry design should we use?"
            : `FIX_OUTCOME: NEEDS_SCOPE ${outsideScope}`,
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
        worktreePathFor: noAmendmentWrite, worktreeAdd: noAmendmentWrite, worktreeRemove: noAmendmentWrite,
        writeFile: noAmendmentWrite, gitAdd: noAmendmentWrite, gitCommit: noAmendmentWrite, gitPush: noAmendmentWrite,
        createPr: noAmendmentWrite, recordIdentity: noAmendmentWrite, updateBranch: noAmendmentWrite,
      },
      issues: { create: () => "https://github.com/craigoley/remudero/issues/7", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, pr_number: 7, ...fields }),
      say: () => {}, account: (worker) => worker,
    },
  }, fixCommandHost());
  const local = repo.git("rev-parse", "HEAD");
  return { result, rows, pushed, start, local, remote: remoteHead() };
}

test("W1-T15332 criterion 1: a worker commit losing assertions from a proof-named test is refused before push", async (t) => {
  for (const kind of ["worker", "scope", "design"] as const) {
    const result = await round(t, deleted, kind);
    assert.notEqual(result.local, result.start, JSON.stringify(result.rows));
    assert.deepEqual(result.pushed, [], kind);
    assert.equal(result.remote, result.start, kind);
    // W1-T16626: the strike push site spends the strike and goes on; the two routes that end their round stand down.
    if (kind === "worker") {
      assert.equal(result.result.outcome, "escalated", kind);
      assert.equal(result.rows.some((row) => row.step === "fix.stood_down"), false, kind);
    } else {
      assert.equal(result.result.outcome, "stood_down", kind);
      assert.equal(result.result.reason, "assertion-removed", kind);
      assert.equal(result.rows.find((row) => row.step === "fix.stood_down")?.reason, "assertion-removed", kind);
    }
    const refusal = result.rows.find((row) => row.step === "fix.commit_refused");
    assert.deepEqual([refusal?.reason, refusal?.file, refusal?.test_title, refusal?.count],
      ["assertion-removed", path, title, 3], kind);
    assert.equal(result.rows.find((row) => row.step === "fix.done")?.subtype, "commit_refused", kind);
  }

  const renamed = await round(t, before, "worker", { destination: "test/sweep/fix-review.ts" });
  assert.deepEqual(renamed.pushed, []);
  assert.equal(renamed.remote, renamed.start);
  const refusal = renamed.rows.find((row) => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.file, refusal?.test_title, refusal?.count],
    ["assertion-removed", path, title, 6]);
});

test("W1-T15332 criterion 2: adding, moving, rewording messages, and editing an unproven test still push", async (t) => {
  const unproven = before.lastIndexOf(`  ${assertion}\n`);
  const moved = before.replace(`  ${assertion}\n`, "").replace("  assert.ok(dispatched);",
    `  assert.ok(dispatched);\n  assert . equal(\n    deferrals(rows).length, 0, "there were no deferrals",\n  );`);
  for (const [label, after] of [
    ["add", before.replace("  assert.ok(dispatched);", "  assert.ok(dispatched);\n  assert.ok(rows);")],
    ["move and reformat", moved],
    ["message only", before.replace("there were no deferrals", "expected zero deferrals")
      .replace("check rejects the bad input", "expected TypeError")
      .replace("valid input passes the check", "expected no error with valid input")],
    ["unproven", before.slice(0, unproven) + before.slice(unproven + `  ${assertion}\n`.length)],
  ] as const) {
    const result = await round(t, after, "worker");
    assert.deepEqual(result.pushed, [result.local], label);
    assert.equal(result.remote, result.local, label);
    assert.equal(result.rows.some((row) => row.reason === "assertion-removed"), false, label);
  }
  for (const kind of ["scope", "design"] as const) {
    const partial = await round(t, moved, kind);
    assert.deepEqual(partial.pushed, [partial.local], JSON.stringify(partial.rows));
    assert.equal(partial.remote, partial.local);
  }
});

test("replacing a PR-added proof expectation removes the original assertion", async (t) => {
  const changed = before.replace("deferrals(rows).length, 0,", "deferrals(rows).length, rows.length,");
  const result = await round(t, changed, "worker");
  assert.deepEqual(result.pushed, []);
  assert.equal(result.remote, result.start);
  const refusal = result.rows.find((row) => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.file, refusal?.test_title, refusal?.count],
    ["assertion-removed", path, title, 1]);
});

test("merging main's proof edit still pushes, but deleting a branch assertion in the same round does not", async (t) => {
  const mainRewrite = before.replace("deferrals(rows).length, 0,", "deferrals(rows).length, 1,");
  const merged = beforeWithBranchAssertion.replace("deferrals(rows).length, 0,", "deferrals(rows).length, 1,");
  const inherited = await round(t, merged, "worker", { mainRewrite });
  assert.deepEqual(inherited.pushed, [inherited.local]);
  assert.equal(inherited.remote, inherited.local);

  const removed = await round(t, mainRewrite, "worker", { mainRewrite });
  assert.deepEqual(removed.pushed, []);
  assert.equal(removed.remote, removed.start);
  const refusal = removed.rows.find((row) => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.file, refusal?.test_title, refusal?.count],
    ["assertion-removed", path, title, 1]);

  const removedMain = await round(t, merged.replace('  assert.equal(deferrals(rows).length, 1, "there were no deferrals");\n', ""),
    "worker", { mainRewrite });
  assert.deepEqual(removedMain.pushed, []);
  assert.equal(removedMain.rows.find((row) => row.step === "fix.commit_refused")?.count, 1);
});

test("a worker cannot rewrite an expectation just because main also holds it", async (t) => {
  const changed = beforeWithBranchAssertion.replace("deferrals(rows).length, 0,", "deferrals(rows).length, 1,");
  const result = await round(t, changed, "worker", { mainRewrite: before + "// main updates the test file\n" });
  assert.deepEqual(result.pushed, []);
  assert.equal(result.remote, result.start);
  const refusal = result.rows.find((row) => row.step === "fix.commit_refused");
  assert.equal(refusal?.count, 1);
});

test("unreadable main ancestry is recorded and cannot excuse a proof assertion removal", async (t) => {
  const result = await round(t, deleted, "worker", { unrelatedMain: true });
  assert.deepEqual(result.pushed, []);
  assert.equal(result.remote, result.start);
  assert.equal(result.rows.find((row) => row.step === "fix.commit_refused")?.count, 3);
  const unread = result.rows.find(row => row.step === "fix.round_commits_read_error" && row.site === "rung.proof_assertions");
  assert.match(String(unread?.error), /merge-base/);
});

test("an unparseable merged main file cannot excuse a worker's assertion removal", async (t) => {
  const result = await round(t, deleted, "worker", { mainRewrite: before + "/*" });
  assert.deepEqual(result.pushed, []);
  const unread = result.rows.find(row => row.step === "fix.round_commits_read_error" && row.site === "rung.proof_assertions");
  assert.equal(unread?.file, path);
  assert.match(String(unread?.error), /unterminated|syntax/i);
});

test("a missing task acceptance snapshot is recorded and the round still pushes", async (t) => {
  const result = await round(t, deleted, "worker", { criteria: null });
  assert.deepEqual(result.pushed, [result.local]);
  const unread = result.rows.find(row => row.step === "fix.round_commits_read_error" && row.site === "rung.proof_assertions");
  assert.equal(unread?.error, "resolved task acceptance is unavailable");
});

test("an unreadable test blob records its path and the parse error", async (t) => {
  const result = await round(t, deleted + "/*", "worker");
  assert.deepEqual(result.pushed, [result.local]);
  const unread = result.rows.find(row => row.step === "fix.round_commits_read_error" && row.site === "rung.proof_assertions");
  assert.equal(unread?.file, path);
  assert.match(String(unread?.error), /unterminated|syntax/i);
});
