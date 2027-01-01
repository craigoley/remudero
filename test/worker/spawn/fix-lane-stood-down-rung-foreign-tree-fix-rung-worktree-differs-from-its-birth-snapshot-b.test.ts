import assert from "node:assert/strict";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { OpenIssue } from "#src/lib/escalate.js";
import type { Mount } from "#src/lib/mounts.js";
import { worktreeSnapshotIsClean } from "#src/lib/worker.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { workerResult } from "#test/helpers/pr-open-run.js";
import { captureWorktreeSnapshotViaGit, runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T20533";
const branch = `run-${taskId}-1730000000000`;
const prUrl = "https://github.com/acme/remudero/pull/1";
const issueUrl = "https://github.com/acme/remudero/issues/2";
const original = "original\n";
const foreign = "foreign edit\n";
const mount: Mount = { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 };

async function runRound(t: TestContext, mode: "cleared" | "held" | "dirty" | "unreadable" | "dirty-at-birth" | "untracked") {
  const root = ownedFixtureDir(t, "fix-birth-recheck").dir;
  const { clone } = originWithClone(join(root, "clone"), { scope: t, seed: { "file.ts": original } });
  clone.git("push", "origin", `HEAD:refs/heads/${branch}`);
  const tree = clone.addWorktree(join(root, "fix"), branch, `origin/${branch}`);
  const headSha = tree.git("rev-parse", "HEAD");
  const file = join(tree.dir, "file.ts");
  if (mode === "dirty-at-birth") writeFileSync(file, foreign);
  const birth = captureWorktreeSnapshotViaGit(tree.dir);
  assert.ok(birth);
  assert.equal(worktreeSnapshotIsClean(birth), mode !== "dirty-at-birth");
  writeFileSync(file, foreign);

  let spawns = 0;
  let pushes = 0;
  const created: string[] = [];
  const rows: string[] = [];
  const open: OpenIssue = {
    number: 2,
    url: issueUrl,
    title: "Existing review escalation",
    body: `**Task:** ${taskId}\n**Head:** ${headSha}\n**Cause:** review\n\n${prUrl}`,
  };
  const review = {
    headSha, state: "failure" as const, criteria: [], testTheater: false, summary: "review red",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "success",
  };
  let moved = false;
  const result = await runFixRung({
    taskId, branch, prUrl, runId: branch,
    task: { id: taskId, title: "Repair a review finding", acceptance: [{ claim: "the fix lands", proof: "proof" }] },
    worktreePath: tree.dir, birthWorktreeSnapshot: birth,
    initialSessionId: "initial",
    mount, settingsFile: join(root, "settings.json"), config: {} as Config, budgetUsd: 10,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: tree.dir, reviewerMount: mount },
    strikeCap: 1, initialReview: review,
    deps: {
      spawn: async () => { spawns++; return workerResult({}); },
      push: () => { pushes++; },
      waitForCiGreen: async () => "red",
      runReview: async () => review,
      issues: {
        create: (title) => { created.push(title); return issueUrl; },
        comment: () => {},
        listOpen: () => mode === "held" ? [open] : [],
      },
      ledgerPath: join(root, "ledger.ndjson"),
      log: (step) => rows.push(step),
      say: () => {},
      account: (worker) => worker,
      captureWorktreeSnapshot: captureWorktreeSnapshotViaGit,
      readLiveState: async () => {
        if (!moved) {
          assert.equal(readFileSync(file, "utf8"), foreign);
          if (mode !== "dirty") writeFileSync(file, original);
          if (mode === "untracked") {
            tree.git("config", "status.showUntrackedFiles", "no");
            writeFileSync(join(tree.dir, "new.ts"), foreign);
          }
          if (mode === "unreadable") renameSync(join(tree.dir, ".git"), join(root, "saved-git-pointer"));
          moved = true;
        }
        return { ok: true, state: "OPEN" };
      },
    },
  });
  return { result, spawns, pushes, created, rows, file };
}

test("W1-T20533: fix-lane-stood-down-rung-foreign-tree-fix-rung-worktree-differs-from-its-birth-snapshot-b clears without a person", async (t) => {
  const round = await runRound(t, "cleared");
  assert.equal(round.spawns, 1);
  assert.equal(round.result.strikes, 1);
  assert.ok(!round.rows.includes("rung.foreign_tree"));
  assert.ok(round.created.every((title) => !title.includes("foreign worktree content")));
  assert.equal(readFileSync(round.file, "utf8"), original);
});

test("W1-T20533: fix-lane-stood-down-rung-foreign-tree-fix-rung-worktree-differs-from-its-birth-snapshot-b leaves other blockers held", async (t) => {
  const round = await runRound(t, "held");
  assert.equal(round.result.outcome, "stood_down");
  assert.equal(round.result.strikes, 0);
  assert.equal(round.spawns, 0);
  assert.equal(round.pushes, 0);
  assert.match(round.result.reason ?? "", /needs-human escalation.*ALREADY OPEN/);
  assert.ok(round.rows.includes("fix.contract_hold"));
  assert.deepEqual(round.created, []);
});

test("W1-T20533: fix-lane-stood-down-rung-foreign-tree-fix-rung-worktree-differs-from-its-birth-snapshot-b still refuses while its cause is real", async (t) => {
  for (const mode of ["dirty", "untracked", "unreadable", "dirty-at-birth"] as const) {
    await t.test(mode, async (subtest) => {
      const round = await runRound(subtest, mode);
      assert.equal(round.result.outcome, "stood_down");
      assert.equal(round.result.strikes, 0);
      assert.equal(round.spawns, 0);
      assert.equal(round.pushes, 0);
      assert.ok(round.rows.includes("rung.foreign_tree"));
      assert.match(round.result.reason ?? "", mode === "dirty-at-birth" ? /not byte-clean at birth/ : /differs from its birth snapshot/);
      assert.equal(round.created.length, 1);
      assert.equal(readFileSync(round.file, "utf8"), mode === "dirty" ? foreign : original);
      if (mode === "unreadable") assert.ok(round.rows.includes("fix.gate_read_error"));
    });
  }
});
