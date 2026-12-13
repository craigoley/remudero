import assert from "node:assert/strict";
import fs, { readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadProposalRegistry, proposalShardDir, updateProposalRegistry, type Proposal } from "#src/lib/inbox.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const proposal = (id: string, summary = `proposal ${id}`): Proposal => ({ id, summary, evidenceAnchors: [] });

/** A shard's file, found by the lower-cased id its name starts with, without reading any file. */
function shardFile(registryPath: string, id: string): string {
  const dir = proposalShardDir(registryPath);
  const name = readdirSync(dir).find((file) => file.startsWith(`${id.toLowerCase()}-`) && file.endsWith(".json"));
  assert.ok(name, `a shard file for ${id}`);
  return join(dir, name);
}

function seed(dir: string, ids: readonly string[]): string {
  const registryPath = join(dir, "state", "inbox-proposals.json");
  updateProposalRegistry(registryPath, () => ids.map((id) => proposal(id)));
  return registryPath;
}

test("a registry update rereads only the proposal shards whose files changed", (t) => {
  const registryPath = seed(ownedFixtureDir(t, "shard-memo").dir, ["P1", "P2", "P3"]);
  const shardDir = proposalShardDir(registryPath);
  assert.equal(loadProposalRegistry(registryPath).length, 3);
  // A read counts when it names a shard path, or a descriptor opened on one.
  const shardFds = new Set<number>();
  const originalOpenSync = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const fd = originalOpenSync(...args);
    if (String(args[0]).startsWith(shardDir)) shardFds.add(fd);
    return fd;
  });
  const reads = t.mock.method(fs, "readFileSync");
  const isShard = (target: unknown): boolean => (typeof target === "number" ? shardFds.has(target) : String(target).startsWith(shardDir));
  const shardReads = () => reads.mock.calls.filter((call) => isShard(call.arguments[0])).length;

  updateProposalRegistry(registryPath, (current) => current.map((p) => (p.id === "P2" ? { ...p, summary: "changed" } : p)));
  assert.equal(shardReads(), 0, "an unchanged shard is never read again");

  const replaced = `${shardFile(registryPath, "P3")}.tmp`;
  writeFileSync(replaced, JSON.stringify(proposal("P3", "rewritten by another writer"), null, 2), "utf8");
  renameSync(replaced, shardFile(registryPath, "P3"));
  const after = loadProposalRegistry(registryPath);
  assert.equal(shardReads(), 2, "only the two shards whose files moved are read");
  assert.deepEqual(after.map((p) => [p.id, p.summary]).sort(), [["P1", "proposal P1"], ["P2", "changed"], ["P3", "rewritten by another writer"]]);
});

test("a proposal handed out by one read is a fresh object, so a caller's change never reaches the next read", (t) => {
  const registryPath = seed(ownedFixtureDir(t, "shard-memo-fresh").dir, ["P1"]);
  const first = loadProposalRegistry(registryPath);
  first[0]!.summary = "changed in memory only";
  assert.equal(loadProposalRegistry(registryPath)[0]!.summary, "proposal P1");
});

test("a shard removed between reads leaves the population", (t) => {
  const registryPath = seed(ownedFixtureDir(t, "shard-memo-removed").dir, ["P1", "P2"]);
  assert.equal(loadProposalRegistry(registryPath).length, 2);
  writeFileSync(registryPath, JSON.stringify({ proposals: [proposal("P1")] }, null, 2), "utf8");
  fs.unlinkSync(shardFile(registryPath, "P2"));
  assert.deepEqual(loadProposalRegistry(registryPath).map((p) => p.id), ["P1"]);
});
