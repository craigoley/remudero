import assert from "node:assert/strict";
import { test } from "node:test";
// Load the analytics cache first to resolve its cycle with the daemon.
import "#src/lib/live-analytics-snapshot-cache.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { type OpsCatalogShadowInput } from "#src/lib/ops-catalog-source.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const primary = () => mergePlanBlobs([{ label: "primary.yaml", text:
  "- id: A\n  title: public A\n  repo: remudero\n  type: implement\n  priority: 9\n" +
  "- id: B\n  title: public B\n  repo: remudero\n  type: implement\n  priority: 9\n  depends_on: [A]\n",
}]);
const secondary = () => mergePlanBlobs([{ label: "ops.yaml", text:
  "- id: OPS-1\n  title: private task\n  repo: remudero\n  type: implement\n  priority: 0\n",
}]);

async function drive(deps: Partial<DaemonDeps> & Record<string, unknown>, afterRun?: () => void) {
  const ran: string[] = [];
  const merged = new Set<string>();
  const shadow: Array<Record<string, unknown>> = [];
  const ledger: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const summary = await runDaemon(primary(), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => merged.has(id),
    targetRepo: "remudero",
    // Production enters the claim/worker pipeline through runOne.
    runOne: async (id) => {
      ran.push(id);
      merged.add(id);
      afterRun?.();
      return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
    sleep: async () => {},
    log: (step, extra = {}) => {
      if (step === "dispatch.secondary_catalog_shadow") shadow.push(extra);
      else ledger.push({ step, extra });
    },
    ...deps,
  }, { max: 2 });
  return { ran, shadow, ledger, summary };
}

test("W1-T13697 criterion 1: retired target deps cause no API read and no shadow row", async () => {
  let calls = 0;
  // A runtime deps object can still carry the removed fields, as W1-T11768's daemonWith did.
  const run = await drive({
    opsCatalogTarget: { repository: "acme/ops" },
    opsCatalogApi: async () => { calls++; return {}; },
  });
  assert.deepEqual({ calls, shadow: run.shadow }, { calls: 0, shadow: [] });
  assert.deepEqual(run.ran, ["A", "B"]);
});

test("W1-T13697 criterion 2: a per-tick source recovers from unreadable and stays shadow-only", async () => {
  const baseline = await drive({});
  let source: OpsCatalogShadowInput = { outcome: "unreadable" };
  let reads = 0;
  const run = await drive({
    secondaryPlanForShadow: secondary(),
    secondaryCatalogShadowSource: () => { reads++; return source; },
    primaryPlanCommit: () => "1".repeat(40),
  }, () => {
    source = { outcome: "ok", plan: secondary(), opsCommit: "a".repeat(40) };
  });
  assert.deepEqual(run.shadow.map((row) => [row.outcome, row.primary_candidate_count,
    row.combined_candidate_count, row.secondary_candidate_count, row.displaced_primary_count]), [
    ["unreadable", 1, null, null, null],
    ["compared", 1, 1, 1, 1],
  ], "the refusal is unavailable, then the higher-priority ops task is compared");
  assert.deepEqual(run.shadow[0], {
    outcome: "unreadable", basis: "cached_projection", primary_candidate_count: 1,
    combined_candidate_count: null, secondary_candidate_count: null, displaced_primary_count: null,
    revision_key_digest: null,
  }, "an unreadable per-tick source cannot fall back to the fixed snapshot");
  assert.match(run.shadow[1].revision_key_digest as string, /^[a-f0-9]{64}$/,
    "the recovered comparison is keyed to the completed source revision");
  assert.deepEqual(run.ran, ["A", "B"], "only public tasks enter the claim/worker pipeline");
  assert.deepEqual(run.summary.attempted, ["A", "B"]);
  assert.deepEqual(run.summary.merged, ["A", "B"]);
  assert.deepEqual(run.ledger.filter(({ step }) => step === "dispatch.pick_scored").map(({ extra }) => extra.task), ["A", "B"]);
  assert.deepEqual(run.ledger, baseline.ledger, "all dispatch candidate, claim and worker observations stay unchanged");
  assert.equal(reads, 2, "the later tick consults the source again");
});
