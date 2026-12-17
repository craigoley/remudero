import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { productionStuckStatePorts, type HeldItem } from "#src/lib/stuck-state-gardener.js";
import { withTempDir } from "#src/lib/tmp.js";

// W1-T17222: OBSERVED 2026-12-17 on the fleet host: a stuck-state pass that probed the ops catalog ran for 89 to 94
// minutes on about 55 CPU-seconds, fetching every ops record from GitHub, and the other gardens waited behind it.

const REPO = "fixture-private/ops-stuck-state";
const sha = (kind: string, text: string) => createHash("sha1").update(`${kind} ${Buffer.byteLength(text)}\0${text}`).digest("hex");
const record = (id: string) =>
  `- id: ${id}\n  title: "${id} title"\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  files: [src/a.ts]\n`;

/** One ops repository at one commit. `api` is a function of its own per pass, as a fresh garden child makes it. */
function upstream(shards: Record<string, string>) {
  const blobs = new Map<string, string>(), trees = new Map<string, unknown>();
  const blob = (path: string, text: string) => { const id = sha("blob", text); blobs.set(id, text); return { path, type: "blob", mode: "100644", sha: id }; };
  const tree = (entries: Array<{ path: string; type: string; mode: string; sha: string }>) => {
    const id = sha("tree", JSON.stringify(entries));
    trees.set(id, { sha: id, truncated: false, tree: entries });
    return id;
  };
  const records = tree(Object.entries(shards).map(([path, text]) => blob(path, text)));
  const plan = tree([blob("tasks.yaml", record("OPS-T1")), { path: "tasks.d", type: "tree", mode: "040000", sha: records }]);
  const root = tree([{ path: "plan", type: "tree", mode: "040000", sha: plan }]);
  const head = sha("commit", root), base = `repos/${REPO}`;
  return (down = false) => {
    let fetched = 0;
    const api: OpsCatalogApi = async (path) => {
      if (down) throw new Error("HTTP 503 upstream is down");
      if (path === base) return { id: 4242, full_name: REPO, default_branch: "main" };
      if (path === `${base}/git/ref/heads/main`) return { object: { type: "commit", sha: head } };
      if (path === `${base}/git/commits/${head}`) return { sha: head, tree: { sha: root } };
      const id = path.slice(path.lastIndexOf("/") + 1), text = blobs.get(id);
      if (trees.has(id)) return trees.get(id);
      assert.ok(text !== undefined, `unexpected GET ${path}`);
      fetched += 1;
      return { sha: id, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
    };
    return { api, fetched: () => fetched };
  };
}

const ITEM: HeldItem = { key: "k", className: "fix-dispatch-catalog-unreadable", subject: "PR 7", signature: "ops-unreadable", openedAt: 0, prNumber: 7 };

/** One garden pass's probe of a held item, in a fresh child: a new api and nothing held in memory. */
async function probe(stateDir: string, { api, fetched }: { api: OpsCatalogApi; fetched: () => number }) {
  const ports = productionStuckStatePorts({ stateDir, api, publicRoot: stateDir, gardenNames: [], log: () => {}, escalate: () => null,
    publicMainCommit: () => undefined, destinationRead: async () => undefined, approve: async () => 0 });
  return { result: await ports.probe(ITEM), fetched: fetched() };
}

const named = (body: (stateDir: string) => Promise<void>) => withTempDir("stuck-state-ops", async (stateDir) => {
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: REPO, kinds: [] }));
  await body(stateDir);
});

test("a second stuck-state pass fetches no ops record it has stored", () => named(async (stateDir) => {
  const shards = { "a.yaml": record("OPS-T2"), "b.yaml": record("OPS-T3") };
  assert.deepEqual(await probe(stateDir, upstream(shards)()), { result: { present: false }, fetched: 3 });
  assert.deepEqual(await probe(stateDir, upstream(shards)()), { result: { present: false }, fetched: 0 });
}));

test("a stuck-state pass fetches only the ops record that changed since the last one", () => named(async (stateDir) => {
  await probe(stateDir, upstream({ "a.yaml": record("OPS-T2"), "b.yaml": record("OPS-T3") })());
  const moved = upstream({ "a.yaml": record("OPS-T2"), "b.yaml": record("OPS-T4") });
  assert.deepEqual(await probe(stateDir, moved()), { result: { present: false }, fetched: 1 });
}));

test("a stuck-state probe still reads an unreadable ops catalog as present when its records are stored", () => named(async (stateDir) => {
  const catalog = upstream({ "a.yaml": record("OPS-T2") });
  assert.deepEqual((await probe(stateDir, catalog())).result, { present: false });
  assert.deepEqual((await probe(stateDir, catalog(true))).result, { present: true, reason: "ops-unreadable" });
}));
