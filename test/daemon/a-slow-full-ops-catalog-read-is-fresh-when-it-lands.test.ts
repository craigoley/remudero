import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { opsCatalogShadowFeed } from "#src/cli/commands/daemon.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { createOpsCatalogShadowSource, type OpsCatalogApi } from "#src/lib/ops-catalog-source.js";

const REPOSITORY = "fixture-private/slow-ops";
const PREFIX = `repos/${REPOSITORY}`;
const REF = `${PREFIX}/git/ref/heads/main`;
const COMMIT = "a".repeat(40);
const ROOT = "b".repeat(40);
const PLAN = "c".repeat(40);

function slowCatalog({ moveRef = false } = {}) {
  const bytes = Buffer.from("[]\n");
  const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const routes = new Map<string, unknown>([
    [PREFIX, { id: 42, full_name: REPOSITORY, default_branch: "main" }],
    [`${PREFIX}/git/commits/${COMMIT}`, { sha: COMMIT, tree: { sha: ROOT } }],
    [`${PREFIX}/git/trees/${ROOT}`, { sha: ROOT, truncated: false, tree: [{ path: "plan", type: "tree", mode: "040000", sha: PLAN }] }],
    [`${PREFIX}/git/trees/${PLAN}`, { sha: PLAN, truncated: false, tree: [{ path: "tasks.yaml", type: "blob", mode: "100644", sha: blob }] }],
    [`${PREFIX}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: bytes.length, content: bytes.toString("base64") }],
  ]);
  let now = 1_000_000;
  let refGets = 0;
  let failRef = false;
  const clock = clockFromMillisFn(() => now);
  const api: OpsCatalogApi = async (path) => {
    if (path === REF) {
      if (failRef) throw new Error("fixture ref GET failed");
      if (++refGets === 2) {
        now += 2_000;
        if (moveRef) return { object: { type: "commit", sha: "d".repeat(40) } };
      }
      return { object: { type: "commit", sha: COMMIT } };
    }
    if (!routes.has(path)) throw new Error(`missing fixture GET ${path}`);
    if (path === `${PREFIX}/git/blobs/${blob}`) now += 298_000;
    return routes.get(path);
  };
  const feed = opsCatalogShadowFeed(createOpsCatalogShadowSource({ repository: REPOSITORY }, api, { bounds: { clock } }), clock);
  return {
    clock, feed,
    advance(ms: number) { now += ms; },
    failRef() { failRef = true; },
    async refresh() { feed.current(); await feed.pending(); },
  };
}

test("W1-T13687 criterion 1: a 300 s full read is current when the branch stays put", async () => {
  const catalog = slowCatalog();
  const startedAt = catalog.clock.now();
  await catalog.refresh();
  assert.equal(catalog.clock.now() - startedAt, 300_000);
  const dispatch = catalog.feed.forDispatch();
  assert.equal(dispatch?.outcome, "ok");
  assert.equal(dispatch.opsCommit, COMMIT);
  assert.equal(dispatch.lastGood, undefined);
});

test("W1-T13687 criterion 2: the 120 s bound starts when the closing ref GET starts", async () => {
  const catalog = slowCatalog();
  await catalog.refresh();
  // The closing ref GET already spent two seconds of the age budget before it answered.
  catalog.advance(117_999);
  const dispatch = catalog.feed.forDispatch();
  assert.equal(dispatch?.outcome, "ok");
  assert.equal(dispatch.lastGood, undefined);
  catalog.advance(1);
  assert.deepEqual(catalog.feed.forDispatch()?.lastGood, {
    refusal: "stale", refusalStage: "snapshot_age", snapshotAgeMs: 120_000,
  });
});

test("W1-T13687 criterion 3: the closing ref move and failed revalidation retain their refusals", async () => {
  const moved = slowCatalog({ moveRef: true });
  await moved.refresh();
  const refused = moved.feed.forDispatch();
  assert.equal(refused?.outcome, "ref_moved");
  assert.equal(refused.refusalStage, "final_ref");

  const catalog = slowCatalog();
  await catalog.refresh();
  const confirmed = catalog.feed.forDispatch();
  catalog.failRef();
  await catalog.refresh();
  const kept = catalog.feed.forDispatch();
  assert.equal(kept?.outcome, "ok");
  assert.equal(kept.plan, confirmed?.plan);
  assert.equal(kept.lastGood?.refusal, "stale");
  assert.equal(kept.lastGood.refusalStage, "branch_ref");
  assert.equal(confirmed?.lastGood, undefined);
});
