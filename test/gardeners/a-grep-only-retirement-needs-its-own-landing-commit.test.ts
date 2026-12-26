import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { planInventory, retirementCandidates } from "#src/lib/plan-gardener.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

function fileTasks(t: TestContext, ids: string[]) {
  const repo = gitRepo({ kind: "grep-landing", scope: t });
  mkdirSync(join(repo.dir, "plan/tasks.d"), { recursive: true });
  writeFileSync(join(repo.dir, "plan/tasks.yaml"), "[]\n");
  for (const id of ids) {
    writeFileSync(join(repo.dir, `plan/tasks.d/${id}.yaml`), [
      `- id: ${id}`,
      `  title: land proof for ${id}`,
      "  repo: remudero",
      "  type: implement",
      "  depends_on: []",
      "  status: queued",
      "  acceptance:",
      "    - claim: the feature marker exists",
      "      proof: 'grep: feature-marker in feature.txt'",
      "",
    ].join("\n"));
  }
  repo.git("add", "plan");
  repo.git("commit", "-qm", "file the tasks");
  return repo;
}

function landProof(repo: GitRepo, message: string) {
  writeFileSync(join(repo.dir, "feature.txt"), "feature-marker\n");
  repo.git("add", "feature.txt");
  repo.git("commit", "-qm", message);
  return repo.git("rev-parse", "HEAD");
}

test("a grep-only retirement needs its own landing commit", (t) => {
  const repo = fileTasks(t, ["W1-T1"]);
  landProof(repo, "fix: land the sibling task (W1-T2)");
  repo.git("commit", "-q", "--allow-empty", "-m", "chore: discuss the landing (W1-T1)");
  const inventory = planInventory(repo.dir, join(repo.dir, "state"));
  assert.deepEqual(inventory.open.map((task) => task.id), ["W1-T1"]);
  assert.deepEqual(retirementCandidates(inventory, repo.dir), []);
});

test("a grep-only retirement still closes when its own commit names the task", (t) => {
  const repo = fileTasks(t, ["W1-T1", "W1-T10"]);
  repo.git("checkout", "-qb", "feature");
  landProof(repo, "fix: implement the feature");
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--no-ff", "-m", "fix: land the feature (W1-T10)", "feature");
  const landingCommit = repo.git("rev-parse", "HEAD");
  repo.git("commit", "-q", "--allow-empty", "-m", "chore: follow-up");
  const inventory = planInventory(repo.dir, join(repo.dir, "state"));
  assert.deepEqual(retirementCandidates(inventory, repo.dir).map(({ target, retirement, landingCommit }) =>
    ({ target, retirement, landingCommit })), [{ target: "W1-T10", retirement: "closed", landingCommit }]);
});

test("no closed retirement is emitted whose landing commit does not name the task it closes", (t) => {
  const repo = fileTasks(t, ["W1-T1", "W1-T2", "W1-T3", "W1-T4"]);
  // The inventory normally holds out trailer-credited tasks. Exercise the candidate rule on the queued records.
  const inventory = planInventory(repo.dir, join(repo.dir, "state"));
  const landingCommit = landProof(repo, [
    "fix: land the feature (W1-T1)",
    "",
    "This also affects W1-T3.",
    "",
    "Remudero-Task: W1-T2",
    "Related-Task: W1-T4",
  ].join("\n"));
  const closed = retirementCandidates(inventory, repo.dir).filter((action) => action.retirement === "closed");
  assert.deepEqual(closed.map(({ target, landingCommit }) => ({ target, landingCommit })), [
    { target: "W1-T1", landingCommit },
    { target: "W1-T2", landingCommit },
  ]);
});
