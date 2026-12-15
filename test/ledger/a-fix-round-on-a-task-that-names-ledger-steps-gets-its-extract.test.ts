import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { LEDGER_EVIDENCE_DIR } from "#src/lib/ledger-evidence.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const TASK = "W1-T16960";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function fixRound(t: TestContext, evidence: boolean, rounds = 1) {
  const repo = gitRepo({ scope: t, branch: `run-${TASK}-1` });
  writeFileSync(join(repo.dir, ".gitignore"), "state/\n");
  repo.git("add", ".gitignore");
  repo.git("commit", "-m", "chore: seed fixture");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", head);
  const now = Date.now();
  const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
  const ledger = writeLedger([
    { ts: iso(1), step: "deps.installed", run_id: "inside-window" },
    { ts: iso(1), step: "worker.activity", run_id: "other-step" },
    { ts: iso(30), step: "deps.installed", run_id: "outside-window" },
  ], { scope: t, rotations: [{ at: iso(2), gz: true,
    rows: [{ ts: iso(3), step: "review.proof_install", install: "reused" }] }] });
  const [task] = parseTasksFromYaml(`- id: ${TASK}
  title: measure ledger steps
  repo: remudero
  type: implement
  verify: auto
  status: queued
  attempts: 0
  files: [README.md]
${evidence ? "  ledger_evidence:\n    steps: [deps.installed, review.proof_install, deps.not_installed]\n    window_days: 1\n" : ""}`, "fixture");
  assert.ok(task);
  const prompts: string[] = [];
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const review = {
    state: "failure" as const, criteria: [{ claim: "measure ledger steps", proof: "grep: repair in README.md",
      met: false, reason: "repair the red", proof_exec: "not_executable" as const }],
    testTheater: false, summary: "repair the red", floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "failure",
  };
  let pushedHead = head;
  let reviewed = 0;
  const outcome = await runFixRung({
    taskId: TASK, runId: `${TASK}-fix`, task, prUrl: "https://github.com/fixture/remudero/pull/1",
    branch: `run-${TASK}-1`, worktreePath: repo.dir, initialSessionId: "previous", mount: MOUNT,
    settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, workerProviders: { harnessCommitsFix: false } } as Config,
    budgetUsd: 5, strikeCap: rounds, initialReview: review,
    reviewBase: { owner: "fixture", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args) => {
        prompts.push(args.prompt);
        if (evidence) {
          assert.equal(rows.filter(row => row.step === "ledger_evidence.staged").length, 1,
            "the extract is staged before the worker starts");
        }
        if (rounds > 1) {
          writeFileSync(join(repo.dir, "README.md"), `repair ${prompts.length}\n`);
          repo.git("add", "README.md");
          repo.git("commit", "-m", "fix: repair fixture");
        }
        return {
          text: rounds > 1 ? "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix: repair fixture" : "REPORT\nFIX_OUTCOME: BASE_RED",
          costUsd: 0, sessionId: "fix-session", numTurns: 1,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
          childEnvKeys: [], model: MOUNT.model, effort: MOUNT.effort,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
          compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      account: result => result, waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, headSha: pushedHead, state: ++reviewed < rounds ? "failure" : "success" }),
      fetchPrBody: async () => "REPORT", push: () => { pushedHead = repo.git("rev-parse", "HEAD"); },
      readLiveState: () => ({ ok: true, state: "OPEN" }), readMainTip: () => head,
      readRemoteBranchHead: async () => pushedHead, readHeadShaForProvenance: () => pushedHead,
      ledgerPath: ledger.path, ledgerLines: () => [],
      log: (step, fields) => rows.push({ step, ...fields }), say: () => {},
      issues: { create: () => "https://github.com/fixture/remudero/issues/1", listOpen: () => [], comment: () => {} },
    },
  });
  assert.equal(prompts.length, rounds, "the fix worker received each attempt's prompt");
  if (rounds > 1) assert.equal(outcome.outcome, "fixed");
  return { repo, ledger, prompt: prompts[0]!, prompts, rows };
}

test("a fix round on a task that names ledger steps is told where its extract is and what it holds", async (t) => {
  const { repo, ledger, prompt, prompts, rows } = await fixRound(t, true, 2);
  assert.ok(prompt.includes("# LEDGER EVIDENCE"));
  assert.ok(prompt.includes(`${LEDGER_EVIDENCE_DIR}/${TASK}.ledger.ndjson`));
  assert.ok(prompt.includes(`${LEDGER_EVIDENCE_DIR}/${TASK}.summary.json`));
  assert.ok(prompt.includes("deps.installed=1, review.proof_install=1, deps.not_installed=0"));
  const evidenceBlock = (text: string) => text.split("# LEDGER EVIDENCE\n")[1]!.split("\n\n")[0];
  assert.equal(evidenceBlock(prompts[1]!), evidenceBlock(prompt), "later attempts reuse the rung's extract");
  const extract = readFileSync(join(repo.dir, LEDGER_EVIDENCE_DIR, `${TASK}.ledger.ndjson`), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(extract.map(row => row.step).sort(), ["deps.installed", "review.proof_install"]);
  const staged = rows.filter(row => row.step === "ledger_evidence.staged");
  assert.equal(staged.length, 1);
  assert.equal(staged[0]!.rows, 2);
  assert.deepEqual(staged[0]!.by_step, { "deps.installed": 1, "review.proof_install": 1 });
  assert.deepEqual(staged[0]!.sources_read, { live: 1, plain: 0, gzip: 1 });
  assert.equal(repo.git("status", "--porcelain", "--untracked-files=all"), "", "the extract stays out of git");
  assert.ok(readFileSync(ledger.path, "utf8").includes("outside-window"), "the host ledger stays intact");
});

test("a fix round on a task that names no ledger steps gets no extract and no evidence row", async (t) => {
  await fixRound(t, true);
  const { repo, prompt, rows } = await fixRound(t, false);
  assert.equal(prompt.includes("LEDGER EVIDENCE"), false);
  assert.equal(existsSync(join(repo.dir, LEDGER_EVIDENCE_DIR)), false);
  assert.deepEqual(rows.filter(row => row.step.startsWith("ledger_evidence.")), []);
});
