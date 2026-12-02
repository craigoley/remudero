import assert from "node:assert/strict";
import { test } from "node:test";
import { mergePlanBlobs, PlanBlobCache } from "#src/lib/plan.js";
import { createPlanRevisionStore } from "#src/lib/plan-revision-store.js";

// W1-T15662: MEASURED 2026-12-02 01:55Z-02:16Z on the Azure host, serve's main thread stalled 11 to 17 s inside the
// ops catalog read: mergePlanBlobs 14.0 s of 14.4 s inclusive, parseTasksFromYaml 11.9 s. A strict revision store
// parsed every blob of every new revision; only the non-strict store reused an unchanged blob's parse. A new revision
// now parses only the blobs it changed, and the whole merge is still checked.

const task = (id: string, deps: string[] = []) =>
  `- id: ${id}\n  title: t\n  repo: remudero\n  type: implement\n  priority: 0\n  depends_on: ${JSON.stringify(deps)}\n`;
const revision = (key: string) => ({ key, commit: key.padEnd(40, "0"), repoDir: "", relPath: "" });
const blobsOf = (shards: Record<string, string>) => [{ label: "tasks.yaml", text: "[]\n" },
  ...Object.entries(shards).map(([name, text]) => ({ label: `tasks.d/${name}`, text }))];

test("W1-T15662 criterion 1: a strict revision parses only the blobs it changed", () => {
  const cache = new PlanBlobCache();
  const opts = { dependencyMode: "preserve-external" as const, cache };
  mergePlanBlobs(blobsOf({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2"), "c.yaml": task("OPS-T3") }), { logLevel: "error" }, opts);
  assert.equal(cache.parsedBlobs, 4, "the first merge parses every blob");
  mergePlanBlobs(blobsOf({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2", ["OPS-T1"]), "c.yaml": task("OPS-T3") }), { logLevel: "error" }, opts);
  assert.deepEqual([cache.parsedBlobs, cache.reusedBlobs], [1, 3], "the next merge parses the one changed blob and reuses three");

  const store = createPlanRevisionStore({ strict: true, yamlLogLevel: "error", dependencyMode: "preserve-external" });
  const first = store.adopt(revision("r1"), blobsOf({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2") })).plan;
  const second = store.adopt(revision("r2"), blobsOf({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2", ["PUBLIC-T9"]) })).plan;
  assert.equal(second.byId.get("OPS-T1"), first.byId.get("OPS-T1"), "an unchanged blob's task is the one already parsed, not a new parse");
  assert.notEqual(second.byId.get("OPS-T2"), first.byId.get("OPS-T2"), "the changed blob is parsed again");
  assert.deepEqual(second.byId.get("OPS-T2")!.depends_on, ["PUBLIC-T9"], "the store's dependency mode still applies to a fresh parse");
});

test("W1-T15662 criterion 2: a revision that reuses parses is still checked over the whole merge", () => {
  const store = createPlanRevisionStore({ strict: true, yamlLogLevel: "error" });
  store.adopt(revision("ok"), blobsOf({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2", ["OPS-T1"]) }));
  assert.throws(() => store.adopt(revision("dup"), blobsOf({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2", ["OPS-T1"]), "c.yaml": task("OPS-T1") })),
    /duplicate task id 'OPS-T1'/, "a new blob repeating a cached blob's id is a duplicate");
  assert.throws(() => store.adopt(revision("gone"), blobsOf({ "b.yaml": task("OPS-T2", ["OPS-T1"]) })),
    /depends_on unknown task 'OPS-T1'/, "a cached blob naming a dependency the revision no longer holds is refused");
  const bad = blobsOf({ "a.yaml": task("OPS-T1"), "x.yaml": "- id: [unclosed\n" });
  assert.throws(() => store.adopt(revision("bad1"), bad), /not valid YAML/, "a blob that does not parse is refused");
  assert.throws(() => store.adopt(revision("bad2"), bad), /not valid YAML/, "and refused again when its failed parse is reused");

  const cache = new PlanBlobCache();
  const merge = (shards: Record<string, string>) => mergePlanBlobs(blobsOf(shards), { logLevel: "error" }, { cache });
  merge({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2", ["OPS-T1"]) });
  assert.throws(() => merge({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2", ["OPS-T1"]), "c.yaml": task("OPS-T1") }), /duplicate task id 'OPS-T1'/);
  assert.deepEqual([cache.parsedBlobs, cache.reusedBlobs], [1, 3], "the duplicate is refused in a merge that reused the three unchanged parses");
  assert.throws(() => merge({ "b.yaml": task("OPS-T2", ["OPS-T1"]) }), /depends_on unknown task 'OPS-T1'/);
  assert.deepEqual([cache.parsedBlobs, cache.reusedBlobs], [0, 2], "the dangling dependency is refused in a merge that parsed nothing");
});

test("W1-T15662 criterion 3: a merge that read every blob keeps only that revision's paths", () => {
  const cache = new PlanBlobCache();
  mergePlanBlobs(blobsOf({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T2") }), {}, { cache });
  mergePlanBlobs(blobsOf({ "a.yaml": task("OPS-T1") }), {}, { cache });
  assert.deepEqual([...cache.entries.keys()].sort(), ["tasks.d/a.yaml", "tasks.yaml"], "a removed shard's parse is dropped");
  assert.throws(() => mergePlanBlobs(blobsOf({ "a.yaml": task("OPS-T1"), "b.yaml": task("OPS-T1"), "c.yaml": task("OPS-T3") }), {}, { cache }), /duplicate/);
  assert.ok(cache.entries.has("tasks.d/a.yaml"), "a merge stopped early keeps the parses it had");
});
