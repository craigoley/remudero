import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { fixLaneGardenSpec } from "#src/lib/fix-lane-gardener.js";
import { runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const HOUR = 3_600_000;
const REPOSITORY = "fixture/ops";
const OPS_REPO_API = `repos/${REPOSITORY}`;
const QUEUED = "guard one refused", MERGED = "guard two refused", WITHDRAWN = "guard three refused";

function shard(id: string, reason: string, retired = false): string {
  return `- id: ${id}
  title: fixture remedy
  repo: remudero
  depends_on: []
  type: implement
  risk: low
  verify: human
  status: ${retired ? "blocked" : "queued"}
  origin: "fix-lane:commit-refused:${reason}"
  files: [src/lib/sweep.ts]
${retired ? "  retirement: withdrawn\n" : ""}`;
}

/** The ops catalog as GitHub serves it, and the merged public PRs the credit lookup finds. */
function opsRoutes(text: string, merged: Array<{ body: string; headRefName: string; mergedAt: string }>) {
  const commit = "1".repeat(40), root = "2".repeat(40), plan = "3".repeat(40);
  const blob = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  const routes = {
    [OPS_REPO_API]: { id: 42, full_name: REPOSITORY, default_branch: "main" },
    [`${OPS_REPO_API}/git/ref/heads/main`]: { object: { type: "commit", sha: commit } },
    [`${OPS_REPO_API}/git/commits/${commit}`]: { sha: commit, tree: { sha: root } },
    [`${OPS_REPO_API}/git/trees/${root}`]: { sha: root, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] },
    [`${OPS_REPO_API}/git/trees/${plan}`]: { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] },
    [`${OPS_REPO_API}/git/blobs/${blob}`]: { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") },
  };
  const searches = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [[`t${i}`, { nodes: i === 0 ? merged : [] }], [`h${i}`, { nodes: [] }]]).flat());
  return [{ when: "graphql", stdout: JSON.stringify({ data: searches }) },
    ...Object.entries(routes).reverse().map(([when, body]) => ({ when, stdout: JSON.stringify(body) }))];
}

function fixture(t: TestContext, reasons: string[], destination?: string) {
  const repo = gitRepo({ scope: t, kind: "fix-lane-ops-catalog" });
  repo.addRemote("origin", repo.dir);
  const now = Date.parse(repo.git("log", "-1", "--format=%cI")) + 2 * HOUR;
  const ago = (hours: number) => new Date(now - hours * HOUR).toISOString();
  const stateDir = join(repo.dir, "state");
  mkdirSync(stateDir);
  if (destination !== undefined) writeFileSync(join(stateDir, "plan-destination.json"), destination);
  const logs: Array<{ step: string; reason: unknown }> = [];
  const deps: GardenerDeps = { repoRoot: repo.dir, stateDir, clock: fixedClock(now),
    log: (step, fields) => logs.push({ step, reason: fields?.reason }),
    openWorkspace: () => assert.fail("a held class must never open a workspace") };
  // Each class is refused twice before its remedy merges (two hours ago) and once after.
  const records = reasons.flatMap((reason, i): LedgerRecord[] => [6, 4, 1].map(hours =>
    ({ step: "fix.commit_refused", ts: ago(hours), pr_number: i + 1, reason })));
  const spec = fixLaneGardenSpec(deps, {
    owner: "fixture", repo: "public", mintTaskId: () => assert.fail("a held class must never mint"),
    ledgerRecords: () => records, interventions: () => ({ ok: true, interventions: [] }),
    prOutcomes: () => new Map(reasons.map((_, i) => [i + 1, { state: "closed", at: ago(0.5) }])),
  });
  return { deps, spec, logs, ago };
}

const DESTINATION = JSON.stringify({ repository: REPOSITORY, kinds: ["task"] });

test("the fix-lane gardener measures its merged ops remedy and files nothing for a class ops already holds", async t => {
  const { spec, ago } = fixture(t, [QUEUED, MERGED, WITHDRAWN], DESTINATION);
  const records = shard("W1-T9001", QUEUED) + shard("W1-T9002", MERGED) + shard("W1-T9003", WITHDRAWN, true);
  await withGhShim(opsRoutes(records, [{ body: "fix: land it\n\nRemudero-Task: W1-T9002\n", headRefName: "hand-9002", mergedAt: ago(2) }]), async () => {
    const inventory = await spec.inventoryAsync!();
    const byCause = new Map(inventory.ladder.map(row => [row.cause, row]));
    assert.equal(byCause.get(`commit-refused:${QUEUED}`)?.state, "in_progress");
    assert.equal(byCause.get(`commit-refused:${WITHDRAWN}`)?.state, "retired");
    const merged = byCause.get(`commit-refused:${MERGED}`);
    assert.equal(merged?.state, "measuring");
    assert.ok(merged?.effect, "the merged remedy carries a before and after measurement");
    assert.equal(inventory.next, undefined);
  });
});

test("an unreadable ops catalog stops the fix-lane pass before it can file", async t => {
  const { deps, spec, logs } = fixture(t, [QUEUED], DESTINATION);
  await withGhShim([{ when: OPS_REPO_API, stderr: "HTTP 500 fixture refusal", exit: 1 }], async () => {
    await assert.rejects(runGardenAsync(spec, deps), /fix-lane ops catalog unreadable: ops-unreadable/);
    assert.deepEqual(logs.at(-1), { step: "fix-lane.origins_degraded", reason: "ops-unreadable" });
  });
  assert.throws(() => spec.inventory(), /ops-async-read-required/);
});

test("without a plan destination the fix-lane gardener reads the public plan alone", async t => {
  const { spec } = fixture(t, [QUEUED]);
  await withGhShim([], async shim => {
    const inventory = await spec.inventoryAsync!();
    assert.deepEqual(inventory.ladder.map(row => [row.cause, row.state]), [[`commit-refused:${QUEUED}`, "draft"]]);
    assert.deepEqual(shim.calls(), []);
  });
});
