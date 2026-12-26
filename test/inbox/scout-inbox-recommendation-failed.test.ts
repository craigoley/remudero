import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  gitRecommendationEvidence,
  readRecommendationSource,
  readRecommendationStore,
  recommendationStorePath,
  startRecommendationBackfill,
} from "#src/lib/inbox-recommendation.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const PLAN = { planDir: "plan", planMonolith: "plan/tasks.yaml" };
const TASK_ITEM = "machine-judge:W1-T5418";

/** One tick of the production pump over a real repository, with `during` run while the writer is answering. */
async function tickWhile(during: (commit: (file: string, text: string) => void, git: (...a: string[]) => string) => void, proposalId = TASK_ITEM) {
  const repo = gitRepo({ kind: "inbox-recommendation" });
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-recommendation-failed-"));
  const commit = (file: string, text: string) => {
    mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
    repo.git("add", "plan");
    repo.git("commit", "--quiet", "-m", `test: ${file}`);
    repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));
  };
  try {
    repo.git("config", "remote.origin.url", "https://github.com/acme/target.git");
    commit("plan/tasks.d/W1-T5418-x.yaml", "- id: W1-T5418\n  title: a console task\n");
    const pinned = repo.git("rev-parse", "origin/main");
    const rows: { step: string; extra?: Record<string, unknown> }[] = [];
    const pump = startRecommendationBackfill({
      stateDir,
      evidence: gitRecommendationEvidence(async (args) => repo.git(...args), PLAN, { repository: "acme/target", checkoutRoot: repo.dir }),
      readProposals: () => [{ id: proposalId, summary: "A task is parked." }],
      readLanes: () => ({ [proposalId]: "ready" as const }),
      summarize: async () => {
        during(commit, (...a) => repo.git(...a));
        return { action: "approve", why: "Its proof passed.", evidence: ["W1-T5418"], obsolete: false };
      },
    }, 60_000, (step, extra) => rows.push({ step, extra }));
    await pump.settled();
    pump.stop();
    return {
      pinned,
      steps: rows.map((r) => r.step),
      error: String(rows[0]?.extra?.error ?? ""),
      row: readRecommendationStore(recommendationStorePath(stateDir))[proposalId],
      source: readRecommendationSource(stateDir),
    };
  } finally {
    repo.cleanup();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

// The cause: main moved while the writer was answering.
test("W1-T18725: inbox.recommendation_failed no longer recurs", async () => {
  for (const id of [TASK_ITEM, "ruling:budget"]) {
    const t = await tickWhile((commit) => commit("plan/tasks.d/W1-T6000-y.yaml", "- id: W1-T6000\n"), id);
    assert.deepEqual(t.steps, ["inbox.recommendation_written"], id);
    assert.equal(t.row?.sourceCommit, t.pinned, "the advice names the commit it was read against");
    assert.equal(t.source?.commit, t.pinned, "the captured source is not revoked");
  }
});

test("W1-T18725: the symptom is still recorded when its failure occurs", async () => {
  const changed = await tickWhile((commit) => commit("plan/tasks.d/W1-T5418-x.yaml", "- id: W1-T5418\n  title: rewritten\n"));
  const rewritten = await tickWhile((_commit, git) => {
    git("commit", "--quiet", "--amend", "-m", "test: main was rewritten");
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
  });
  for (const t of [changed, rewritten]) {
    assert.deepEqual(t.steps, ["inbox.recommendation_failed"]);
    assert.match(t.error, /moved from .* during the pass/);
    assert.equal(t.row, undefined, "nothing is stored as current advice");
    assert.equal(t.source, undefined, "the captured source is revoked");
  }
});
