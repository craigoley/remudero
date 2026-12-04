import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FixRungOptions } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { parseFixProgressVerdict } from "#src/lib/fix-progress-judge.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T900001";
const title = "Public task title";
const claim = "Public acceptance claim";
const prUrl = "https://github.com/fixture/remudero/pull/42";
const runId = "private-fix-run-id";
const proof = "grep: private-proof-text in src/fixture.ts";
const loop = "repeated the private loop diagnosis";
const reason = "private progress judge reason";
const loopDetail = `fix progress loop: ${loop} — ${reason}`;
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };
const failing: FixRungOptions["initialReview"] = {
  state: "failure", criteria: [{ claim, proof, met: false, reason: "private review finding", proof_exec: "not_executable" }],
  testTheater: false, summary: "private review summary", floorDegraded: false, capped: false,
  keywordOnly: false, planOnly: false, headSha: "head-before-fix", reviewerOutcome: "success",
};
const worker: WorkerResult = {
  sessionId: "fix-session", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", subtype: "success",
  isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: mount.model, effort: mount.effort,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
};

type Scenario = Partial<Omit<FixRungOptions, "deps">> & { deps?: Partial<FixRungOptions["deps"]> };

async function publish(t: TestContext, catalog: "ops" | "public", scenario: Scenario) {
  const root = mkdtempSync(join(tmpdir(), "rmd-fix-options-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opened: Array<{ title: string; body: string; labels: string[] }> = [];
  const task = { id: taskId, title, catalog, files: ["src/fixture.ts"], acceptance: [{ claim, proof }] };
  const { deps, ...options } = scenario;
  const outcome = await runFixRung({
    taskId, runId, task,
    prUrl, branch: `run-${taskId}-1`, worktreePath: root, initialSessionId: "fixture-session", mount,
    settingsFile: join(root, "settings.json"), config: { root } as Config, budgetUsd: 1, initialReview: failing,
    reviewBase: { owner: "fixture", repo: "remudero", headCheckoutDir: root, reviewerMount: mount },
    strikeCap: 2, escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivery" }),
    ...options,
    deps: {
      spawn: async () => worker,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...failing, headSha: "head-after-fix" }),
      push: () => {}, ledgerPath: join(root, "ledger.ndjson"),
      issues: {
        listOpen: () => [],
        create: (title, body, labels) => {
          opened.push({ title, body, labels });
          return "https://github.com/fixture/remudero/issues/99";
        },
      },
      log: () => {}, say: () => {}, account: (result) => result,
      fetchPrBody: async () => `## Summary\nfixture\n\nRemudero-Task: ${taskId}`,
      ...deps,
    },
  });
  assert.equal(opened.length, 1, `expected one published issue, got ${outcome.outcome}: ${outcome.reason}`);
  return { issue: opened[0]!, outcome };
}

function section(body: string, heading: string): string {
  const start = `\n## ${heading}\n`;
  assert.ok(body.includes(start), `missing ${heading} section`);
  return body.split(start)[1]!.split("<!-- rmd-escalation-layout:")[0]!.trimEnd();
}

const dirtyTree: Scenario = {
  birthWorktreeSnapshot: { status: "?? private-local-file\0", diff: "", untrackedHash: "dirty" },
  deps: {
    readLiveState: async () => ({ ok: true, state: "OPEN" }),
    captureWorktreeSnapshot: async () => dirtyTree.birthWorktreeSnapshot,
  },
};
const designHold: Scenario = {
  deps: { ledgerLines: () => [{ step: "fix.needs_design", task_id: taskId, head_sha: failing.headSha, reason: "private handoff diagnosis" }] },
};
const progressStop: Scenario = {
  deps: { fixProgressJudge: async () => parseFixProgressVerdict(JSON.stringify({ verdict: "escalate", loop, reason })) },
};

function workflowScope(t: TestContext): Scenario {
  const repo = gitRepo({ scope: t });
  const path = ".github/workflows/ci.yml";
  return {
    worktreePath: repo.dir,
    initialReview: { ...failing, headSha: repo.git("rev-parse", "HEAD") },
    deps: {
      fetchPrDiffFiles: async () => ["src/fixture.ts"],
      spawn: async () => {
        mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
        writeFileSync(join(repo.dir, path), "name: fixture\n");
        return { ...worker, text: `FIX_OUTCOME: NEEDS_SCOPE ${path}` };
      },
    },
  };
}

test("W1-T14815 criterion 1: the fix rung publishes distinct fixed descriptions for the ten public option labels", async t => {
  const takeover: Scenario = {
    deps: {
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readLiveHead: async () => ({ ok: true, headSha: "external-head", author: "private push author" }),
    },
  };
  const reviewConflict: Scenario = {
    deps: { runReview: async () => ({ ...failing, decisionDisposition: "conflict", reviewDecisionDigest: "private decision digest" }) },
  };
  const cases: Array<[Scenario, string[]]> = [
    [workflowScope(t), [
      "- **route-repair** — Send the needed changes to their owner or file a separate repair task.",
      "- **revise-pr** — Explicitly grant the needed scope to this PR and resume its fix lane.",
    ]],
    [takeover, [
      "- **yield** — Leave the branch to the person who pushed the current head.",
      "- **confirm-takeover** — Confirm the push was expected so the fix rung can resume on the current head.",
    ]],
    [dirtyTree, [
      `- **discard** — ${title}`,
      "- **adopt** — Confirm the local changes are intentional and keep them when resuming the fix rung.",
    ]],
    [designHold, [
      "- **repair-cause** — Resolve the underlying blocker so the fix lane can resume on a new head.",
      "- **hand-fix** — Make a manual repair to the pull request, then push it to the same branch.",
    ]],
    [progressStop, [
      "- **hand-fix** — Make a manual repair to the pull request, then push it to the same branch.",
      "- **close** — Close the PR and re-scope the task.",
    ]],
    [reviewConflict, [
      "- **re-judge** — Examine the review evidence and issue a new review decision.",
      "- **hold** — Keep the PR blocked until an input to the review decision changes.",
    ]],
  ];
  const descriptions = new Map<string, string>();
  for (const [scenario, expected] of cases) {
    const { issue } = await publish(t, "ops", scenario);
    const options = section(issue.body, "Options").split("\n");
    assert.deepEqual(options, expected);
    if (options.some((option) => option.startsWith("- **confirm-takeover**")) ||
        options.some((option) => option.startsWith("- **hand-fix**"))) {
      assert.ok(issue.labels.includes("needs-question"), `expected needs-question, got ${issue.labels.join(", ")}`);
      assert.ok(!issue.labels.includes("needs-action"), `unexpected needs-action label: ${issue.labels.join(", ")}`);
      assert.ok(issue.body.includes("**To answer:** reply on this issue"), "question reply instructions remain published");
    }
    for (const option of options) {
      const [label, detail] = option.split(" — ");
      if (detail !== title) descriptions.set(label!, detail!);
    }
  }
  assert.equal(descriptions.size, 10);
  assert.equal(new Set(descriptions.values()).size, descriptions.size);
});

test("W1-T14815 criterion 2: ops issues keep the title fallback and scrub private diagnostics and metadata", async t => {
  const { issue, outcome } = await publish(t, "ops", progressStop);
  const publicSummary = `${title} — ${prUrl}`;
  assert.equal(outcome.reason, loopDetail);
  assert.equal(issue.title, `[BLOCKED] ${taskId}: ${publicSummary}`);
  assert.equal(issue.body.split("\n")[0], publicSummary);
  assert.equal(section(issue.body, "Details"), `- ${claim}`);
  assert.equal(section(issue.body, "Recommendation"), "hand-fix");
  assert.match(section(issue.body, "Options"), /^- \*\*hand-fix\*\* — Make a manual repair to the pull request, then push it to the same branch\./);
  for (const privateText of [loop, reason, proof, "private review finding", runId, "## Decision Summary", "**Run:**"]) {
    assert.ok(!issue.body.includes(privateText), `published ${privateText}`);
  }

  const fallback = await publish(t, "ops", dirtyTree);
  assert.equal(section(fallback.issue.body, "Options").split("\n")[0], `- **discard** — ${title}`);
  assert.ok(!fallback.issue.body.includes("private-local-file"));

  const design = await publish(t, "ops", designHold);
  assert.equal(section(design.issue.body, "Details"), `- ${claim}`);
  for (const privateText of ["private handoff diagnosis", "**Contract:**", "this PR stays red and unmerged"]) {
    assert.ok(!design.issue.body.includes(privateText), `published ${privateText}`);
  }
});

test("W1-T14815 criterion 3: a public task publishes the producer's options byte for byte", async t => {
  const { issue } = await publish(t, "public", progressStop);
  const originalOptions = `\n\n## Options\n- **hand-fix** — ${loopDetail}\n` +
    "- **close** — close the PR and re-scope the task if the named loop cannot be broken.\n";
  const start = issue.body.indexOf("\n\n## Options\n");
  const end = issue.body.indexOf("<!-- rmd-escalation-layout:", start);
  assert.equal(issue.body.slice(start, end), originalOptions);
});
