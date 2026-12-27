import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { planReconcileCadence } from "#src/lib/measurement-cadence.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { loadPlan } from "#src/lib/plan.js";
import { lintTask } from "#src/lib/task-linter.js";
import { gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildPlanReconcileProductionInput } from "#test/helpers/run-task-test.js";

const repository = "fixture-private/ops";
const shardPath = (id: string) => `plan/tasks.d/${id}.yaml`;

function opsApi(repo: GitRepo): OpsCatalogApi {
  return async path => {
    const prefix = `repos/${repository}`;
    if (path === prefix) return { id: 14968, full_name: repository, default_branch: "main" };
    assert.ok(path.startsWith(`${prefix}/git/`), path);
    const route = path.slice(`${prefix}/git/`.length);
    if (route === "ref/heads/main") return { object: { type: "commit", sha: repo.git("rev-parse", "main") } };
    const [kind, sha] = route.split("/");
    assert.ok(sha, path);
    if (kind === "commits") return { sha, tree: { sha: repo.git("rev-parse", `${sha}^{tree}`) } };
    if (kind === "trees") {
      const tree = repo.git("ls-tree", sha).split("\n").map(line => {
        const entry = /^(\d+) (tree|blob) ([a-f0-9]+)\t(.+)$/.exec(line);
        assert.ok(entry, line);
        return { mode: entry[1], type: entry[2], sha: entry[3], path: entry[4] };
      });
      return { sha, truncated: false, tree };
    }
    assert.equal(kind, "blobs", path);
    const content = `${repo.git("cat-file", "blob", sha)}\n`;
    return { sha, encoding: "base64", size: Buffer.byteLength(content), content: Buffer.from(content).toString("base64") };
  };
}

function queuedShard(id: string): string {
  return `- id: ${id}
  title: Reconcile the fixture status
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: medium
  status: 'queued' # preserve quoting and this comment
  attempts: 0
  origin: test#reconcile
  files: [src/fixture.ts]
  acceptance:
    - claim: the fixture has its exported value
      proof: "grep: publicValue in src/fixture.ts"
`;
}

function reconcileFixture(t: TestContext, shards: Record<string, string>) {
  const root = ownedFixtureDir(t, "ops-reconcile").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "repos"));
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository, kinds: [] }));

  const publicRepo = gitRepo({ scope: t });
  mkdirSync(join(publicRepo.dir, "plan"));
  writeFileSync(join(publicRepo.dir, "plan/tasks.yaml"), "[]\n");
  const { clone: ops, origin } = originWithClone(join(root, "repos/ops"), {
    scope: t,
    seed: { "plan/tasks.yaml": "[]\n", ...shards },
  });
  return { ops, origin, stateDir, publicRepo };
}

test("W1-T14968 criterion 1: a record blocked by core-lint at the pinned base is held while the other flips land", async t => {
  const ids = ["W1-T900100", "W1-T900101", "W1-T900102"];
  const heldId = ids[1]!;
  const bad = queuedShard(heldId).replace("  origin: test#reconcile\n", "");
  const { ops, origin, stateDir, publicRepo } = reconcileFixture(t,
    Object.fromEntries(ids.map(id => [shardPath(id), id === heldId ? bad : queuedShard(id)])));
  const planPath = join(ops.dir, "plan/tasks.yaml");
  const baseRecord = loadPlan(planPath).byId.get(heldId)!;
  const blocks = (record: typeof baseRecord) => lintTask(record, { proofResolvability: "warn" })
    .violations.filter(v => v.severity === "block").map(v => v.check);
  assert.deepEqual(blocks(baseRecord), ["provenance"]);
  assert.deepEqual(blocks({ ...baseRecord, status: "merged" }), ["provenance"]);

  // A local repair has not reached the pinned catalog and must not make the bad record landable.
  writeFileSync(join(ops.dir, shardPath(heldId)), queuedShard(heldId));
  const batches: Array<Array<{ relPath: string; content: string }>> = [];
  const input = await buildPlanReconcileProductionInput({
    checkoutRoot: publicRepo.dir,
    stateDir,
    opsApi: opsApi(origin),
    readShards: () => [],
    creditedMergedIds: () => new Set(ids),
    land: (holdingRoot, writes) => {
      assert.equal(holdingRoot, ops.dir);
      batches.push(writes.map(({ relPath, content }) => ({ relPath, content })));
      for (const { relPath, content } of writes) writeFileSync(join(ops.dir, relPath), content);
      return { landed: true, files: writes.map(write => write.relPath) };
    },
  });
  assert.equal(input?.catalogOutcome, "ok");
  const row = planReconcileCadence(input);
  await input.settled();
  assert.deepEqual(row, {
    drift: 3, taskIds: ids, status: "landed", threshold: 1,
    held: [{ taskId: heldId, rule: "provenance" }],
  });
  assert.deepEqual(batches, [ids.filter(id => id !== heldId).map(id => ({
    relPath: shardPath(id), content: queuedShard(id).replace("status: 'queued'", "status: 'merged'"),
  }))]);
  assert.equal(readFileSync(join(ops.dir, shardPath(heldId)), "utf8"), queuedShard(heldId));
  const candidate = loadPlan(planPath);
  for (const { relPath } of batches[0]!) {
    const id = ids.find(candidate => shardPath(candidate) === relPath)!;
    const record = candidate.byId.get(id)!;
    assert.equal(record.status, "merged");
    assert.deepEqual(blocks(record), []);
  }
});

test("a record whose declared invariant has no claim is held while the other flips land", async t => {
  const [legacyId, heldId, provedId] = ["W1-T900100", "W1-T900101", "W1-T900102"] as const;
  const ids = [legacyId, heldId, provedId];
  const design = "  design: |\n    INVARIANT preserve-value: the fixture keeps its exported value\n";
  const shards = {
    [shardPath(legacyId)]: queuedShard(legacyId),
    [shardPath(heldId)]: queuedShard(heldId) + design,
    [shardPath(provedId)]: queuedShard(provedId).replace("claim: the fixture", "claim: invariant:preserve-value, the fixture") + design,
  };
  const { ops, origin, stateDir, publicRepo } = reconcileFixture(t, shards);
  const batches: Array<Array<{ relPath: string; content: string }>> = [];
  const input = await buildPlanReconcileProductionInput({
    checkoutRoot: publicRepo.dir,
    stateDir,
    opsApi: opsApi(origin),
    readShards: () => [],
    creditedMergedIds: () => new Set(ids),
    land: (holdingRoot, writes) => {
      assert.equal(holdingRoot, ops.dir);
      batches.push(writes.map(({ relPath, content }) => ({ relPath, content })));
      return { landed: true, files: writes.map(write => write.relPath) };
    },
  });
  assert.equal(input?.catalogOutcome, "ok");
  const row = planReconcileCadence(input);
  await input.settled();
  assert.deepEqual(row, {
    drift: 3, taskIds: ids, status: "landed", threshold: 1,
    held: [{ taskId: heldId, rule: "design-invariant-proof" }],
  });
  assert.deepEqual(batches, [[legacyId, provedId].map(id => ({
    relPath: shardPath(id), content: shards[shardPath(id)]!.replace("status: 'queued'", "status: 'merged'"),
  }))]);
});

test("W1-T14968 criterion 2: clean ops records land in the same ordered batches with identical status edits", async t => {
  const ids = Array.from({ length: 52 }, (_, i) => `W1-T${900100 + i}`);
  const sizingId = ids[49]!;
  const shards = Object.fromEntries(ids.map(id => [shardPath(id), queuedShard(id)]));
  shards[shardPath(sizingId)] = queuedShard(sizingId)
    .replace("files: [src/fixture.ts]", "files: [src/lib/daemon.ts, src/lib/launchd.ts, src/lib/review.ts]");
  const { ops, origin, stateDir, publicRepo } = reconcileFixture(t, shards);
  const before = loadPlan(join(ops.dir, "plan/tasks.yaml"));
  assert.equal(before.tasks.length, ids.length);
  for (const record of before.tasks) {
    const queuedLint = lintTask(record, { proofResolvability: "warn" });
    const queuedBlocks = queuedLint.violations.filter(v => v.severity === "block").map(v => v.check);
    assert.deepEqual(queuedBlocks, record.id === sizingId ? ["sizing"] : [], record.id);
    const mergedLint = lintTask({ ...record, status: "merged" }, { proofResolvability: "warn" });
    assert.equal(mergedLint.ok, true, `${record.id}: ${JSON.stringify(mergedLint.violations)}`);
  }

  const batches: Array<Array<{ relPath: string; content: string }>> = [];
  const api = opsApi(origin);
  // One run lands both batches; the next finds nothing left.
  for (const drift of [52, 0]) {
    const input = await buildPlanReconcileProductionInput({
      checkoutRoot: publicRepo.dir,
      stateDir,
      opsApi: api,
      readShards: () => [],
      creditedMergedIds: () => new Set(ids),
      land: (holdingRoot, inputs, options) => {
        assert.equal(holdingRoot, ops.dir);
        assert.deepEqual(options.targetRepository, { owner: "fixture-private", repo: "ops" });
        const batch = inputs.map(({ relPath, content }) => ({ relPath, content }));
        batches.push(batch);
        for (const { relPath, content } of batch) writeFileSync(join(ops.dir, relPath), content);
        ops.git("add", "plan");
        ops.git("commit", "--quiet", "-m", "test: apply the captured status flips");
        ops.git("push", "--quiet", "origin", "main");
        return { landed: true, files: batch.map(write => write.relPath) };
      },
    });
    assert.equal(input?.catalogOutcome, "ok");
    const row = planReconcileCadence(input);
    await input.settled();
    assert.equal(row.drift, drift);
    assert.equal(row.status, drift > 0 ? "landed" : "clear");
    assert.equal(row.held, undefined);
  }

  assert.deepEqual(batches, [ids.slice(0, 50), ids.slice(50)].map(batch => batch.map(id => ({
    relPath: shardPath(id),
    content: shards[shardPath(id)]!.replace("status: 'queued'", "status: 'merged'"),
  }))));
});
