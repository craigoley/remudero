import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gitRecommendationEvidence, type GitRunner } from "#src/lib/inbox-recommendation.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const COMMIT = "1234567890123456789012345678901234567890";
const MONOLITH = "- id: W1-T14975\n  title: legacy target\n  design: |\n    Keep its nested list:\n    - detail\n- id: W1-T14976\n  title: another task\n";

function evidenceFixture(monolith = MONOLITH, shard = false) {
  const repo = gitRepo({ seedCommit: false, kind: "recommendation-monolith" });
  const root = repo.dir;
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  repo.addRemote("origin", "https://github.com/craigoley/remudero.git");
  writeFileSync(join(root, "plan", "tasks.yaml"), monolith);
  if (shard) writeFileSync(join(root, "plan", "tasks.d", "W1-T14975-task.yaml"), "- id: W1-T14975\n  title: shard version\n");
  const git: GitRunner = async (args) => {
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return root;
    if (args[0] === "rev-parse" && args[1] === "--verify") return COMMIT;
    if (args[0] === "ls-tree" && args[1] === COMMIT && args.includes("plan/tasks.yaml")) return `100644 blob ${"a".repeat(40)}\tplan/tasks.yaml\n`;
    if (args[0] === "ls-tree" && args[1] === COMMIT) return shard ? `100644 blob ${"b".repeat(40)}\tplan/tasks.d/W1-T14975-task.yaml\n` : "";
    if (args[0] === "show" && args[1] === `${COMMIT}:plan/tasks.yaml`) return monolith;
    if (args[0] === "show" && args[1] === `${COMMIT}:plan/tasks.d/W1-T14975-task.yaml`) return "- id: W1-T14975\n  title: shard version\n";
    throw new Error(`unexpected git call: ${args.join(" ")}`);
  };
  return { root, git, cleanup: () => repo.cleanup() };
}

test("W1-T14975 criterion 1: legacy recommendation evidence contains only its own monolith record", async () => {
  const fixture = evidenceFixture();
  try {
    const evidence = gitRecommendationEvidence(fixture.git, { planDir: "plan", planMonolith: "plan/tasks.yaml" },
      { repository: "craigoley/remudero", checkoutRoot: fixture.root });
    const pinned = await evidence.pin!();
    const shards = await pinned.shards();
    assert.equal(shards.has("W1-T14975"), true);
    const ownRecord = await pinned.shardText("plan/tasks.yaml", "W1-T14975");
    assert.equal(ownRecord, "- id: W1-T14975\n  title: legacy target\n  design: |\n    Keep its nested list:\n    - detail\n");
    assert.equal(ownRecord?.includes("W1-T14976"), false);
    assert.equal(await pinned.shardText("plan/tasks.yaml", "W1-T99999"), `Task W1-T99999 was not found in plan/tasks.yaml at ${COMMIT}.`);
  } finally { fixture.cleanup(); }
});

test("W1-T14975 criterion 2: a task with its own shard keeps origin main's evidence", async () => {
  const fixture = evidenceFixture(MONOLITH, true);
  try {
    const evidence = gitRecommendationEvidence(fixture.git, { planDir: "plan", planMonolith: "plan/tasks.yaml" },
      { repository: "craigoley/remudero", checkoutRoot: fixture.root });
    const pinned = await evidence.pin!();
    const shards = await pinned.shards();
    assert.deepEqual(shards.get("W1-T14975"), { path: "plan/tasks.d/W1-T14975-task.yaml", blob: "b".repeat(40) });
    assert.equal(await pinned.shardText("plan/tasks.d/W1-T14975-task.yaml", "W1-T14975"), "- id: W1-T14975\n  title: shard version\n");
    assert.equal(await pinned.shardText("plan/tasks.d/W1-T99999-task.yaml", "W1-T99999"), undefined);
  } finally { fixture.cleanup(); }
});
