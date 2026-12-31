import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { runGardenAsync, startGarden, type GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { withMovedFromLine } from "#src/lib/plan-task-move.js";
import { productionQueueJudgeGarden, rankingPath } from "#src/lib/queue-judge-gardener.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T20260: queue-judge.gardener_failed no longer recurs", { timeout: 30_000 }, async (t) => {
  const { dir: root } = ownedFixtureDir(t, "w1-t20260");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "repos"));
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: ["task"] }));
  const record = (id: string) => `- id: ${id}\n  title: waiting task\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: low\n  status: queued\n  attempts: 1\n  priority: 4\n  origin: operator-session#waiting\n`;
  const movingPath = "plan/tasks.d/W1-T1-waiting.yaml";
  const publicRepo = gitRepo({ scope: t });
  mkdirSync(join(publicRepo.dir, "plan/tasks.d"), { recursive: true });
  writeFileSync(join(publicRepo.dir, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(publicRepo.dir, movingPath), record("W1-T1"));
  publicRepo.git("add", "plan");
  publicRepo.git("commit", "-qm", "file a public task");
  const moved = withMovedFromLine(record("W1-T1"), "W1-T1", publicRepo.git("rev-parse", "HEAD"));
  const { clone: ops } = originWithClone(join(root, "repos", "ops"), { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [movingPath]: moved,
    "plan/tasks.d/W1-T2-waiting.yaml": record("W1-T2"),
  } });
  const pin = ops.git("rev-parse", "HEAD");
  // Serve the production catalog protocol from the same real git objects its checkout reads.
  const api: OpsCatalogApi = async (path) => {
    const route = path.slice("repos/acme/ops".length);
    const oid = route.slice(route.lastIndexOf("/") + 1);
    if (route === "") return { id: 42, full_name: "acme/ops", default_branch: "main" };
    if (route === "/git/ref/heads/main") return { object: { type: "commit", sha: pin } };
    if (route.startsWith("/git/commits/")) return { sha: oid, tree: { sha: ops.git("rev-parse", `${oid}^{tree}`) } };
    if (route.startsWith("/git/trees/")) return { sha: oid, truncated: false,
      tree: ops.git("ls-tree", oid).split("\n").map((line) => {
        const [mode, type, sha, path] = line.split(/[ \t]/);
        return { mode, type, sha, path };
      }),
    };
    assert.ok(route.startsWith("/git/blobs/"));
    const blob = Buffer.from(ops.git("show", oid) + "\n");
    return { sha: oid, encoding: "base64", size: blob.length, content: blob.toString("base64") };
  };
  let recorded: () => void = () => {};
  const deps: GardenerDeps = {
    repoRoot: publicRepo.dir, stateDir,
    openWorkspace: () => assert.fail("an empty move list opens no workspace"),
    log: (step, extra) => {
      appendLedger(join(stateDir, "ledger.ndjson"), { run_id: "GARDEN-W1-T20260", task_id: "GARDENER", ...extra, step });
      if (step === "queue-judge.gardener_failed") recorded();
    },
  };
  let churn = 1_000_000;
  const judged: string[][] = [];
  const garden = productionQueueJudgeGarden(deps, { ...deps, stateRoot: root, api }, {
    churn: () => churn, history: () => [], filingDates: () => new Map(), openPrNumbers: () => new Set(), incidents: () => [],
    judgeText: async (prompt) => {
      judged.push(prompt.split("\n").filter((line) => line.startsWith('{"id":')).map((line) => JSON.parse(line).id));
      return '{"moves":[]}';
    },
  });
  for (let pass = 0; pass < 2; pass++) {
    const inventory = await garden.spec.inventoryAsync!();
    assert.deepEqual(inventory.plan?.all.map((task) => task.id).sort(), ["W1-T1", "W1-T2"]);
    assert.deepEqual(inventory.plan?.open.map((task) => task.id), ["W1-T2"]);
    assert.equal(inventory.plan?.known?.has("W1-T1"), true);
    assert.equal(inventory.plan?.shards.has("W1-T1"), false, "the public record about to leave takes no edit");
    assert.equal(inventory.plan?.ops?.shards.has("W1-T1"), false, "nor does its ops copy");
    assert.equal(inventory.plan?.ops?.pin, pin);
    assert.deepEqual(inventory.moves, []);
  }
  assert.deepEqual(judged, [["W1-T2"], ["W1-T2"]]);
  await runGardenAsync(garden.spec, deps);
  await garden.settled();
  const healthy = readLedgerUnionRecordsSync(stateDir, { step: "queue-judge.gardener_failed", refuseIncomplete: true });
  assert.ok(healthy.ok);
  assert.deepEqual(healthy.rows, []);

  // The mover finishes by deleting the public shard; its ops record becomes rankable again.
  unlinkSync(join(publicRepo.dir, movingPath));
  const completed = await garden.spec.inventoryAsync!();
  assert.deepEqual(completed.plan?.open.map((task) => task.id).sort(), ["W1-T1", "W1-T2"]);
  assert.equal(completed.plan?.ops?.shards.has("W1-T1"), true, "a finished move can be edited again");
  assert.deepEqual(judged[3], ["W1-T1", "W1-T2"]);
  const precedingRanking = readFileSync(rankingPath(stateDir), "utf8");

  await t.test("W1-T20260: the symptom is still recorded when its failure occurs", async () => {
    churn++;
    // A human public-catalog edit can create a genuine collision with an unrelated ops task.
    writeFileSync(join(publicRepo.dir, "plan/tasks.d/W1-T2-waiting.yaml"), record("W1-T2"));
    const failed = new Promise<void>((resolve) => { recorded = resolve; });
    const { stop } = startGarden(garden.spec, deps, 60_000);
    try { await failed; } finally { stop(); }
    const ledger = readLedgerUnionRecordsSync(stateDir, { step: "queue-judge.gardener_failed", refuseIncomplete: true });
    assert.ok(ledger.ok);
    assert.equal(ledger.rows.length, 1);
    assert.match(String(ledger.rows[0]!.error), /ops-duplicate_task_id/);
    assert.equal(readFileSync(rankingPath(stateDir), "utf8"), precedingRanking, "a failure preserves the preceding ranking");
    assert.equal(judged.length, 4, "a real collision must not ask the judge again");
  });
});
