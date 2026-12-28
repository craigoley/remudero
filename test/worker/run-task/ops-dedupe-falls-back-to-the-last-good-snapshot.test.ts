import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { catalogOrigins } from "#src/lib/catalog-origins.js";
import { readOpsCatalogSnapshotAsync, type OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { dedupeOpsSnapshotRead } from "#test/helpers/run-task-test.js";

const target = { repository: "fixture-owner/ops-dedupe" };
const repoPath = `repos/${target.repository}`;
const opsOrigin = "hot-file#src/fixture.ts";
const counts = { treeEntries: 0, shards: 0, bytes: 0, passes: 0, fetchedObjects: [], cachedObjects: 0 };
const refused: OpsCatalogSnapshot = { outcome: "unreadable", refusalStage: "branch_ref", counts };

function destinationState(t: TestContext): string {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-ops-dedupe-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ ...target, kinds: ["task"] }));
  return stateDir;
}

async function acceptOpsCatalog(stateDir: string): Promise<OpsCatalogSnapshot> {
  const yaml = `- id: W1-T1\n  title: Fixture finding\n  repo: remudero\n  depends_on: []\n  type: implement\n`
    + `  risk: low\n  files: [src/fixture.ts]\n  origin: ${opsOrigin}\n`
    + `  acceptance:\n    - claim: Fixture finding\n      proof: "grep: fixture in src/fixture.ts"\n`;
  const sha = createHash("sha1").update(`blob ${Buffer.byteLength(yaml)}\0${yaml}`).digest("hex");
  const commit = "a".repeat(40), rootTree = "b".repeat(40), planTree = "c".repeat(40);
  const responses = new Map<string, unknown>([
    [repoPath, { id: 42, full_name: target.repository, default_branch: "main" }],
    [`${repoPath}/git/ref/heads/main`, { object: { sha: commit, type: "commit" } }],
    [`${repoPath}/git/commits/${commit}`, { sha: commit, tree: { sha: rootTree } }],
    [`${repoPath}/git/trees/${rootTree}`, { sha: rootTree, truncated: false, tree: [{ path: "plan", sha: planTree, type: "tree", mode: "040000" }] }],
    [`${repoPath}/git/trees/${planTree}`, { sha: planTree, truncated: false, tree: [{ path: "tasks.yaml", sha, type: "blob", mode: "100644" }] }],
    [`${repoPath}/git/blobs/${sha}`, { sha, encoding: "base64", size: Buffer.byteLength(yaml), content: Buffer.from(yaml).toString("base64") }],
  ]);
  const accepted = await readOpsCatalogSnapshotAsync(target, async path => responses.get(path), { stateDir });
  assert.equal(accepted.outcome, "ok", accepted.refusalStage);
  return accepted;
}

test("ops dedupe falls back to the last-good snapshot when the live read refuses", async t => {
  const stateDir = destinationState(t);
  const accepted = await acceptOpsCatalog(stateDir);
  t.mock.method(console, "error", () => undefined);
  await withGhShim([{ when: `api ${repoPath}`, stderr: "HTTP 503: Service unavailable", exit: 1 }], async shim => {
    const answer = await dedupeOpsSnapshotRead(stateDir);
    assert.deepEqual(shim.calls().map(call => call.split(" ").slice(0, 2)), [["api", repoPath]]);
    assert.ok(answer?.outcome === "ok", `expected a kept snapshot, got ${answer?.outcome}`);
    assert.deepEqual(answer.binding, accepted.binding);
    assert.equal(answer.identityDigest, accepted.identityDigest);
    assert.equal(answer.counts.bytes, accepted.counts.bytes);
    assert.equal(answer.counts.shards, accepted.counts.shards);
    assert.deepEqual([...catalogOrigins({ tasks: [] }, answer)], [opsOrigin]);
  });
});

test("an ok live ops read is used unchanged and reads no kept snapshot", async t => {
  const stateDir = destinationState(t);
  const live = await acceptOpsCatalog(stateDir);
  const answer = await dedupeOpsSnapshotRead(stateDir, {
    readLive: async () => live,
    readLastGood: async () => assert.fail("an ok live read must not read the kept snapshot"),
  });
  assert.equal(answer, live);
});

test("a refused ops read with no kept snapshot still answers the refusal", async t => {
  const stateDir = destinationState(t);
  t.mock.method(console, "error", () => undefined);
  assert.equal(await dedupeOpsSnapshotRead(stateDir, { readLive: async () => refused }), refused);
});

test("the last-good fallback logs the refusal outcome and the snapshot age", async t => {
  const stateDir = destinationState(t);
  const log = t.mock.method(console, "error", () => undefined);
  await dedupeOpsSnapshotRead(stateDir, {
    readLive: async () => refused,
    readLastGood: async () => ({ outcome: "ok", identityDigest: "fixture", acceptedAt: 1, ageMs: 2200, counts }),
  });
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0]!.arguments.join(" "), /\bunreadable\b.*last-good snapshot.*2200 ms/);
});

test("a refused ops read with no kept snapshot logs the public-origins fallback", async t => {
  const stateDir = destinationState(t);
  const log = t.mock.method(console, "error", () => undefined);
  await dedupeOpsSnapshotRead(stateDir, { readLive: async () => refused });
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0]!.arguments.join(" "), /\bunreadable\b.*public origins alone/);

  const answer = await dedupeOpsSnapshotRead(stateDir, {
    readLive: async () => {
      rmSync(join(stateDir, "plan-destination.json"));
      return refused;
    },
    readLastGood: async () => assert.fail("the destination was removed during the live read"),
  });
  assert.equal(answer, refused);
  assert.deepEqual(log.mock.calls[1]?.arguments, log.mock.calls[0]!.arguments);
});
