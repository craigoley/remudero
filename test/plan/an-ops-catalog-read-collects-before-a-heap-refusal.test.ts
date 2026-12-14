// W1-T16904: the ops catalog reader's heap bound judges V8's used heap, which counts garbage not yet collected. The
// measurement cadence child's heap limit follows its own peaks, so it reached the plan status reconcile holding enough
// garbage that every read was refused "malformed" (heap_bytes) and no core task filed in the ops catalog was credited
// merged after 2026-12-13. A read now runs one full collection before it refuses on the heap bound, and the cadence's
// plan.reconcile.unknown row names the refusal's stage and bound. Each test names the criterion it proves.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readOpsCatalogSnapshotAsync, type OpsCatalogApi, type OpsCatalogBoundsIo } from "#src/lib/ops-catalog-source.js";
// The existing test helper re-exports this production entry point. Keeping the test's import indirect avoids adding
// another direct run-task importer to the affected-suite reach census.
import { buildPlanReconcileProductionInput } from "#test/helpers/run-task-test.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const OPS_REPO = "fixture-private/ops";
const OPS_ID = "W1-T900031";
const shardPath = (id: string) => `plan/tasks.d/${id}.yaml`;
const shard = (id: string) =>
  `- id: ${id}\n  title: Reconcile the fixture status\n  repo: remudero\n  depends_on: []\n  type: implement\n` +
  "  verify: auto\n  risk: medium\n  status: queued\n  origin: test#reconcile\n  files: [src/fixture.ts]\n  acceptance:\n" +
  "    - claim: the fixture has its exported value\n      proof: \"grep: publicValue in src/fixture.ts\"\n";

/** A heap reading at 75% of its limit: the derived bound is 0 bytes, so any catalog is past it. */
const FULL = { used_heap_size: 3 * 2 ** 30, heap_size_limit: 4 * 2 ** 30 };
/** A heap reading with room for any fixture catalog. */
const ROOMY = { used_heap_size: 2 ** 20, heap_size_limit: 4 * 2 ** 30 };

/**
 * Heap readings that stay FULL until a collection frees `freed` of them: the garbage the production heap reading counts.
 * `collections` counts the collector's calls.
 */
function heapUntilCollected(freed: boolean) {
  const seen = { collections: 0 };
  const bounds: OpsCatalogBoundsIo = {
    heap: () => (seen.collections > 0 && freed ? ROOMY : FULL),
    collect: () => { seen.collections++; },
    blobReadAllowance: () => undefined,
  };
  return { bounds, seen };
}

/** The production cadence composition over a real ops git history behind a GET-only fake of GitHub's git data API. */
function catalogs(t: TestContext) {
  const root = ownedFixtureDir(t, "ops-read-collects").dir;
  const stateDir = join(root, "state"), publicRoot = join(root, "repos", "remudero"), opsRoot = join(root, "repos", "ops");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPO, kinds: [] }));
  mkdirSync(join(publicRoot, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(publicRoot, "src"));
  writeFileSync(join(publicRoot, "src", "fixture.ts"), "export const publicValue = true;\n");
  writeFileSync(join(publicRoot, "plan", "tasks.yaml"), "[]\n");
  const { clone } = originWithClone(opsRoot, { scope: t, seed: { "plan/tasks.yaml": "[]\n", [shardPath(OPS_ID)]: shard(OPS_ID) } });
  const opsApi: OpsCatalogApi = async (path) => {
    const prefix = `repos/${OPS_REPO}`;
    assert.ok(path === prefix || path.startsWith(`${prefix}/`), `GET only the named repository: ${path}`);
    const tail = path.slice(prefix.length), head = clone.git("rev-parse", "HEAD");
    if (tail === "") return { id: 4242, full_name: OPS_REPO, default_branch: "main" };
    if (tail === "/git/ref/heads/main") return { object: { type: "commit", sha: head } };
    if (tail === `/git/commits/${head}`) return { sha: head, tree: { sha: clone.git("rev-parse", `${head}^{tree}`) } };
    if (tail.startsWith("/git/trees/")) {
      const sha = tail.slice("/git/trees/".length);
      const rows = execFileSync("git", ["-C", opsRoot, "ls-tree", "-z", sha], { encoding: "utf8" }).split("\0").filter(Boolean);
      return { sha, truncated: false, tree: rows.map((row) => {
        const match = /^(\d+) (blob|tree) ([a-f0-9]+)\t(.+)$/.exec(row);
        assert.ok(match, row);
        return { mode: match[1], type: match[2], sha: match[3], path: match[4] };
      }) };
    }
    if (tail.startsWith("/git/blobs/")) {
      const sha = tail.slice("/git/blobs/".length), content = execFileSync("git", ["-C", opsRoot, "cat-file", "blob", sha]);
      return { sha, encoding: "base64", size: content.length, content: content.toString("base64") };
    }
    return assert.fail(`unexpected ops source path ${path}`);
  };
  /** One cadence fire's reconcile input through the production composition; its plan.reconcile.* rows are kept. */
  const fire = async (opsBounds: OpsCatalogBoundsIo) => {
    const rows: Array<{ step: string } & Record<string, unknown>> = [];
    const input = await buildPlanReconcileProductionInput({
      checkoutRoot: publicRoot, stateDir, opsApi, opsBounds,
      log: (step, extra = {}) => { rows.push({ step, ...extra }); },
      readShards: () => readdirSync(join(publicRoot, "plan", "tasks.d")).sort().map((file) => {
        const path = join(publicRoot, "plan", "tasks.d", file);
        return { taskId: file.replace(/\.yaml$/, ""), path, text: readFileSync(path, "utf8") };
      }),
      creditedMergedIds: () => new Set([OPS_ID]),
      lint: () => new Map(),
      land: (_root, inputs) => ({ landed: true, files: inputs.map((each) => each.relPath) }),
    });
    return { input, rows };
  };
  return { opsApi, fire };
}

test("W1-T16904 criterion 1: a catalog read the heap bound refuses only for uncollected garbage reads ok after one collection", async (t) => {
  const { opsApi, fire } = catalogs(t);
  const direct = heapUntilCollected(true);
  const snapshot = await readOpsCatalogSnapshotAsync({ repository: OPS_REPO }, opsApi, { bounds: direct.bounds });
  assert.equal(snapshot.outcome, "ok", `refused ${snapshot.outcome} at ${snapshot.refusalStage} (${JSON.stringify(snapshot.bound)})`);
  assert.equal(snapshot.bound, undefined);
  assert.deepEqual(snapshot.plan!.tasks.map((task) => task.id), [OPS_ID]);
  assert.equal(direct.seen.collections, 1, "exactly one collection, then the bound read again");

  // The measurement cadence's plan status reconcile: the ops catalog is read, and its task reaches the reducer.
  const cadence = heapUntilCollected(true);
  const { input, rows } = await fire(cadence.bounds);
  assert.ok(input);
  assert.equal(input.catalogOutcome, "ok");
  assert.ok(input.shards.some((row) => row.taskId === OPS_ID), "the ops task is a reconcile row");
  assert.deepEqual(rows.filter((row) => row.step === "plan.reconcile.unknown"), []);
  assert.equal(cadence.seen.collections, 1);
});

test("W1-T16904 criterion 2: a read the collection cannot make room for refuses heap_bytes, and the reconcile row names its stage and bound", async (t) => {
  const { opsApi, fire } = catalogs(t);
  const direct = heapUntilCollected(false);
  const snapshot = await readOpsCatalogSnapshotAsync({ repository: OPS_REPO }, opsApi, { bounds: direct.bounds });
  assert.equal(snapshot.outcome, "malformed");
  assert.equal(snapshot.bound?.reason, "heap_bytes");
  assert.equal(direct.seen.collections, 1, "one collection per read, never a second");
  // With no collector given, the read runs the process's own full collection, and a heap still past the bound refuses.
  const live = await readOpsCatalogSnapshotAsync({ repository: OPS_REPO }, opsApi,
    { bounds: { heap: () => FULL, blobReadAllowance: () => undefined } });
  assert.equal(live.outcome, "malformed");
  assert.equal(live.bound?.reason, "heap_bytes");

  const cadence = heapUntilCollected(false);
  const { input, rows } = await fire(cadence.bounds);
  assert.equal(input?.catalogOutcome, "malformed");
  const unknown = rows.filter((row) => row.step === "plan.reconcile.unknown");
  assert.equal(unknown.length, 1);
  const row = unknown[0]!;
  assert.equal(row.reason, "ops-malformed");
  assert.equal(row.refusal_stage, snapshot.refusalStage);
  assert.equal(typeof row.refusal_stage, "string");
  assert.equal(row.bound_reason, "heap_bytes");
  assert.equal(typeof row.bound_observed, "number");
  assert.equal(row.bound_allowed, 0);
  assert.ok((row.bound_observed as number) > (row.bound_allowed as number));
  assert.equal(cadence.seen.collections, 1);
});

test("W1-T16904 criterion 3: invariant:no-collection-with-room — a read the heap bound has room for never collects and reads as before", async (t) => {
  const { opsApi, fire } = catalogs(t);
  let collections = 0;
  const roomy: OpsCatalogBoundsIo = { heap: () => ROOMY, collect: () => { collections++; }, blobReadAllowance: () => undefined };
  const snapshot = await readOpsCatalogSnapshotAsync({ repository: OPS_REPO }, opsApi, { bounds: roomy });
  assert.equal(snapshot.outcome, "ok");
  assert.deepEqual(snapshot.plan!.tasks.map((task) => task.id), [OPS_ID]);
  const { input, rows } = await fire(roomy);
  assert.equal(input?.catalogOutcome, "ok");
  assert.deepEqual(rows.filter((row) => row.step === "plan.reconcile.unknown"), []);
  assert.equal(collections, 0, "a read with room runs no collection");
});
