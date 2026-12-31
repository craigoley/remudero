import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { improvementOutcomeStateDir, reconcileManagedImprovementEffects } from "#src/lib/opportunity-outcomes.js";
import { withTempDir } from "#src/lib/tmp.js";
import { sourceFixture } from "#test/helpers/improvement-thread-fixture.js";
import { repoRoot } from "#test/helpers/repo-root.js";

type Row = { step: string; instance?: unknown; error?: unknown };
type Peer = "unmounted" | "stateless" | "working";

/** The follow-up's one working instance (`atlas`) beside `peers`, each configured the way serve publishes them. */
async function withPeers(peers: Record<string, Peer>, run: (pass: () => ReturnType<typeof reconcileManagedImprovementEffects>,
  rows: Row[], published: (instance: string) => boolean) => Promise<void>): Promise<void> {
  await withTempDir("improvement-turns", async root => {
    const planPath = join(repoRoot(), "test", "fixtures", "plan-state-claims", "tasks.yaml");
    const { deps, inboxRoot, request } = sourceFixture(root, { planPath });
    mkdirSync(join(inboxRoot, "state"), { recursive: true });
    const sources = join(deps.stateDir, "read-model", "repositories-sources.json");
    const saved = JSON.parse(readFileSync(sources, "utf8"));
    for (const [instanceId, kind] of Object.entries(peers)) {
      const controlRoot = join(root, `peer-${instanceId}`);
      if (kind !== "unmounted") mkdirSync(kind === "working" ? join(controlRoot, "state") : controlRoot, { recursive: true });
      saved.instances.push({ instanceId, options: { controlRoot, planPath } });
      saved.improvementEvidence.repositories[0].instanceIds.push(instanceId);
    }
    writeFileSync(sources, JSON.stringify(saved));
    const rows: Row[] = [];
    await run(() => reconcileManagedImprovementEffects({ stateDir: deps.stateDir, repoRoot: repoRoot(), repository: request.repository, clock: deps.clock,
      log: (step, fields) => { rows.push({ step, ...fields }); },
      fetch: () => assert.fail("an instance without saved improvements needs no GitHub reads") }),
    rows, instance => existsSync(join(improvementOutcomeStateDir(deps.stateDir, request.repository, instance), "opportunity-outcomes.json")));
  });
}

test("four instances that are not mounted here do not take the turn of one that is", async () => {
  // OBSERVED 2026-12-29: askthebot, console, neondrift and oleyarcade failed in 27 passes in a row and filled all four turns.
  await withPeers({ aa: "unmounted", ab: "unmounted", ac: "unmounted", ad: "unmounted" }, async (pass, rows, published) => {
    const result = await pass();
    assert.equal(result.publishedScopes, 1);
    assert.equal(published("atlas"), true, "the reachable instance is followed up in the first pass");
    assert.equal(rows.some(row => row.step === "improvement_effects.repository_unavailable"), false, "an unmounted root is not a failed read");
  });
});

test("the pass names the instances it could not reach and does not call itself complete", async () => {
  await withPeers({ aa: "unmounted", zz: "unmounted" }, async (pass, _rows, published) => {
    assert.deepEqual(await pass(), { state: "partial", expectedScopes: 3, publishedScopes: 1, unmountedInstances: ["aa", "zz"] });
    assert.equal(published("aa"), false, "nothing is recorded for an instance nobody read");
  });
});

test("four instances that fail in every pass do not take the turn of one that works", async () => {
  await withPeers({ aa: "stateless", ab: "stateless", ac: "stateless", ad: "stateless" }, async (pass, rows, published) => {
    const result = await pass();
    assert.equal(result.state, "partial");
    assert.equal(published("atlas"), true);
    assert.deepEqual(rows.filter(row => row.step === "improvement_effects.repository_unavailable").map(row => row.instance), ["aa", "ab", "ac", "ad"],
      "each failure is still recorded");
  });
});

test("one pass still follows up at most four instances, and the next pass takes the rest", async () => {
  await withPeers({ aa: "working", ab: "working", ac: "working", ad: "working" }, async (pass, _rows, published) => {
    const names = ["aa", "ab", "ac", "ad", "atlas"];
    assert.equal((await pass()).publishedScopes, 4);
    assert.deepEqual(names.filter(name => !published(name)), ["atlas"]);
    await pass();
    assert.deepEqual(names.filter(name => !published(name)), []);
  });
});
