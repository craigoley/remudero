import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reviewerStoppedBy } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import * as review from "#src/lib/review.js";
import { shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import { WorkerAbandonedError, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runReview } from "#test/helpers/run-task-test.js";

const CLOCK_BOUND_MS = 1234;
const MAX_TURNS = 10;
const BUDGET_USD = 0.5;

function result(subtype: string, text = ""): WorkerResult {
  return {
    sessionId: `session-${subtype}`, costUsd: 0.12, numTurns: 2, text, blocks: [], stderr: "",
    subtype, isError: subtype !== "success", apiError: false, permissionDenials: [],
    childEnvKeys: [], model: "sonnet", effort: "high", provider: "claude",
    tokens: { input: 12, output: 3, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
    compactionEvents: [], qualitySuspect: false, exit: { kind: "exit", code: 0 },
  };
}

/** One review of a fixture pull request whose reviewer ends as `ending`; returns the ledger rows and the spawn arguments. */
async function reviewEndedBy(ending: WorkerResult | Error | (WorkerResult | Error)[]) {
  const repo = gitRepo({ kind: "reviewer-stopped-by" });
  const oldPath = process.env.PATH;
  let shim: ReturnType<typeof ghShim> | undefined;
  try {
    mkdirSync(join(repo.dir, "src"));
    writeFileSync(join(repo.dir, "src", "example.ts"), "export const fixed = true;\n");
    repo.git("add", "src/example.ts");
    repo.git("commit", "-qm", "fixture source");
    const headSha = repo.git("rev-parse", "HEAD");
    const prUrl = "https://github.com/acme/remudero/pull/1";
    const acceptance = [
      { claim: "the fixed source is present", proof: "the fixed source is present" },
      { claim: "the fixed source is present", proof: "grep: fixed in src/example.ts" },
    ];
    const diff = "diff --git a/src/example.ts b/src/example.ts\n+export const fixed = true;\n";
    let report = "";
    for (let i = 0; i < 1000; i += 1) {
      const candidate = `the fixed source is present (${i})`;
      const digest = review.reviewDecisionDigest({ headSha, diff, report: candidate, body: candidate,
        acceptance, declaredFiles: ["src/example.ts"] });
      if (!shadowJudgeSampled(`review:${prUrl}:${headSha}:${digest}`)) { report = candidate; break; }
    }
    assert.ok(report, "exclude the independent shadow reviewer from the run");
    shim = ghShim([
      { when: "pulls/1", stdout: JSON.stringify({ number: 1, state: "open", body: report,
        head: { ref: "fixture", sha: headSha }, html_url: prUrl }) },
      { when: "pr diff", stdout: diff.trim() },
      { when: "/statuses?", stdout: "[[]]" },
      { when: "api", stdout: "{}" },
    ]);
    process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
    const rows: { step: string; fields: Record<string, unknown> }[] = [];
    const spawns: SpawnWorkerArgs[] = [];
    let nextEnding = 0;
    const args: Parameters<typeof runReview>[0] = {
      owner: "acme", repo: "remudero", prUrl,
      task: { id: "W1-T6094", files: ["src/example.ts"], acceptance },
      report, settingsFile: join(repo.dir, "settings.json"),
      config: { root: repo.dir, claudeBin: "/unused" } as Parameters<typeof runReview>[0]["config"],
      log: (step, fields = {}) => {
        rows.push({ step, fields });
        appendLedger(join(repo.dir, ".git", "ledger.ndjson"), {
          ts: new Date().toISOString(), run_id: "review-stopped-by", task_id: "W1-T6094", step, ...fields,
        });
      }, say: () => {},
      account: (r) => r,
      reviewerSpawnWorker: async (spawnArgs) => {
        spawns.push(spawnArgs);
        const selectedEnding = Array.isArray(ending) ? ending[nextEnding++] : ending;
        assert.ok(selectedEnding, `reviewer spawn ${nextEnding} has an ending`);
        if (selectedEnding instanceof Error) throw selectedEnding;
        return selectedEnding;
      },
      reviewerMount: { model: "sonnet", effort: "high", maxTurns: MAX_TURNS, contextBudget: 120_000 },
      reviewerClockBoundMs: CLOCK_BOUND_MS, budgetUsd: BUDGET_USD,
      headCheckoutDir: repo.dir, ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), runId: "review-stopped-by",
      readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused",
    };
    await runReview(args);
    return { rows, spawns, reviewerRows: rows.filter((r) => r.step === "review.reviewer") };
  } finally {
    process.env.PATH = oldPath;
    repo.cleanup();
    if (shim) rmSync(shim.dir, { recursive: true, force: true });
  }
}

test("W1-T16050 criterion 1: a silent reviewer run records stopped_by clock-bound on its review.reviewer row", async () => {
  const run = await reviewEndedBy(new WorkerAbandonedError({ elapsedMs: 2000, boundMs: CLOCK_BOUND_MS }));
  assert.equal(run.reviewerRows.length, 1);
  assert.equal(run.reviewerRows[0]!.fields.stopped_by, "clock-bound");
  assert.equal(run.reviewerRows[0]!.fields.bound_ms, CLOCK_BOUND_MS);
});

test("W1-T16050 criterion 1: a silent follow-up sample records stopped_by clock-bound and casts no vote", async () => {
  const first = result("success", "REVIEW_VERDICT 1: FAIL (c) — the fixed source is absent");
  const run = await reviewEndedBy([
    first,
    new WorkerAbandonedError({ elapsedMs: 2000, boundMs: CLOCK_BOUND_MS }),
    result("success", "REVIEW_VERDICT 1: PASS"),
  ]);
  assert.equal(run.reviewerRows.length, 3);
  assert.equal(run.reviewerRows[1]!.fields.stopped_by, "clock-bound");
  assert.equal(run.reviewerRows[1]!.fields.bound_ms, CLOCK_BOUND_MS);
  const settled = run.rows.find((row) => row.step === "review.verdict_settled");
  assert.ok(settled, "the missing sample still settles as a no-vote sample");
  assert.equal((settled.fields.sample_errors as unknown[]).length, 3);
  assert.equal((settled.fields.sample_errors as unknown[])[0], null);
  assert.match(String((settled.fields.sample_errors as unknown[])[1]), /no observed stream activity.*1234ms clock bound/);
  assert.equal((settled.fields.sample_errors as unknown[])[2], null);
});

test("W1-T16050 criterion 2: a reviewer run that exhausts its turns records stopped_by turn-cap", async () => {
  const run = await reviewEndedBy(result("error_max_turns"));
  assert.equal(run.reviewerRows.length, 1);
  assert.equal(run.reviewerRows[0]!.fields.stopped_by, "turn-cap");
  assert.equal(run.reviewerRows[0]!.fields.subtype, "error_max_turns");
});

test("W1-T16050 criterion 2: the other closed values come from the subtype", () => {
  assert.equal(reviewerStoppedBy("error_max_budget_usd"), "budget-cap");
  assert.equal(reviewerStoppedBy("success"), "completed");
  assert.equal(reviewerStoppedBy("error_exit_1"), "other");
  assert.equal(reviewerStoppedBy(undefined), "other");
});

test("W1-T16050 criterion 4: the reviewer run still stops at its existing clock bound with no new timer", async () => {
  const run = await reviewEndedBy(result("success"));
  assert.equal(run.spawns.length >= 1, true);
  for (const spawn of run.spawns) {
    assert.deepEqual(spawn.clockBound, { boundMs: CLOCK_BOUND_MS });
    assert.equal(spawn.maxTurns, MAX_TURNS);
    assert.equal(spawn.maxBudgetUsd, BUDGET_USD);
  }
  assert.equal(run.reviewerRows[0]!.fields.stopped_by, "completed");
});
