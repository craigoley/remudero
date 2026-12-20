import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { createInstallationBudget } from "#src/lib/github-installation-budget.js";
import { configureGithubInstallationBudget } from "#src/lib/github-transport.js";
import {
  opsCatalogHeapByteBound, readOpsCatalogSnapshotAsync, type OpsCatalogApi,
} from "#src/lib/ops-catalog-source.js";

const repository = "fixture/derived-bounds";
const target = { repository };
const mono = "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  verify: auto\n  files: [src/a.ts]\n  rationale: r\n";
const roomy = () => ({ used_heap_size: 0, heap_size_limit: 2 ** 32 });

function remote(monolith = mono, shards = 2, extras = 0) {
  const hash = (text: string) => createHash("sha1").update(text).digest("hex");
  const texts = [monolith, "[]\n"];
  const blobs = new Map(texts.map((text) => [hash(`blob ${Buffer.byteLength(text)}\0${text}`), text]));
  const [monoSha, emptySha] = [...blobs.keys()] as [string, string];
  const commit = hash("commit"), root = hash("root"), plan = hash("plan"), dir = hash("dir");
  const entry = (path: string, sha: string, type = "blob") => ({ path, sha, type, mode: type === "tree" ? "040000" : "100644" });
  let gets = 0;
  const api: OpsCatalogApi = async (path) => {
    const tail = path.slice(`repos/${repository}`.length);
    if (tail === "") return { id: 712, full_name: repository, default_branch: "main" };
    if (tail === "/git/ref/heads/main") return { object: { type: "commit", sha: commit } };
    if (tail === `/git/commits/${commit}`) return { sha: commit, tree: { sha: root } };
    if (tail === `/git/trees/${root}`) return { sha: root, truncated: false, tree: [
      entry("plan", plan, "tree"), ...Array.from({ length: extras }, (_, i) => entry(`note-${i}`, emptySha)),
    ] };
    if (tail === `/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [
      entry("tasks.yaml", monoSha), entry("tasks.d", dir, "tree"),
    ] };
    if (tail === `/git/trees/${dir}`) return { sha: dir, truncated: false,
      tree: Array.from({ length: shards }, (_, i) => entry(`empty-${i}.yaml`, emptySha)) };
    const sha = tail.slice("/git/blobs/".length);
    if (tail.startsWith("/git/blobs/") && blobs.has(sha)) {
      gets++;
      const text = blobs.get(sha)!;
      return { sha, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
    }
    return assert.fail(`unexpected GET ${path}`);
  };
  return { api, gets: () => gets };
}

test("ops-catalog-source derives heap and blob-read-budget bounds correctly", async (t) => {
  // Independent arithmetic: 75% exit threshold and 3.88 retained + 10.38 peak heap bytes per catalog byte.
  assert.equal(opsCatalogHeapByteBound({ used_heap_size: 1_000, heap_size_limit: 20_000 }), Math.floor(14_000 / 14.26));
  for (const used of [15_000, 16_000, Infinity, NaN]) {
    assert.equal(opsCatalogHeapByteBound({ used_heap_size: used, heap_size_limit: 20_000 }), 0);
  }

  // Exercise the reader's default allowance producer, not an injected blobReadAllowance.
  const clock = fixedClock(0);
  const budget = createInstallationBudget({ consumers: 3, clock, writeReserveFraction: 0.1 });
  configureGithubInstallationBudget(budget);
  t.after(() => configureGithubInstallationBudget(undefined));
  const record = (remaining: number) => budget.record({ remaining, limit: 100, reset: 3_600, resource: "core" });
  record(15); // floor((15 - ceil(100 * .1)) / 3) = 1
  assert.equal(budget.allowance(), 1);
  const cold = remote();
  const short = await readOpsCatalogSnapshotAsync(target, cold.api, { bounds: { heap: roomy } });
  assert.equal(short.outcome, "unreadable");
  assert.deepEqual(short.bound, { reason: "blob_read_budget", observed: 2, allowed: 1 });
  assert.equal(cold.gets(), 0);

  // GitHub trees can name the same blob at multiple paths, e.g. empty YAML shards.
  record(16);
  assert.equal(budget.allowance(), 2);
  const admitted = await readOpsCatalogSnapshotAsync(target, cold.api, { bounds: { heap: roomy } });
  assert.equal(admitted.outcome, "ok");
  assert.equal(cold.gets(), 2, "one GET per distinct blob, not per shard path");
  assert.equal(admitted.counts.bytes, Buffer.byteLength(mono) + 6, "heap accounting still counts every shard");
  record(10);
  assert.equal(budget.allowance(), 0);
  assert.equal((await readOpsCatalogSnapshotAsync(target, cold.api, { bounds: { heap: roomy } })).outcome, "ok");
  assert.equal(cold.gets(), 2, "a warm read needs no blob budget");

  const tight = await readOpsCatalogSnapshotAsync(target, cold.api, { bounds: {
    heap: () => ({ used_heap_size: 1, heap_size_limit: 1 }), collect: () => {},
  } });
  assert.equal(tight.outcome, "malformed");
  assert.deepEqual(tight.bound, { reason: "heap_bytes", observed: Buffer.byteLength(mono), allowed: 0 });
});

test("removal of fixed constants does not affect functionality", async () => {
  // Cross the former 500-shard, 256 KiB/blob and 10,000-tree-entry ceilings together.
  const large = `# ${"x".repeat(256 * 1024)}\n${mono}`;
  const catalog = remote(large, 501, 10_001);
  const snapshot = await readOpsCatalogSnapshotAsync(target, catalog.api, {
    bounds: { heap: roomy, blobReadAllowance: () => 2 },
  });
  assert.equal(snapshot.outcome, "ok");
  assert.equal(snapshot.bound, undefined);
  assert.deepEqual(snapshot.plan?.tasks.map((task) => task.id), ["A"]);
  assert.equal(snapshot.counts.shards, 501);
  assert.equal(snapshot.counts.treeEntries, 10_001 + 1 + 2 + 501);
  assert.equal(snapshot.counts.bytes, Buffer.byteLength(large) + 501 * 3);
  assert.equal(Object.keys(snapshot.binding!.shardBlobs).length, 501);
  assert.equal(catalog.gets(), 2);
});
