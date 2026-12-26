/**
 * W1-T17769: a refresh ask reads the whole ops catalog to find one record. The read took one event-loop turn per record,
 * so on a busy daemon its time was the catalog's size times the length of a turn, and 24 asks at once made 24 reads.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { readOpsCatalogSnapshotAsync, type OpsCatalogApi, type OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";

const REPO = "fixture-private/ops-catalog-shares";
const REF = `repos/${REPO}/git/ref/heads/main`;
const SHARDS = 1_000;
const ASKS = 24;
const sha1 = (text: string | Buffer): string => createHash("sha1").update(text).digest("hex");
const taskYaml = (id: string): string =>
  `- id: ${id}\n  title: "${id} title"\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  files: [src/a.ts]\n`;

interface Remote { api: OpsCatalogApi; gets: string[]; beforeGet: (path: string, nth: number) => Promise<void> | void }

/** An ops repository of `shards` records behind one api. `beforeGet` sees each path and how often it was asked for. */
function remote(shards: number): Remote {
  const repo = `repos/${REPO}`;
  const objects = new Map<string, unknown>();
  const put = (text: string): string => {
    const bytes = Buffer.from(text);
    const sha = sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
    objects.set(`${repo}/git/blobs/${sha}`, { sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") });
    return sha;
  };
  const tree = (name: string, entries: Array<{ path: string; type: string; mode: string; sha: string }>): string => {
    const sha = sha1(`tree ${name}`);
    objects.set(`${repo}/git/trees/${sha}`, { sha, truncated: false, tree: entries });
    return sha;
  };
  const records = Array.from({ length: shards }, (_, i) => ({
    path: `s${String(i).padStart(4, "0")}.yaml`, type: "blob", mode: "100644", sha: put(taskYaml(`OPS-T${i + 2}`)),
  }));
  const plan = tree("plan", [
    { path: "tasks.yaml", type: "blob", mode: "100644", sha: put(taskYaml("OPS-T1")) },
    { path: "tasks.d", type: "tree", mode: "040000", sha: tree("tasks.d", records) },
  ]);
  const root = tree("root", [{ path: "plan", type: "tree", mode: "040000", sha: plan }]);
  const commit = sha1("commit 1");
  objects.set(`${repo}/git/commits/${commit}`, { sha: commit, tree: { sha: root } });
  objects.set(repo, { id: 17769, full_name: REPO, default_branch: "main" });
  objects.set(REF, { object: { type: "commit", sha: commit } });
  const gets: string[] = [];
  const self: Remote = {
    gets,
    beforeGet: () => {},
    api: async (path) => {
      gets.push(path);
      await self.beforeGet(path, gets.filter((p) => p === path).length);
      if (!objects.has(path)) throw new Error(`HTTP 404 unexpected GET ${path}`);
      return objects.get(path);
    },
  };
  return self;
}

const read = (from: Remote): Promise<OpsCatalogSnapshot> => readOpsCatalogSnapshotAsync({ repository: REPO }, from.api);

test("W1-T17769 criterion 1: a cached catalog read takes far fewer event-loop turns than it has records", async () => {
  const from = remote(SHARDS);
  assert.equal((await read(from)).outcome, "ok");
  const fetched = from.gets.length;
  let turns = 0;
  let reading = true;
  const count = (): void => { turns++; if (reading) setImmediate(count); };
  setImmediate(count);
  const cached = await read(from);
  reading = false;
  assert.equal(cached.plan?.tasks.length, SHARDS + 1);
  assert.ok(from.gets.length - fetched < 10, "positive control: the second read answered every record from memory");
  assert.ok(turns > 1, "the read still gives the event loop turns");
  assert.ok(turns < SHARDS / 2, `${turns} turns for ${SHARDS} records`);
});

test("W1-T17769 criterion 2: catalog reads that overlap share one read of GitHub", async () => {
  const alone = remote(3);
  const single = await read(alone);
  const from = remote(3);
  const all = await Promise.all(Array.from({ length: ASKS }, () => read(from)));
  assert.equal(single.outcome, "ok");
  assert.deepEqual(from.gets, alone.gets, `${ASKS} overlapping reads ask GitHub what one read asks`);
  for (const snapshot of all) assert.deepEqual(snapshot.plan, single.plan);
});

test("W1-T17769 criterion 3: invariant:confirmed-after-asking — a caller that asks during the closing ref read gets its own read", async () => {
  const from = remote(3);
  let late: Promise<OpsCatalogSnapshot> | undefined;
  from.beforeGet = (path, nth) => { if (path === REF && nth === 2) late = read(from); };
  const early = await read(from);
  assert.ok(late, "positive control: the late caller asked while the first read was closing");
  assert.equal((await late).outcome, "ok");
  assert.equal(early.outcome, "ok");
  assert.equal(from.gets.filter((path) => path === REF).length, 4, "the late caller read the ref twice itself");
});

test("W1-T17769 criterion 4: invariant:failure-reaches-every-caller — each sharing caller sees the failure, and the next read starts afresh", async () => {
  const from = remote(3);
  from.beforeGet = (path) => { if (path === REF) throw new Error("HTTP 502 bad gateway"); };
  const failed = await Promise.all(Array.from({ length: ASKS }, () => read(from)));
  for (const snapshot of failed) {
    assert.notEqual(snapshot.outcome, "ok");
    assert.equal(snapshot.plan, undefined);
  }
  from.beforeGet = () => {};
  assert.equal((await read(from)).outcome, "ok", "a failed read is not kept for the next caller");
});
