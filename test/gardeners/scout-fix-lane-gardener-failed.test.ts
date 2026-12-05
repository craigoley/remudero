import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { FIXLANE_REPORT_FILE, FIX_LANE_LADDER } from "#src/lib/fix-lane-gardener.js";
import { gardenStatePath } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { readLedgerLines } from "#src/lib/status.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildRegisteredGarden } from "#test/helpers/run-task-test.js";

const failureStep = "fix-lane.gardener_failed";
const githubRoutes = [
  { when: "api graphql", stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } }) },
  { when: "pr list", stdout: "[]" },
];

async function fixture(dir: string, repoRoot: string) {
  const stateDir = join(dir, "state");
  const statePath = gardenStatePath(stateDir, "fix-lane");
  const ledgerPath = join(stateDir, LEDGER_FILENAME);
  mkdirSync(stateDir);
  const pass = await buildRegisteredGarden("fix-lane", {
    config: { root: dir } as Parameters<typeof buildRegisteredGarden>[1]["config"],
    repoRoot,
    owner: "acme",
    repo: "remudero",
    log: (step, fields) => appendLedger(ledgerPath, {
      ...fields,
      step,
      run_id: "GARDEN-fix-lane-test",
      task_id: "DAEMON",
    }),
    raiseDuplicate: () => assert.fail("this pass should not yield a remedy"),
  });
  return { pass, stateDir, statePath, rows: () => readLedgerLines(ledgerPath) };
}

function taskShard(id: string, origin: string): string {
  return `- id: ${id}
  title: remedy
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: low
  status: queued
  attempts: 0
  origin: "${origin}"
  files: [src/lib/sweep.ts]
  acceptance: [{claim: fixed, proof: "unit test: fixed"}]
`;
}

test("W1-T13119: fix-lane.gardener_failed no longer recurs", async (t) => {
  const { dir } = ownedFixtureDir(t, "fix-lane-cross-shard");
  const repo = gitRepo({ scope: t, kind: "fix-lane-plan" });
  const shards = join(repo.dir, "plan", "tasks.d");
  mkdirSync(shards, { recursive: true });
  // W1-T12025 fixed the shared reader that treated a single shard as a complete plan.
  writeFileSync(join(shards, "W1-T9221.yaml"),
    taskShard("W1-T9221", `${FIX_LANE_LADDER.prefix}:stalled:fix worker exited`) + "  superseded_by: W1-T9222\n");
  writeFileSync(join(shards, "W1-T9222.yaml"), taskShard("W1-T9222", "operator-session#fix-lane"));
  repo.git("add", "plan");
  repo.git("commit", "-qm", "file the cross-shard remedy");
  repo.addRemote("origin", repo.dir);

  const { pass, stateDir, rows } = await fixture(dir, repo.dir);
  writeFileSync(join(stateDir, "ledger.2026-11-10T00-00-00-000Z.ndjson"), "");
  await withGhShim(githubRoutes, () => pass());

  const recorded = rows();
  assert.deepEqual(recorded.filter((row) => row.step === failureStep), []);
  assert.equal(recorded.filter((row) => row.step === "fixlane.report").length, 1);
  assert.match(readFileSync(join(stateDir, FIXLANE_REPORT_FILE), "utf8"), /Operator interventions in the window: 0/);
});

test("W1-T13119: the symptom is still recorded when its failure occurs", async (t) => {
  const { dir } = ownedFixtureDir(t, "fix-lane-gardener-failure");
  const { pass, statePath, rows } = await fixture(dir, dir);
  mkdirSync(statePath, { recursive: true });

  for (const attempt of [1, 2]) {
    await withGhShim(githubRoutes, () => pass());

    const recorded = rows();
    const failures = recorded.filter((row) => row.step === failureStep);
    assert.equal(failures.length, attempt);
    const error = failures[attempt - 1].error;
    assert.ok(typeof error === "string");
    assert.ok(error.includes(statePath));
    assert.match(error, /EISDIR/);
    assert.equal(recorded.some((row) => row.step === "fixlane.report"), false);
    assert.ok(statSync(statePath).isDirectory());
  }
});
