import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { PARKED_PR_REMEDY_STEP } from "#src/lib/parked-pr-remedy.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

// W1-T16227: wreckterra #63's round 11 (2026-12-03 09:09:37Z) handed back NEEDS_DESIGN while the sweep's only remedy for
// that head was a queued split follow-up. Any parked-PR remedy row suppressed the needs-design issue, on the premise
// that the remedy's held task carries the question to the inbox. Only a taken close-and-rebuild files such a task; a
// split follow-up is a queued task and a fix-on-pr remedy is another round, so the hand-back reached nobody.

type Row = { step: string } & Record<string, unknown>;
type Run = Parameters<typeof runFixRung>[0];

const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const PR = 16227;
const TASK = "W1-T16227-FIXTURE";
const HEAD = "head-a";

function needsDesignRound() {
  const repo = gitRepo({ kind: "needs-design-past-split" });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/fix.ts"), "old source\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const rows: Row[] = [];
  const created: string[] = [];
  const review = {
    state: "failure", criteria: [{ claim: "repair failing check", proof: "unit test: repair", met: false, reason: "broken", proof_exec: "not_executable" }],
    testTheater: false, summary: "broken", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    headSha: HEAD, reviewerOutcome: "failure",
  } as Run["initialReview"];
  const worker: WorkerResult = {
    sessionId: "fix-session", costUsd: 1, numTurns: 2, text: "REPORT\nFIX_OUTCOME: NEEDS_DESIGN which store owns retries?",
    blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
    model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
  };
  const run: Run = {
    taskId: TASK, runId: "needs-design-run", task: { id: TASK, title: "typed fix", files: ["src/fix.ts"] },
    prUrl: `https://github.com/acme/remudero/pull/${PR}`, branch: `run-${TASK}-1`,
    worktreePath: repo.dir, initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
    deps: {
      spawn: async () => worker,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success" }),
      fetchPrBody: async () => "REPORT", push: () => {},
      issues: {
        create: (title: string) => { created.push(title); return `https://github.com/acme/remudero/issues/${created.length}`; },
        listOpen: () => [], comment: () => {},
      },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => rows.push({ step, task_id: TASK, ...extra }), say: () => {}, account: (r) => r,
    },
  };
  return { run, rows, created };
}

/** The first pass records the hand-back; the remedy row is the sweep's answer to it, read by every later pass. */
async function handBackWithRemedy(remedy: Record<string, unknown>) {
  const f = needsDesignRound();
  assert.equal((await runFixRung(f.run)).outcome, "needs_design");
  f.rows.push({ step: PARKED_PR_REMEDY_STEP, task_id: TASK, pr_number: PR, head_sha: HEAD, cause: "needs-design", ...remedy });
  const passes = [];
  for (let pass = 0; pass < 2; pass++) passes.push(await runFixRung(f.run));
  const stands = f.rows.filter(r => r.step === "fix.stood_down" && r.site === "rung.needs_design");
  return { passes, stands, created: f.created };
}

test("W1-T16227 criterion 1: a needs-design hand-back is escalated past a queued split", async () => {
  const { passes, stands, created } = await handBackWithRemedy({ remedy: "split-follow-up", outcome: "taken", held_task_id: "W1-T99001" });
  assert.ok(passes.every(p => p.outcome === "needs_design"));
  assert.equal(created.length, 1, "one needs-design issue is filed for the head");
  assert.match(created[0]!, /NEEDS_DESIGN/);
  assert.deepEqual(passes.map(p => p.issueUrl), ["https://github.com/acme/remudero/issues/1", "https://github.com/acme/remudero/issues/1"],
    "the second pass reuses the head's issue instead of filing another");
  assert.ok(stands.length === 2 && stands.every(r => r.issue_url === "https://github.com/acme/remudero/issues/1"));
});

test("W1-T16227 criterion 1: a fix-on-pr remedy or a refused rebuild carries nothing to the inbox, so the hand-back is escalated", async () => {
  for (const remedy of [{ remedy: "fix-on-pr", outcome: "taken" }, { remedy: "close-and-rebuild", outcome: "refused" }]) {
    const { created } = await handBackWithRemedy(remedy);
    assert.equal(created.length, 1, `${remedy.remedy}/${remedy.outcome} still files the needs-design issue`);
  }
});

test("W1-T16227 criterion 2: a close-and-rebuild remedy still carries the needs-design hold to the inbox", async () => {
  const { passes, stands, created } = await handBackWithRemedy({ remedy: "close-and-rebuild", outcome: "taken", held_task_id: "W1-T99002" });
  assert.ok(passes.every(p => p.outcome === "needs_design" && p.issueUrl === undefined));
  assert.equal(created.length, 0, "the held rebuild carries the question; no needs-human issue is filed");
  assert.ok(stands.length === 2 && stands.every(r => r.issue_url === undefined));
  // The suppression is keyed on the remedy kind: the same hand-back with a taken split follow-up is escalated, so it is
  // the close-and-rebuild row, not merely the presence of a remedy row, that carries the hold to the inbox.
  const split = await handBackWithRemedy({ remedy: "split-follow-up", outcome: "taken", held_task_id: "W1-T99003" });
  assert.equal(split.created.length, 1, "a split-follow-up row does not carry the hold, so the issue is filed");
});
