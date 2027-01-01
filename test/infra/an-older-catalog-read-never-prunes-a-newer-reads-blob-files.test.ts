/**
 * W1-T14240: readers share one blob cache directory, and each ok read pruned every file its own binding did not hold.
 * A delayed read of an older commit therefore removed a newer read's verified files and a writer's temporary file.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { opsCatalogBlobCacheDir, readOpsCatalogSnapshotAsync, type OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const REPO = "fixture-private/ops-prune-order";
const REPOSITORY_ID = 1424;
const target = { repository: REPO };
const sha1 = (data: string | Buffer): string => createHash("sha1").update(data).digest("hex");
const blobSha = (text: string): string => sha1(`blob ${Buffer.byteLength(text)}\0${text}`);
const taskYaml = (id: string): string =>
  `- id: ${id}\n  title: "${id} title"\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  files: [src/a.ts]\n`;

/** One upstream ops repository; `commit` makes a catalog of one monolith the branch head. */
function remote() {
  const repo = `repos/${REPO}`;
  const objects = new Map<string, unknown>();
  let head = "";
  const put = (kind: string, body: object): string => {
    const sha = sha1(`${kind} ${JSON.stringify(body)}`);
    objects.set(`${repo}/git/${kind}/${sha}`, { sha, ...body });
    return sha;
  };
  const commit = (id: string): string => {
    const text = taskYaml(id);
    const blob = blobSha(text);
    objects.set(`${repo}/git/blobs/${blob}`,
      { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") });
    const plan = put("trees", { truncated: false, tree: [{ path: "tasks.yaml", type: "blob", mode: "100644", sha: blob }] });
    const root = put("trees", { truncated: false, tree: [{ path: "plan", type: "tree", mode: "040000", sha: plan }] });
    head = put("commits", { tree: { sha: root } });
    return blob;
  };
  const answer = (path: string): unknown => {
    if (path === repo) return { id: REPOSITORY_ID, full_name: REPO, default_branch: "main" };
    if (path === `${repo}/git/ref/heads/main`) return { object: { type: "commit", sha: head } };
    const found = objects.get(path);
    if (!found) throw new Error(`unexpected GET ${path}`);
    return found;
  };
  /** A fresh api; `closingRef` holds the second ref answer, taken before the wait, until it resolves. */
  const instance = (closingRef?: () => Promise<void>) => {
    const calls: string[] = [];
    let refs = 0;
    const api: OpsCatalogApi = async (path) => {
      calls.push(path);
      const body = answer(path);
      if (path.endsWith("/git/ref/heads/main") && ++refs === 2) await closingRef?.();
      return body;
    };
    return { api, blobGets: () => calls.filter((path) => path.includes("/git/blobs/")).length };
  };
  return { commit, instance };
}

function stateDir(t: TestContext): { state: string; dir: string } {
  const state = fs.mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t14240-`));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  return { state, dir: opsCatalogBlobCacheDir(state, REPOSITORY_ID) };
}

const tempName = (blob: string): string => `.${blob}.1.fixture.tmp`;

test("W1-T14240 criterion 1: an older read that finishes last leaves the newer read's blob and an in-flight temporary file", async (t) => {
  const { state, dir } = stateDir(t);
  const up = remote();
  const olderBlob = up.commit("OPS-T1");
  let reached: () => void = () => {};
  let release: () => void = () => {};
  const atClosingRef = new Promise<void>((resolve) => { reached = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const older = readOpsCatalogSnapshotAsync(target, up.instance(() => { reached(); return gate; }).api, { stateDir: state });
  await atClosingRef;

  const newerBlob = up.commit("OPS-T2");
  // The reads overlap: the older read's blob is dated while the newer read runs, so that read's prune leaves it too.
  // Left undated, its survival turned on how soon after the write the newer read began.
  const newer = up.instance(async () => { const now = new Date(); fs.utimesSync(join(dir, olderBlob), now, now); });
  assert.equal((await readOpsCatalogSnapshotAsync(target, newer.api, { stateDir: state })).outcome, "ok");
  const inFlight = tempName(newerBlob);
  fs.writeFileSync(join(dir, inFlight), "half");
  release();
  const delayed = await older;
  assert.equal(delayed.outcome, "ok");
  assert.deepEqual(delayed.plan?.tasks.map((task) => task.id), ["OPS-T1"], "positive control: the older commit was accepted last");

  assert.deepEqual(fs.readdirSync(dir).sort(), [inFlight, newerBlob, olderBlob].sort());
  const next = up.instance();
  assert.equal((await readOpsCatalogSnapshotAsync(target, next.api, { stateDir: state })).outcome, "ok");
  assert.equal(next.blobGets(), 0, "the newer commit's next read fetches no blob");
});

test("W1-T14240 criterion 2: a later read prunes a replaced blob and an abandoned temporary file that predate it", async (t) => {
  const { state, dir } = stateDir(t);
  const up = remote();
  const replaced = up.commit("OPS-T1");
  assert.equal((await readOpsCatalogSnapshotAsync(target, up.instance().api, { stateDir: state })).outcome, "ok");
  const abandoned = tempName(replaced);
  fs.writeFileSync(join(dir, abandoned), "half");
  const past = new Date(Date.now() - 60_000);
  for (const name of [replaced, abandoned]) fs.utimesSync(join(dir, name), past, past);

  const bound = up.commit("OPS-T2");
  const inFlight = tempName(bound);
  const later = up.instance(async () => fs.writeFileSync(join(dir, inFlight), "half"));
  assert.equal((await readOpsCatalogSnapshotAsync(target, later.api, { stateDir: state })).outcome, "ok");
  assert.deepEqual(fs.readdirSync(dir).sort(), [inFlight, bound].sort(), "only what predates the read and is unbound goes");
});
