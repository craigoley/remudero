import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { measureGateFireRates, recordGateFireRates } from "#src/lib/gate-fire-rate.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildRegisteredGarden, type GardenBuildContext } from "#test/helpers/run-task-test.js";

const compare = "compare/red...green";
const jobLog = "run view --job 91 --log-failed";
const incidents = [
  { when: compare, error: "gh: Server Error: Sorry, this diff is temporarily unavailable due to heavy server load. (HTTP 500)",
    stdout: JSON.stringify({ files: [{ filename: "src/change.ts", patch: "@@ -1 +1 @@\n-old\n+new" }] }) },
  { when: jobLog, error: "failed to get run log: stream error: stream ID 1; CANCEL; received from peer", stdout: "no enrolled suite failed" },
];

function fixture(t: TestContext, incident: typeof incidents[number], recover: boolean) {
  const { dir } = ownedFixtureDir(t, "t19809-gate");
  const state = join(dir, "state");
  for (const path of ["state", "scripts", "learnings", ".github/workflows"]) mkdirSync(join(dir, path), { recursive: true });
  writeFileSync(join(dir, ".github/workflows/ci-gate.yml"), "jobs:\n  ci-gate:\n    env:\n      REQUIRED: '[]'\n");
  writeFileSync(join(dir, "scripts/source-size-baseline.json"), "{}");
  writeFileSync(join(dir, "scripts/learnings-budget-baseline.json"), "{}");
  for (const name of ["defuse", "compress", "headroom"]) writeFileSync(join(state, `GATE_OFF-${name}`), "");
  const rollup = (conclusion: string) => [{ name: "ci-shard (1/8)", status: "COMPLETED", conclusion }];
  recordGateFireRates(measureGateFireRates({ prs: [{ number: 42, commits: [
    { sha: "red", rollup: rollup("FAILURE") }, { sha: "green", rollup: rollup("SUCCESS") },
  ] }] }), state, () => {}, new Date().toISOString());
  const check = (conclusion: string) => JSON.stringify({ check_runs: [{ id: 92, name: "ci-shard (1/8)", status: "completed", conclusion,
    app: { slug: "github-actions" }, details_url: "https://github.com/owner/repo/actions/runs/90/job/91" }] });
  const shim = ghShim([
    { when: incident.when, stderr: incident.error, exit: 1 },
    { when: "repo view", stdout: JSON.stringify({ nameWithOwner: "owner/repo" }) },
    { when: "pulls?", stdout: JSON.stringify([{ number: 42, base: { sha: "base" } }]) },
    { when: "pulls/42/commits", stdout: JSON.stringify([{ sha: "red" }, { sha: "green" }]) },
    { when: "commits/red/check-runs", stdout: check("failure") },
    { when: "commits/green/check-runs", stdout: check("success") },
    { when: "/status", stdout: JSON.stringify({ statuses: [] }) },
    { when: compare, stdout: incidents[0]!.stdout },
    { when: jobLog, stdout: incidents[1]!.stdout },
  ], { parent: dir });
  const env = { PATH: `${shim.dir}:/usr/bin:/bin`, RMD_GH_CACHE_HOME: join(dir, "cache"), RMD_GH_SHARED_READ_GAP_MS: "0" };
  const saved = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  // Advance only the retry sleeps; subprocesses and their timeouts still run normally.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ledger = writeLedger([], { dir: state });
  const log: GardenBuildContext["log"] = (step, extra) => {
    ledger.append([{ step, ...extra }]);
    if (step === "poll.read_retry") {
      if (recover) shim.addRoute({ when: incident.when, stdout: incident.stdout });
      queueMicrotask(() => t.mock.timers.tick(Number(extra?.wait_ms)));
    }
  };
  const ctx: GardenBuildContext = { config: { root: dir, claudeBin: "/bin/true" } as GardenBuildContext["config"],
    repoRoot: dir, owner: "owner", repo: "repo", log, raiseDuplicate: () => assert.fail("no filing is needed") };
  return { shim, run: async () => { const pass = await buildRegisteredGarden("gate", ctx); await pass(); },
    rows: () => readFileSync(ledger.path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) };
}

test("W1-T19809: gate.gardener_failed no longer recurs", async (t) => {
  for (const incident of incidents) await t.test(incident.when, async (t) => {
    const h = fixture(t, incident, true);
    await h.run();
    assert.equal(h.shim.calls().filter(call => call.includes(incident.when)).length, 2, "the failed read itself is retried");
    assert.equal(h.shim.calls().filter(call => call.includes("repo view")).length, 1, "recovery does not restart the inventory");
    assert.equal(h.rows().filter(row => row.step === "poll.read_retry").length, 1);
    assert.equal(h.rows().filter(row => row.step === "gate.gardener_failed").length, 0);
    assert.ok(h.rows().some(row => row.step === "gate.scorecard"), "the recovered pass completes its inventory");
  });
});

test("W1-T19809: the symptom is still recorded when its failure occurs", async (t) => {
  for (const incident of incidents) await t.test(incident.when, async (t) => {
    const h = fixture(t, incident, false);
    await h.run();
    assert.equal(h.shim.calls().filter(call => call.includes(incident.when)).length, 6, "persistent failure exhausts the existing bounded retry policy");
    const failures = h.rows().filter(row => row.step === "gate.gardener_failed");
    assert.equal(failures.length, 1);
    assert.ok(String(failures[0]!.error).includes(incident.error), "the ledger retains the actual failure reason");
    assert.equal(h.rows().filter(row => row.step === "gate.scorecard").length, 0, "unreadable evidence cannot complete a pass");
  });
});
