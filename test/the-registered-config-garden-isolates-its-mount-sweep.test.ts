import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { systemClock } from "#src/lib/clock.js";
import { RANDOMISED_FINDING_STEP } from "#src/lib/config-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { world } from "./helpers/why-me-world.js";
import { mintProofDebtProposals } from "../src/lib/measurement-cadence.js";
import { receiptIdentity } from "../src/lib/benchmark-run.js";
import { runInboxGardener } from "../src/lib/inbox-gardener.js";
import { buildRegisteredGarden, defaultProofDebtCadenceInput, inboxGardenerRunTaskPorts, type GardenBuildContext } from "../src/run-task.js";

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-config-mount-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["state", "plan/tasks.d"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const ctx: GardenBuildContext = {
    config: { root, claudeBin: "/bin/true", overflow: "none" } as GardenBuildContext["config"],
    repoRoot: root, owner: "fixture", repo: "remudero",
    log: (step, extra) => void events.push({ step, extra }), raiseDuplicate: () => "",
  };
  return { ctx, events, root };
}

function garden(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}config-no-sweep-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["state", "plan/tasks.d"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  mkdirSync(join(root, ".remudero"));
  copyFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), join(root, ".remudero", "mounts.yaml"));
  const ts = systemClock.iso();
  const arm = (name: string, rate: number) => ({ arm: name, pipelines: { build: { rate, tasks: 20 } } });
  writeLedger([
    { step: "run.start", run_id: "r1", task_id: "W1-T1", type: "implement", risk: "low", task_class: "src", ts },
    { step: "implement.done", run_id: "r1", model: "sonnet", effort: "high", cost_usd: 3, num_turns: 4, ts },
    { step: "verdict", run_id: "r1", verdict: "merged", cost_usd: 3, ts },
    // A concluded experiment whose Codex arm won, on a host that sets no Codex model: a finding, never an edit.
    { step: "routing.experiment.result", experiment_id: "sol-vs-sonnet55", day: ts.slice(0, 10), ts, result: { status: "concluded", conclusion: "winner", winner: "sol",
      arms: [arm("sonnet", 0.2), arm("sol", 0.9)], differences: { build: { rate: { difference: 0.7, lower: 0.5, upper: 0.9, confidence: 0.95 } } } } },
  ], { dir: join(root, "state") });
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const ctx: GardenBuildContext = {
    config: { root, claudeBin: "/bin/true", overflow: "none" } as GardenBuildContext["config"],
    repoRoot: root, owner: "fixture", repo: "remudero",
    log: (step, extra) => void events.push({ step, extra }), raiseDuplicate: () => "",
  };
  return { root, events, ctx };
}

test("W1-T19802: the registered config garden completes a pass without loading the mount sweep", async (t) => {
  const { root, events, ctx } = garden(t);
  const loaded = join(root, "state", "sweep-loaded");
  mkdirSync(join(root, "scripts"));
  // Loading the script leaves a mark, so a run in the parent or in any worker is seen.
  writeFileSync(join(root, "scripts", "mount-headroom-sweep.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(loaded)}, "x");\nexport function buildMountHeadroomSweep() { return { cells: [] }; }\n`);
  await (await buildRegisteredGarden("config", ctx))();
  assert.equal(events.find((e) => e.step === "config.scorecard")?.extra?.runs, 1, "positive control: the pass read the fixture run");
  assert.equal(existsSync(loaded), false, "nothing loaded the sweep script");
});

test("W1-T19802: the registered config garden still reads concluded experiments with no sweep script in the tree", async (t) => {
  const { events, ctx } = garden(t);
  await (await buildRegisteredGarden("config", ctx))();
  assert.deepEqual(events.filter((e) => e.step === RANDOMISED_FINDING_STEP).map((e) => [e.extra?.evidence_id, e.extra?.setting]),
    [["sol-vs-sonnet55", "workerProviders.codexModel"]]);
  assert.deepEqual(events.filter((e) => /unread|gardener_failed/.test(e.step)), []);
});

test("a config measurement worker that exhausts its heap refuses the measurement and leaves the garden process alive", async (t) => {
  const f = fixture(t);
  const repo = resolve(import.meta.dirname, "..");
  const hungry = join(f.root, "hungry-worker.mjs");
  writeFileSync(hungry, "const retained = [];\nfor (let i = 0; i < 1200; i++) retained.push(new Array(65536).fill(i));\nthrow new Error(`fixture did not exhaust the configured heap: ${retained.length}`);\n");
  const entry = join(f.root, "garden-child.mjs");
  writeFileSync(entry, `
    import { configMeasurementOffLoop } from ${JSON.stringify(pathToFileURL(join(repo, "src/lib/config-gardener.ts")).href)};
    const input = { kind: "randomised", stateDir: ${JSON.stringify(join(f.root, "state"))}, sinceTs: "2026-09-01T00:00:00.000Z" };
    let refused;
    try { await configMeasurementOffLoop(input, new URL(${JSON.stringify(pathToFileURL(hungry).href)})); }
    catch (error) { refused = String(error?.message ?? error); }
    console.log(JSON.stringify({ refused }));
  `);
  const { stdout } = await promisify(execFile)(process.execPath, ["--max-old-space-size=256", "--import", "tsx", entry], {
    cwd: repo, timeout: 30_000, maxBuffer: 64 * 1024,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "" },
  });
  assert.match(JSON.parse(stdout.trim()).refused, /memory limit|out of memory/i, "the real heap refusal is reported, and the process that asked lives on");
});

test("the actual registered Inbox garden defaults off and supplies a governed bounded residual judge", async t => {
  const f = fixture(t), old = process.env.RMD_INBOX_GARDENER_MODE;
  delete process.env.RMD_INBOX_GARDENER_MODE;
  t.after(() => { if (old === undefined) delete process.env.RMD_INBOX_GARDENER_MODE; else process.env.RMD_INBOX_GARDENER_MODE = old; });
  const pass = await buildRegisteredGarden("inbox", f.ctx);
  assert.equal(await pass.due?.(), false);
  await pass();
  assert.equal(f.events.some(e => e.step === "inbox.gardener_pass" && e.extra?.state === "disabled"), true);
  const w = await world(t);
  writeFileSync(w.planPath, readFileSync(w.planPath, "utf8") + "- id: W1-T1200\n  title: Mechanical repair\n  repo: core\n  depends_on: []\n  type: implement\n  verify: auto\n  status: queued\n  acceptance:\n    - claim: missing proof\n      proof: 'grep: missing in src/missing.ts'\n");
  const input = defaultProofDebtCadenceInput(w.root, { readMergeEvidenceLog: () => ({ dump: "", ref: "fixture" }) })!;
  mintProofDebtProposals([{ taskId: "W1-T1200", criterionIndex: 0, cause: "grep-path-absent", claim: "missing", proof: "grep: missing in src/missing.ts" }], () => "plan/tasks.yaml", w.registry, { sourcePermit: input.sourcePermit });
  await w.refresh();
  const instanceBefore = process.env.RMD_INSTANCE_NAME; process.env.RMD_INSTANCE_NAME = "core";
  t.after(() => { if (instanceBefore === undefined) delete process.env.RMD_INSTANCE_NAME; else process.env.RMD_INSTANCE_NAME = instanceBefore; });
  const calls: any[] = [];
  const wired = await inboxGardenerRunTaskPorts({ ...f.ctx, config: { ...f.ctx.config, root: w.root }, repoRoot: w.root, owner: "owner", repo: "core" }, { mount: () => ({ model: "fixture-model", effort: "low", provider: "fixture-provider" } as any),
    githubJson: async () => [], spawn: async options => { calls.push(options); return { text: JSON.stringify({ decision: "mechanical_followup", reason: "normal fleet repair" }) } as any; } });
  await runInboxGardener({ stateDir: join(f.root, "state"), scope: wired.scope, ports: wired.ports, mode: "off" });
  assert.equal(calls.length, 0, "the actual production provider wrapper is never invoked while off");
  const result = await runInboxGardener({ stateDir: w.state, scope: wired.scope, ports: wired.ports, mode: "shadow" });
  assert.equal(result.state, "complete"); assert.equal("judged" in result && result.judged, 1); assert.equal(calls.length, 1);
  await runInboxGardener({ stateDir: w.state, scope: wired.scope, ports: wired.ports, mode: "shadow" });
  assert.equal(calls.length, 1, "unchanged production input cannot spend again");
  assert.equal(calls[0].maxTurns, 1); assert.deepEqual(calls[0].tools, []);
  assert.equal(calls[0].model, "fixture-model"); assert.equal(calls[0].effort, "low"); assert.equal(calls[0].mountProvider, "fixture-provider");
  assert.equal(receiptIdentity(calls[0]).taskId, "INBOX-GARDENER");
  assert.match(calls[0].prompt, /no approval|untrusted/i);
  const missingPin = await inboxGardenerRunTaskPorts({ ...f.ctx, config: { ...f.ctx.config, root: w.root }, repoRoot: w.root, owner: "owner", repo: "core" },
    { readCodeSha: async () => { throw new Error("loaded source unavailable"); }, githubJson: async () => [], spawn: async () => assert.fail("unqualified code cannot spend") });
  const unknown = await runInboxGardener({ stateDir: w.state, scope: missingPin.scope, ports: missingPin.ports, mode: "shadow" });
  assert.equal(unknown.state, "source_partial");
  assert.equal(f.events.some(e => e.step === "inbox.gardener_source_unavailable"), true);

});
