import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writeClassificationSnapshot } from "#src/lib/fleet-lane.js";
import {
  gitRecommendationEvidence,
  readRecommendationStore,
  recommendationAnswerJson,
  recommendationStorePath,
  startRecommendationBackfill,
} from "#src/lib/inbox-recommendation.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { gitRepo } from "#test/helpers/git-repo.js";

async function recommend(t: TestContext, citation: string) {
  const repo = gitRepo({ scope: t, kind: "recommendation-root-citation" });
  repo.addRemote("origin", "https://github.com/example/target.git");
  mkdirSync(join(repo.dir, "plan"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "- id: W1-T1\n  title: Check the repository guidance\n");
  writeFileSync(join(repo.dir, "README.md"), "# Repository guidance\n");
  repo.git("add", "plan/tasks.yaml", "README.md");
  repo.git("commit", "-m", "Add repository guidance and its review task");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, "LOCAL.md"), "Only in the working tree\n");

  const stateDir = join(repo.dir, "state");
  mkdirSync(stateDir);
  const proposal = { id: "machine-judge:W1-T1", summary: `Review the guidance cited at ${citation}.` };
  writeClassificationSnapshot(stateDir, [{ proposalId: proposal.id, state: "ready", displayOwner: "operator" }]);
  const evidence = gitRecommendationEvidence(async (args) => repo.git(...args),
    { planDir: "plan", planMonolith: "plan/tasks.yaml" },
    { repository: "example/target", checkoutRoot: repo.dir });
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const prompts: string[] = [];
  const pump = startRecommendationBackfill({
    stateDir,
    evidence,
    readProposals: () => [proposal],
    summarize: async ({ context }) => {
      prompts.push(context);
      return recommendationAnswerJson(JSON.stringify({
        action: "approve", why: "The repository guidance supports the change.",
        evidence: [citation], obsolete: false,
      }));
    },
  }, 60_000, (step, extra) => appendLedger(ledgerPath, { run_id: "DAEMON-test", task_id: "DAEMON", step, ...extra }));
  try {
    await pump.settled();
  } finally {
    pump.stop();
  }

  const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerLine);
  const stored = readRecommendationStore(recommendationStorePath(stateDir))[proposal.id];
  return { rows: rows.map(({ step, count }) => ({ step, count })), stored, prompts };
}

test("W1-T19614: inbox.recommendation_refused no longer recurs", async (t) => {
  const result = await recommend(t, "README.md:1");
  assert.deepEqual(result.rows, [{ step: "inbox.recommendation_written", count: 1 }]);
  assert.deepEqual(result.stored?.evidence, ["README.md:1"]);
  assert.equal(result.prompts.length, 1);
});

test("W1-T19614: the symptom is still recorded when its failure occurs", async (t) => {
  const result = await recommend(t, "LOCAL.md:1");
  assert.deepEqual(result.rows, [{ step: "inbox.recommendation_refused", count: 1 }]);
  assert.equal(result.stored, undefined);
  assert.equal(result.prompts.length, 2);
  assert.match(result.prompts[1]!, /evidence "LOCAL\.md:1" does not resolve on main/);
});
