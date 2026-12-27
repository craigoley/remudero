import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  OPS_SNAPSHOT_HEAP_BYTES_PER_CATALOG_BYTE, opsCatalogBlobCacheDir, opsCatalogHeapByteBound,
  opsCatalogLastGoodFile, readLastGoodOpsCatalogSnapshot, readOpsCatalogSnapshotAsync, type OpsCatalogApi,
} from "#src/lib/ops-catalog-source.js";

const target = { repository: "fixture/last-good-budget" };
const repositoryId = 18181;
const hash = (text: string) => createHash("sha1").update(text).digest("hex");
const blobSha = (bytes: Uint8Array) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const yaml = (id: string) => Buffer.from(`- id: ${id}\n  title: cached task\n  repo: remudero\n  type: implement\n  verify: auto\n  files: [src/a.ts]\n# ${"x".repeat(2048)}\n`);
const monolith = yaml("CACHE-A"), shard = yaml("CACHE-B");
const catalogBytes = monolith.length + shard.length;
const heapFor = (bytes: number) => ({ used_heap_size: 0,
  heap_size_limit: Math.ceil(bytes * OPS_SNAPSHOT_HEAP_BYTES_PER_CATALOG_BYTE / 0.75) });
const boundsFor = (bytes: number) => ({ heap: () => heapFor(bytes), collect: () => {}, blobReadAllowance: () => 2 });

function remote() {
  const commit = hash("commit"), root = hash("root"), plan = hash("plan"), shards = hash("shards");
  const entry = (path: string, sha: string, type = "blob") => ({ path, sha, type, mode: type === "tree" ? "040000" : "100644" });
  const blobs = new Map([[blobSha(monolith), monolith], [blobSha(shard), shard]]);
  const calls: string[] = [];
  const api: OpsCatalogApi = async path => {
    calls.push(path);
    const tail = path.slice(`repos/${target.repository}`.length);
    if (tail === "") return { id: repositoryId, full_name: target.repository, default_branch: "main" };
    if (tail === "/git/ref/heads/main") return { object: { type: "commit", sha: commit } };
    if (tail === `/git/commits/${commit}`) return { sha: commit, tree: { sha: root } };
    if (tail === `/git/trees/${root}`) return { sha: root, truncated: false, tree: [entry("plan", plan, "tree")] };
    if (tail === `/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [
      entry("tasks.yaml", blobSha(monolith)), entry("tasks.d", shards, "tree"),
    ] };
    if (tail === `/git/trees/${shards}`) return { sha: shards, truncated: false, tree: [entry("b.yaml", blobSha(shard))] };
    const sha = tail.slice("/git/blobs/".length), bytes = blobs.get(sha);
    assert.ok(tail.startsWith("/git/blobs/") && bytes, `unexpected GET ${path}`);
    return { sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") };
  };
  return { api, calls };
}

async function accepted(t: TestContext) {
  const stateDir = fs.mkdtempSync(join(tmpdir(), "rmd-last-good-budget-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const upstream = remote();
  const live = await readOpsCatalogSnapshotAsync(target, upstream.api, { stateDir, bounds: boundsFor(100_000) });
  assert.equal(live.outcome, "ok", "the production reader writes the binding and verified blob files");
  const recordFile = opsCatalogLastGoodFile(stateDir, target.repository);
  const blobFile = join(opsCatalogBlobCacheDir(stateDir, repositoryId), blobSha(shard));
  const calls: string[] = [];
  const offline: OpsCatalogApi = async path => { calls.push(path); throw new Error("offline"); };
  const read = (bytes = 100_000) => readLastGoodOpsCatalogSnapshot(target, offline, { stateDir, bounds: boundsFor(bytes) });
  const good = await read();
  assert.equal(good.outcome, "ok");
  assert.deepEqual(good.plan?.tasks.map(task => task.id), ["CACHE-A", "CACHE-B"]);
  return { stateDir, recordFile, blobFile, calls, read };
}

test("W1-T18181 criterion 1: invalid last-good cache files are not trusted as a successful snapshot", async t => {
  const cases: Array<{ name: string; reason: string; damage: (fx: Awaited<ReturnType<typeof accepted>>, t: TestContext) => void }> = [
    { name: "invalid UTF-8 record", reason: "record_malformed", damage: fx => {
      const bytes = fs.readFileSync(fx.recordFile);
      const index = bytes.indexOf(Buffer.from("refs/heads/main"));
      assert.ok(index >= 0);
      bytes[index + "refs/heads/mai".length] = 0xff;
      fs.writeFileSync(fx.recordFile, bytes);
    } },
    { name: "invalid JSON record", reason: "record_malformed", damage: fx => fs.writeFileSync(fx.recordFile, "{broken") },
    { name: "invalid binding", reason: "record_malformed", damage: fx => {
      const record = JSON.parse(fs.readFileSync(fx.recordFile, "utf8"));
      record.binding.tasksYamlBlob = "not a sha";
      fs.writeFileSync(fx.recordFile, JSON.stringify(record));
    } },
    { name: "record directory", reason: "record_malformed", damage: fx => { fs.rmSync(fx.recordFile); fs.mkdirSync(fx.recordFile); } },
    { name: "record symlink", reason: "no_record", damage: fx => {
      fs.renameSync(fx.recordFile, `${fx.recordFile}.real`);
      fs.symlinkSync(`${fx.recordFile}.real`, fx.recordFile);
    } },
    ...(["record", "blob"] as const).map(kind => ({
      name: `${kind} grows after its size check`, reason: kind === "record" ? "record_malformed" : "blob_missing",
      damage: (fx: Awaited<ReturnType<typeof accepted>>, t: TestContext) => {
        const file = kind === "record" ? fx.recordFile : fx.blobFile;
        const inode = fs.statSync(file).ino, fstat = fs.fstatSync;
        t.mock.method(fs, "fstatSync", (fd: number) => {
          const stat = fstat(fd);
          if (stat.ino === inode) fs.appendFileSync(file, " ".repeat(100_001));
          return stat;
        });
      },
    })),
    { name: "missing blob", reason: "blob_missing", damage: fx => fs.rmSync(fx.blobFile) },
    { name: "blob directory", reason: "blob_missing", damage: fx => { fs.rmSync(fx.blobFile); fs.mkdirSync(fx.blobFile); } },
    { name: "blob hash mismatch", reason: "blob_missing", damage: fx => fs.writeFileSync(fx.blobFile, "[]\n") },
    { name: "invalid UTF-8 blob with matching hash", reason: "blob_missing", damage: fx => {
      const bytes = Buffer.from([0xff]), sha = blobSha(bytes);
      fs.writeFileSync(join(opsCatalogBlobCacheDir(fx.stateDir, repositoryId), sha), bytes);
      const record = JSON.parse(fs.readFileSync(fx.recordFile, "utf8"));
      record.binding.shardBlobs["b.yaml"] = sha;
      fs.writeFileSync(fx.recordFile, JSON.stringify(record));
    } },
  ];
  for (const scenario of cases) await t.test(scenario.name, async t => {
    const fx = await accepted(t);
    scenario.damage(fx, t);
    assert.deepEqual(await fx.read(), { outcome: "none", reason: scenario.reason });
    assert.deepEqual(fx.calls, [], "unverified cache bytes never trigger a network reconstruction");
  });
});

test("W1-T18181 criterion 2: aggregate last-good files exceed the heap bound while live admission remains cumulative", async t => {
  const fx = await accepted(t);
  const recordBytes = fs.statSync(fx.recordFile).size;
  const totalBytes = recordBytes + catalogBytes;
  const tightBytes = Math.max(recordBytes, monolith.length, shard.length) + 1;
  assert.equal(opsCatalogHeapByteBound(heapFor(totalBytes)), totalBytes);
  assert.ok(tightBytes < catalogBytes);
  for (const size of [recordBytes, monolith.length, shard.length]) assert.ok(size < tightBytes, "each file fits individually");
  for (const budget of [tightBytes, catalogBytes, totalBytes - 1]) {
    assert.equal(opsCatalogHeapByteBound(heapFor(budget)), budget);
    assert.deepEqual(await fx.read(budget), { outcome: "none", reason: "blob_missing" }, "record and blobs share the allowance");
  }
  assert.equal(fs.statSync(fx.blobFile).size, shard.length, "a valid file refused for size is retained");
  const exact = await fx.read(totalBytes);
  assert.equal(exact.outcome, "ok");
  assert.deepEqual(exact.counts, { shards: 1, bytes: catalogBytes }, "snapshot counts still describe YAML bytes only");
  assert.deepEqual(exact.plan?.tasks.map(task => task.id), ["CACHE-A", "CACHE-B"]);
  assert.deepEqual(fx.calls, []);

  for (const source of ["fetched", "memory", "disk"] as const) {
    const upstream = remote();
    const opts = { ...(source === "disk" ? { stateDir: fx.stateDir } : {}), bounds: boundsFor(catalogBytes) };
    assert.equal((await readOpsCatalogSnapshotAsync(target, upstream.api, opts)).outcome, "ok", `${source}: live reads charge only catalog bytes`);
    const reader = source === "memory" ? upstream : remote();
    const before = reader.calls.length;
    const refused = await readOpsCatalogSnapshotAsync(target, reader.api, { ...opts, bounds: boundsFor(catalogBytes - 1) });
    assert.equal(refused.outcome, "malformed");
    assert.deepEqual(refused.bound, { reason: "heap_bytes", observed: catalogBytes, allowed: catalogBytes - 1 }, `${source}: live admission sums the blobs`);
    assert.equal(refused.counts.bytes, catalogBytes);
    assert.equal(reader.calls.slice(before).filter(path => path.includes("/git/blobs/")).length, source === "fetched" ? 2 : 0);
  }
});
