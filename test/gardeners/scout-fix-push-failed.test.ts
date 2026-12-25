import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { harnessCommitForShellLessWorker, pushFixRound, pushFixRoundPrechecked, runFixRung } from "#test/helpers/run-task-test.js";

interface RoundOptions {
  /** Another writer lands a commit on the branch just before this round's push. */
  moveRemote?: boolean;
  /** What the remote head read answers once a push was tried; before that it reads the real branch. */
  readAfterPush?: () => string;
  guardRoundHead?: boolean;
  /** Push as production does: a push that lost its lease merges the moved tip and tries once more. */
  retryOnMovedTip?: boolean;
}

async function retainedRound(t: TestContext, rejectPush = false, options: RoundOptions = {}) {
  const branch = "run-W1-T13122-1";
  const origin = gitRepo({ bare: true, scope: t });
  const lane = gitRepo({ branch, scope: t });
  lane.addRemote("origin", origin.dir);
  lane.git("push", "--quiet", "origin", branch);
  const published = lane.git("rev-parse", "HEAD");
  // A refused push leaves this local commit for the next round to repair.
  writeFileSync(join(lane.dir, "repair.txt"), "retained repair\n");
  lane.git("add", "repair.txt");
  lane.git("commit", "--quiet", "-m", "fix: retain the unpublished repair");
  const retained = lane.git("rev-parse", "HEAD");
  if (rejectPush) origin.git("config", "receive.maxInputSize", "1");
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const leases: Array<string | undefined> = [];
  let repaired = "";
  let ciReads = 0;
  let moved = "";
  const { readAfterPush } = options;
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "required CI red",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: published,
    reviewerOutcome: "sweep-reconstructed-ci-log" };
  const outcome = await withLiveWritesAllowed(() => runFixRung({
    taskId: "W1-T13122", runId: "fixture-retained-round", task: {
      id: "W1-T13122", title: "repair the unpublished round", files: ["repair.txt"],
    },
    prUrl: "https://github.com/o/fixture/pull/13122", branch, worktreePath: lane.dir,
    initialSessionId: "initial-session", mount, settingsFile: join(lane.dir, "settings.json"),
    config: { claudeBin: "", root: lane.dir, workerProviders: { harnessCommitsFix: true } },
    budgetUsd: 5, strikeCap: 1, guardRoundHead: options.guardRoundHead ?? true, initialReview: review,
    ciFailures: [{ name: "ci", logTail: "repair is incomplete" }],
    reviewBase: { owner: "o", repo: "fixture", headCheckoutDir: lane.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        assert.equal(lane.git("rev-parse", "HEAD"), retained);
        writeFileSync(join(lane.dir, "repair.txt"), "completed repair\n");
        return {
          sessionId: "fix-session", costUsd: 0, numTurns: 1,
          text: "FIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(ci): complete the retained repair",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
          permissionDenials: [], childEnvKeys: [], model: mount.model, effort: mount.effort,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
          compactionEvents: [], qualitySuspect: false,
        };
      },
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          lane.git("add", "repair.txt");
          lane.git("commit", "--quiet", "-m", "fix: complete the retained repair");
          repaired = lane.git("rev-parse", "HEAD");
          return { committed: true, sha: repaired, undeclared: [] };
        },
        ahead: () => 1,
      }),
      push: (cwd, target, head, prior) => {
        const pushOnce = (wt: string, name: string, sha?: string, lease?: string) => {
          leases.push(lease);
          if (options.moveRemote) {
            moved = origin.git("commit-tree", `${published}^{tree}`, "-p", moved || published, "-m", "another writer's commit");
            origin.git("update-ref", `refs/heads/${branch}`, moved);
          }
          return pushFixRound(wt, name, sha, lease);
        };
        if (!options.retryOnMovedTip) return pushOnce(cwd, target, head, prior);
        lane.git("config", "user.name", "fixture");
        lane.git("config", "user.email", "fixture@example.com");
        return pushFixRoundPrechecked((step, fields) => { rows.push({ step, ...fields }); }, cwd, target, head,
          { conflictMarkers: () => [], changedFiles: () => [], select: () => ({ suites: [] }) } as never, pushOnce, prior);
      },
      ...(readAfterPush === undefined ? {} : { readRemoteBranchHead: async () => leases.length > 0
        ? readAfterPush() : origin.git("rev-parse", `refs/heads/${branch}`) }),
      waitForCiGreen: async () => { ciReads++; return { state: "green", sha: repaired }; },
      runReview: async () => ({ ...review, state: "success", headSha: repaired }),
      fetchPrBody: async () => "Fixture repair",
      issues: { create: () => assert.fail("unexpected escalation"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(lane.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {}, account: result => result,
    },
  }));
  return { outcome, origin, branch, published, retained, repaired, moved, rows, leases, ciReads };
}

type Round = Awaited<ReturnType<typeof retainedRound>>;

/** The one failed-push row as the ledger stores it: a field with no value is not on the row. */
function failedRow(run: Round): Record<string, unknown> {
  const failures = run.rows.filter(row => row.step === "fix.push_failed");
  assert.equal(failures.length, 1);
  return JSON.parse(JSON.stringify(failures[0])) as Record<string, unknown>;
}

function assertStoodDown(run: Round): void {
  assert.equal(run.outcome.outcome, "stood_down");
  assert.equal(run.rows.find(row => row.step === "fix.done")?.subtype, "push_failed");
  assert.equal(run.ciReads, 0, "a failed push never waits for CI");
}

test("W1-T13122: fix.push_failed no longer recurs", async (t) => {
  const run = await retainedRound(t);
  assert.deepEqual(run.leases, [run.published], "lease the observed remote, never the retained local commit");
  assert.equal(run.outcome.outcome, "fixed", run.outcome.reason);
  assert.equal(run.origin.git("rev-parse", `refs/heads/${run.branch}`), run.repaired);
  assert.equal(run.origin.git("show", `${run.repaired}:repair.txt`), "completed repair");
  assert.equal(run.origin.git("rev-parse", `${run.repaired}^`), run.retained);
  assert.equal(run.rows.filter(row => row.step === "fix.push_failed").length, 0);
  assert.equal(run.ciReads, 1);
});

test("W1-T13122: the symptom is still recorded when its failure occurs", async (t) => {
  const run = await retainedRound(t, true);
  assert.deepEqual(run.leases, [run.published]);
  assert.equal(run.outcome.outcome, "stood_down");
  assert.equal(run.origin.git("rev-parse", `refs/heads/${run.branch}`), run.published);
  const failures = run.rows.filter(row => row.step === "fix.push_failed");
  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.head_sha, run.repaired);
  assert.equal(failures[0]!.pr_head_sha, run.published);
  assert.match(String(failures[0]!.error), /maximum allowed size|unpacker error/);
  assert.equal(run.rows.find(row => row.step === "fix.done")?.subtype, "push_failed");
  assert.equal(run.ciReads, 0);
});

test("W1-T17368 criterion 1: the failing push leases the observed remote head and the row names that lease", async (t) => {
  const run = await retainedRound(t, false, { moveRemote: true });
  assert.deepEqual(run.leases, [run.published], "the push still leases the head the round observed");
  const row = failedRow(run);
  assert.match(String(row.error), /stale info/);
  assert.equal(row.lease_expected_sha, run.published);
  assertStoodDown(run);
});

test("W1-T17368 criterion 2: the failing row names the retained commit the round started from", async (t) => {
  const run = await retainedRound(t, true);
  assert.notEqual(run.retained, run.published);
  assert.equal(failedRow(run).round_start_sha, run.retained);
});

test("W1-T17368 criterion 3: the failing row records the remote head observed at rejection", async (t) => {
  const run = await retainedRound(t, false, { moveRemote: true });
  assert.notEqual(run.moved, run.published);
  assert.equal(failedRow(run).remote_head_sha, run.moved, "the other writer's commit, not the lease");
  assert.equal(run.origin.git("rev-parse", `refs/heads/${run.branch}`), run.moved);
});

test("W1-T17368 criterion 4: an unreadable remote head at rejection still records the symptom and stands the round down", async (t) => {
  const answers = [() => { throw new Error("fixture remote read unavailable"); }, () => ""];
  for (const readAfterPush of answers) {
    const run = await retainedRound(t, true, { readAfterPush });
    const row = failedRow(run);
    assert.equal("remote_head_sha" in row, false, "an unread head is left off, never guessed");
    assert.equal(row.head_sha, run.repaired);
    assertStoodDown(run);
  }
});

test("W1-T17368: a push with no lease leaves lease_expected_sha off the failing row", async (t) => {
  const run = await retainedRound(t, true, { guardRoundHead: false });
  assert.deepEqual(run.leases, [undefined]);
  const row = failedRow(run);
  assert.equal("lease_expected_sha" in row, false);
  assert.equal(row.remote_head_sha, run.published);
  assertStoodDown(run);
});

test("W1-T17368: when the retry on a moved tip also fails, the row names the lease that retry used", async (t) => {
  const run = await retainedRound(t, false, { moveRemote: true, retryOnMovedTip: true });
  assert.equal(run.leases.length, 2, "the branch moved before each of the two pushes");
  assert.equal(run.leases[0], run.published);
  assert.notEqual(run.leases[1], run.published);
  const row = failedRow(run);
  assert.equal(row.lease_expected_sha, run.leases[1], "the failed push's own lease, not the first one's");
  assert.equal(row.remote_head_sha, run.moved);
  assertStoodDown(run);
});
