/**
 * The state dir keeps one file per ops blob, and a run child opened every one of them: about 2 ms a file on the host, so
 * 12 s of a repair's start and 7 s of a review's. The pack holds the same blobs in one file. Every blob still passes its
 * sha check, and one the pack lacks or holds wrong comes from its own file or from GitHub, as before.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { loadOpsBlobPack, opsBlobPackFile, writeOpsBlobPack } from "#src/lib/ops-blob-pack.js";
import { opsCatalogBlobCacheDir, readOpsCatalogSnapshotAsync, type OpsCatalogApi, type OpsCatalogReadOptions } from "#src/lib/ops-catalog-source.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const REPO = "fixture-private/ops-pack";
const ID = 77;
const sha1 = (bytes: string | Buffer): string => createHash("sha1").update(bytes).digest("hex");
const blobSha = (text: string): string => sha1(Buffer.concat([Buffer.from(`blob ${Buffer.byteLength(text)}\0`), Buffer.from(text)]));
const record = (id: string, title = "café 🐾"): string =>
  `- id: ${id}\n  title: "${title}"\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  files: [src/a.ts]\n`;

/** One private plan on one branch. Each `api()` is a new process's: nothing it verified before is in memory. */
function plan(t: TestContext, texts: string[]) {
  const state = ownedFixtureDir(t, "ops-blob-pack").dir;
  let shards = texts;
  const blobs = (): Map<string, string> => new Map(["[]\n", ...shards].map((text) => [blobSha(text), text]));
  const answer = (path: string): unknown => {
    const at = sha1(shards.join()), entry = (name: string, type: string, sha: string) => ({ path: name, type, mode: type === "tree" ? "040000" : "100644", sha });
    const rest = path.slice(`repos/${REPO}`.length);
    if (rest === "") return { id: ID, full_name: REPO, default_branch: "main" };
    if (rest === "/git/ref/heads/main") return { object: { type: "commit", sha: at } };
    if (rest === `/git/commits/${at}`) return { sha: at, tree: { sha: sha1(`root ${at}`) } };
    const trees: Record<string, unknown[]> = {
      [sha1(`root ${at}`)]: [entry("plan", "tree", sha1(`plan ${at}`))],
      [sha1(`plan ${at}`)]: [entry("tasks.yaml", "blob", blobSha("[]\n")), entry("tasks.d", "tree", sha1(`shards ${at}`))],
      [sha1(`shards ${at}`)]: shards.map((text, i) => entry(`${i}.yaml`, "blob", blobSha(text))),
    };
    const sha = basename(rest);
    if (rest.startsWith("/git/trees/") && trees[sha]) return { sha, truncated: false, tree: trees[sha] };
    const text = blobs().get(sha);
    if (rest.startsWith("/git/blobs/") && text !== undefined) return { sha, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
    throw new Error(`HTTP 404 ${path}`);
  };
  const files = opsCatalogBlobCacheDir(state, ID);
  /** A new process reads the plan; answers what it read from GitHub and which single files it opened. */
  const read = async (opts: OpsCatalogReadOptions = {}) => {
    const asked: string[] = [], opened: string[] = [];
    const api: OpsCatalogApi = async (path) => { asked.push(path); return answer(path); };
    const openSync = fs.openSync;
    const mock = t.mock.method(fs, "openSync", ((path: string, ...rest: [string]) => {
      if (dirname(path) === files && rest[0] === "r") opened.push(basename(path));
      return openSync(path, ...rest);
    }) as typeof fs.openSync);
    try {
      const snapshot = await readOpsCatalogSnapshotAsync({ repository: REPO }, api, { stateDir: state, ...opts });
      const count = (part: string): number => asked.filter((path) => path.includes(part)).length;
      return { snapshot, opened, blobGets: count("/git/blobs/"), trees: count("/git/trees/"), refs: count("/git/ref/"), commits: count("/git/commits/") };
    } finally { mock.mock.restore(); }
  };
  return { state, files, read, pack: opsBlobPackFile(state, ID), move: (next: string[]) => { shards = next; } };
}
const TEXTS = [record("OPS-T1"), record("OPS-T2"), record("OPS-T3")];
/** The first read fetches the blobs and the second opens their files, which writes the pack. */
async function packed(t: TestContext) {
  const ops = plan(t, TEXTS);
  assert.equal((await ops.read()).blobGets, 4);
  assert.equal(fs.existsSync(ops.pack), false, "a read that opened no single file writes no pack");
  assert.equal((await ops.read()).opened.length, 4);
  assert.equal(fs.existsSync(ops.pack), true);
  return ops;
}

test("a process with no ops blob in memory reads them all from one file and answers as before", async (t) => {
  const ops = plan(t, TEXTS);
  await ops.read();
  const single = await ops.read();
  const one = await ops.read();
  assert.deepEqual(one.opened, [], "no single blob file is opened");
  assert.equal(one.blobGets, 0);
  assert.equal(one.snapshot.outcome, "ok");
  assert.deepEqual(one.snapshot.plan, single.snapshot.plan);
  assert.equal(one.snapshot.plan?.byId.get("OPS-T1")?.title, "café 🐾");
  assert.equal(one.snapshot.identityDigest, single.snapshot.identityDigest);
  assert.deepEqual(one.snapshot.counts, single.snapshot.counts);
  assert.deepEqual([one.refs, one.commits, one.trees], [2, 1, 3], "every ref, commit and tree read still reaches GitHub");
  assert.equal(fs.statSync(ops.pack).mode & 0o777, 0o600);
});

test("a blob whose packed bytes do not hash to its sha never answers", async (t) => {
  const ops = await packed(t);
  const bytes = fs.readFileSync(ops.pack);
  bytes.write("OPS-T9", bytes.indexOf("OPS-T2"));
  fs.writeFileSync(ops.pack, bytes);
  const after = await ops.read();
  assert.deepEqual(after.opened, [blobSha(TEXTS[1]!)], "its own file answers in its place");
  assert.deepEqual([...after.snapshot.plan!.byId.keys()].sort(), ["OPS-T1", "OPS-T2", "OPS-T3"]);
});

test("a changed record is the only one read outside the pack", async (t) => {
  const ops = await packed(t);
  const changed = record("OPS-T2", "changed");
  ops.move([TEXTS[0]!, changed, TEXTS[2]!]);
  const after = await ops.read();
  assert.equal(after.blobGets, 1);
  assert.deepEqual(after.opened, [blobSha(changed)], "looked for once before GitHub is asked");
  assert.equal(after.snapshot.plan?.byId.get("OPS-T2")?.title, "changed");
});

test("the pack is written again only when the single files cost more than loading it did", async (t) => {
  const ops = await packed(t);
  const changed = record("OPS-T2", "changed");
  ops.move([TEXTS[0]!, changed, TEXTS[2]!]);
  await ops.read();
  const holds = async (): Promise<boolean | undefined> => (await loadOpsBlobPack(ops.pack, Infinity))?.has(blobSha(changed));
  const clock = t.mock.method(performance, "now", () => 0);
  await ops.read();
  clock.mock.restore();
  assert.equal(await holds(), false, "single files that cost no more than the load leave the pack alone");
  // Each reading is ten times the last, so the later span, the single file's, is the longer one.
  let reading = 1;
  const slowing = t.mock.method(performance, "now", () => reading *= 10);
  await ops.read();
  slowing.mock.restore();
  assert.equal(await holds(), true);
});

test("a damaged or oversized pack is no pack, and a pack that cannot be written changes no answer", async (t) => {
  const ops = await packed(t);
  assert.equal(await loadOpsBlobPack(ops.pack, 10), undefined, "a pack past the bound is never loaded");
  assert.equal(await loadOpsBlobPack(ops.files, Infinity), undefined, "a directory is no pack");
  fs.writeFileSync(ops.pack, "not a pack");
  assert.equal((await ops.read()).opened.length, 4);
  assert.deepEqual((await ops.read()).opened, [], "the damaged pack was replaced");
  fs.rmSync(dirname(ops.pack), { recursive: true });
  fs.writeFileSync(dirname(ops.pack), "a file where the directory belongs");
  assert.equal((await ops.read()).snapshot.outcome, "ok");
});

test("a blobs-only read uses the pack and never writes it", async (t) => {
  const ops = plan(t, TEXTS);
  await ops.read();
  assert.equal((await ops.read({ blobsOnly: true })).opened.length, 4);
  assert.equal(fs.existsSync(ops.pack), false);
  await ops.read();
  assert.deepEqual((await ops.read({ blobsOnly: true })).opened, []);
});

test("a packed blob needs no GitHub read, so it is not charged to the read budget", async (t) => {
  const ops = await packed(t);
  fs.rmSync(ops.files, { recursive: true });
  const after = await ops.read({ bounds: { blobReadAllowance: () => 0 } });
  assert.equal(after.snapshot.outcome, "ok");
  assert.equal(after.blobGets, 0);
});

test("a write clears what a process killed while writing left behind, and leaves a running one's file", async (t) => {
  const pack = opsBlobPackFile(ownedFixtureDir(t, "ops-blob-pack").dir, ID);
  await writeOpsBlobPack(pack, new Map());
  const [left, running] = [`${pack}.tmp-1-a`, `${pack}.tmp-2-b`];
  for (const path of [left, running]) fs.writeFileSync(path, "part");
  fs.utimesSync(left, 1, 1);
  await writeOpsBlobPack(pack, new Map([[blobSha("x"), { text: "x" }]]));
  assert.deepEqual([left, running].map((path) => fs.existsSync(path)), [false, true]);
  assert.equal((await loadOpsBlobPack(pack, Infinity))?.bytesOf(blobSha("x"))?.toString(), "x");
});
