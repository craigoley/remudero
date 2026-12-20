import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import v8 from "node:v8";

import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import {
  OPS_CATALOG_MAX_OFFER_BYTES, OPS_SNAPSHOT_HEAP_BYTES_PER_CATALOG_BYTE,
  acceptOfferedOpsCatalogBlobs, keptOpsCatalogBlobsForChild, opsCatalogHeapByteBound, readOpsCatalogSnapshotAsync,
} from "#src/lib/ops-catalog-source.js";
import {
  RUN_CHILD_OPS_BLOBS_UNSENT_STEP, RUN_CHILD_STDERR_FILE, RUN_CHILD_STDERR_MAX_BYTES,
  boundStderrLog, spawnRunChild, type SpawnRunChildPorts,
} from "#src/lib/run-child.js";
import { readSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TASK = "OPS-T15145";
const REPOSITORY = "ceiling-test/ops";
const SHA = "b".repeat(40);
const HASH = "a".repeat(64);
const PROBE: RunChildProbe = {
  process: () => ({ state: "alive", start: "proc:1" }), generation: () => ({ containerId: "c", initStart: "i" }),
};
const CATALOG = `- id: ${TASK}\n  title: offered café\n  repo: remudero\n  type: implement\n  verify: auto\n  files: [src/a.ts]\n  rationale: r\n`;

async function holdCatalog(text = CATALOG, shards: string[] = []): Promise<void> {
  const texts = [text, ...shards];
  const blobs = texts.map((body) => createHash("sha1").update(`blob ${Buffer.byteLength(body)}\0${body}`).digest("hex"));
  const treeShas = ["root", "plan", "shards"].map((label) => createHash("sha1").update(label + blobs.join("")).digest("hex"));
  const commit = createHash("sha1").update(treeShas.join("")).digest("hex");
  const repo = `repos/${REPOSITORY}`;
  const tree = (path: string, type: string, sha: string) => ({ path, type, sha, mode: type === "tree" ? "040000" : "100644" });
  const routes = [
    ...texts.map((body, i) => ({ when: `${repo}/git/blobs/${blobs[i]}`, stdout: JSON.stringify({ sha: blobs[i], encoding: "base64", size: Buffer.byteLength(body), content: Buffer.from(body).toString("base64") }) })),
    { when: `${repo}/git/trees/${treeShas[0]}`, stdout: JSON.stringify({ sha: treeShas[0], truncated: false, tree: [tree("plan", "tree", treeShas[1]!)] }) },
    { when: `${repo}/git/trees/${treeShas[1]}`, stdout: JSON.stringify({ sha: treeShas[1], truncated: false, tree: [tree("tasks.yaml", "blob", blobs[0]!), tree("tasks.d", "tree", treeShas[2]!)] }) },
    { when: `${repo}/git/trees/${treeShas[2]}`, stdout: JSON.stringify({ sha: treeShas[2], truncated: false, tree: shards.map((_, i) => tree(`${i}.yaml`, "blob", blobs[i + 1]!)) }) },
    { when: `${repo}/git/commits/`, stdout: JSON.stringify({ sha: commit, tree: { sha: treeShas[0] } }) },
    { when: `${repo}/git/ref/heads/main`, stdout: JSON.stringify({ object: { type: "commit", sha: commit } }) },
    { when: repo, stdout: JSON.stringify({ id: 15145, full_name: REPOSITORY, default_branch: "main" }) },
  ];
  await withGhShim(routes, async (shim) => {
    const snapshot = await readOpsCatalogSnapshotAsync({ repository: REPOSITORY }, undefined, { stateDir: join(shim.dir, "state") });
    assert.equal(snapshot.outcome, "ok", JSON.stringify(snapshot));
    assert.equal(snapshot.counts.bytes, texts.reduce((sum, body) => sum + Buffer.byteLength(body), 0));
    assert.equal(snapshot.plan?.byId.has(TASK), true);
    assert.ok(shim.calls().some((call) => call.includes("/git/ref/heads/main")), "the production API populated the default binding");
  });
}

function heapReading(t: TestContext): (allowed: number) => void {
  const actual = v8.getHeapStatistics();
  let allowed = 64 * 1024 * 1024;
  t.mock.method(v8, "getHeapStatistics", () => ({
    ...actual, heap_size_limit: 2 ** 31,
    used_heap_size: 0.75 * 2 ** 31 - (allowed + 0.25) * OPS_SNAPSHOT_HEAP_BYTES_PER_CATALOG_BYTE,
  }));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return (bytes) => { allowed = bytes; assert.equal(opsCatalogHeapByteBound(), bytes); };
}

async function launch(t: TestContext, options: {
  atAdmission?: () => void;
  publicTask?: boolean;
  pipe?: Writable;
  beforeSpawn?: (rows: Array<Record<string, unknown>>) => void;
  stderrBytes?: number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}offer-ceilings-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const engine = join(state, "engines", HASH);
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha: SHA, sourceHash: HASH, builtAt: Date.now() }));
  const rows: Array<Record<string, unknown>> = [];
  const received: Buffer[] = [];
  const pipe = options.pipe ?? new PassThrough();
  if (pipe instanceof PassThrough) pipe.on("data", (chunk: Buffer) => received.push(chunk));
  let offered: true | undefined;
  let stderrPath = "";
  const child = Object.assign(new EventEmitter(), { pid: 424242, stdio: [null, null, null, pipe], unref() {} }) as unknown as ChildProcess;
  const reservation = { id: "offer-reservation", bindRoot() {}, releaseOccupancy() {} } as unknown as LearnedReservation;
  const ports: SpawnRunChildPorts = {
    mainSha: async () => SHA, engine: { isCurrent: () => true }, probe: PROBE, watch: false,
    priority: { setPriority() {}, ionice: null },
    launch: (tree) => ({ kind: "tsx", reason: "test entry", argv: [], cwd: REPO_ROOT, engineRoot: tree.root }),
    reserve: async () => { options.atAdmission?.(); return reservation; },
    spawn: (_command, args, spawnOptions) => {
      options.beforeSpawn?.(rows);
      offered = spawnOptions.offerPipe;
      stderrPath = join(args[args.indexOf("--run-dir") + 1]!, RUN_CHILD_STDERR_FILE);
      if (options.stderrBytes !== undefined) writeFileSync(stderrPath, Buffer.alloc(options.stderrBytes, "e"));
      return child;
    },
  };
  const launched = await spawnRunChild({
    taskId: TASK, stateRoot: state, repoDir: root, root, options: {},
    plan: async () => ({ plan: { tasks: options.publicTask ? [{ id: TASK }] : [] } }),
    log: (step, extra) => { rows.push({ step, ...extra }); },
  }, ports);
  assert.ok(launched.started, JSON.stringify(launched));
  launched.settled.catch(() => {});
  launched.detach?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const spec = readSpec(launched.dir);
  assert.ok(spec.ok);
  return { rows, offered, received: Buffer.concat(received), spec: spec.value, stderrPath, pipe };
}

test("run-child refuses an offer above a traced ceiling before offering a child task", async (t) => {
  const setHeap = heapReading(t);
  await holdCatalog();
  const payload = keptOpsCatalogBlobsForChild(TASK);
  assert.ok(payload && payload.length < OPS_CATALOG_MAX_OFFER_BYTES, "a verified offer exists before the heap grows");
  const bytes = Buffer.byteLength(CATALOG);
  for (const allowed of [bytes - 1, 0]) {
    setHeap(bytes + 1);
    const fx = await launch(t, {
      atAdmission: () => setHeap(allowed),
      beforeSpawn: (rows) => {
        const refusals = rows.filter((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP);
        assert.equal(refusals.length, 1, "the refusal is ledgered before a child can receive any byte");
        assert.match(String(refusals[0]?.reason), /heap_bytes/);
        assert.equal(refusals[0]?.observed_bytes, bytes);
        assert.equal(refusals[0]?.allowed_bytes, allowed);
      },
    });
    assert.equal(fx.offered, undefined);
    assert.equal(fx.spec.opsCatalogBlobsOffered, undefined);
    assert.equal(fx.received.length, 0);
    assert.equal(fx.rows.filter((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP).length, 1);
  }
  setHeap(bytes);
  const late = await launch(t, { beforeSpawn: () => setHeap(bytes - 1) });
  assert.equal(late.offered, true, "setup had already promised fd 3 before the heap grew");
  assert.equal(late.spec.opsCatalogBlobsOffered, true);
  assert.equal(late.received.length, 0, "the writer rechecks before its first byte");
  assert.equal(late.pipe.writableEnded, true, "the child receives EOF instead of waiting for the pipe timeout");
  late.pipe.emit("error", new Error("pipe closed after refusal"));
  const refusals = late.rows.filter((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP);
  assert.equal(refusals.length, 1);
  assert.match(String(refusals[0]?.reason), /heap_bytes/);
  assert.equal(refusals[0]?.observed_bytes, bytes);
  assert.equal(refusals[0]?.allowed_bytes, bytes - 1);
});

test("run-child offers a child task unchanged when every ceiling holds", async (t) => {
  const setHeap = heapReading(t);
  await holdCatalog();
  const payload = keptOpsCatalogBlobsForChild(TASK);
  assert.ok(payload);
  setHeap(Buffer.byteLength(CATALOG));
  const fx = await launch(t, { stderrBytes: RUN_CHILD_STDERR_MAX_BYTES });
  assert.equal(fx.offered, true);
  assert.equal(fx.spec.opsCatalogBlobsOffered, true);
  assert.deepEqual(fx.received, payload, "the header and verified UTF-8 blob reach fd 3 unchanged at the heap boundary");
  assert.deepEqual(acceptOfferedOpsCatalogBlobs(fx.received, async () => { throw new Error("no GET during acceptance"); }), { offered: 1, kept: 1, refused: 0 });
  assert.equal(fx.rows.some((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP), false);
  assert.equal(statSync(fx.stderrPath).size, RUN_CHILD_STDERR_MAX_BYTES);
  assert.equal(readFileSync(fx.stderrPath).equals(Buffer.alloc(RUN_CHILD_STDERR_MAX_BYTES, "e")), true);
  writeFileSync(fx.stderrPath, Buffer.alloc(RUN_CHILD_STDERR_MAX_BYTES + 1));
  assert.equal(boundStderrLog(fx.stderrPath), true);
  assert.equal(statSync(fx.stderrPath).size, 0);

  const publicRun = await launch(t, { publicTask: true });
  assert.equal(publicRun.offered, undefined);
  assert.equal(publicRun.spec.opsCatalogBlobsOffered, undefined);
  assert.equal(publicRun.received.length, 0);
  assert.equal(publicRun.rows.some((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP), false);

  const failing = new Writable({ write(_chunk, _encoding, callback) { callback(new Error("EPIPE: child exited")); } });
  const failedWrite = await launch(t, { pipe: failing });
  failing.emit("error", new Error("second pipe error"));
  const unsent = failedWrite.rows.filter((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP);
  assert.equal(failedWrite.offered, true);
  assert.equal(failedWrite.spec.opsCatalogBlobsOffered, true);
  assert.equal(unsent.length, 1);
  assert.match(String(unsent[0]?.reason), /EPIPE/);
});

test("run-child pins the traced whole-offer byte ceiling in its production producer", async (t) => {
  const setHeap = heapReading(t);
  setHeap(64 * 1024 * 1024);
  const blobBytes = (index: number, size: number) => {
    const prefix = `[]\n# ${index}: `;
    return `${prefix}${"x".repeat(size - prefix.length - 1)}\n`;
  };
  const shardSize = OPS_CATALOG_MAX_OFFER_BYTES / 16;
  const shards = Array.from({ length: 16 }, (_, i) => blobBytes(i, shardSize));
  const headerBytes = Buffer.byteLength(JSON.stringify({ repositoryId: 15145,
    blobs: [["a".repeat(40), Buffer.byteLength(CATALOG)], ...shards.map(() => ["b".repeat(40), shardSize])],
  }) + "\n");
  shards[15] = blobBytes(15, shardSize - headerBytes - Buffer.byteLength(CATALOG));
  await holdCatalog(CATALOG, shards);
  const payload = keptOpsCatalogBlobsForChild(TASK);
  assert.equal(payload?.length, OPS_CATALOG_MAX_OFFER_BYTES);
  const accepted = await launch(t);
  assert.equal(accepted.offered, true);
  assert.deepEqual(accepted.received, payload);

  shards[15] = `${shards[15]!.slice(0, -1)}x\n`;
  await holdCatalog(CATALOG, shards);
  assert.equal(keptOpsCatalogBlobsForChild(TASK), undefined, "framing pushes the verified catalog one byte above the offer ceiling");
  const refused = await launch(t);
  assert.equal(refused.offered, undefined);
  assert.equal(refused.spec.opsCatalogBlobsOffered, undefined);
  assert.equal(refused.received.length, 0);
});
