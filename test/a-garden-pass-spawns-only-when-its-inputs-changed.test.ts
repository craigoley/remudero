import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as machine from "#src/lib/machine-filing-judge.js";
import * as registry from "#src/lib/garden-registry.js";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromDateFn, clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { GARDEN_HOURLY_FLAG, GARDEN_PASS_STEP, gardenPacingPath, startGardenOffLoop, type GardenPassSpawn } from "#src/lib/garden-registry.js";
import { evidenceCoverageStatePath } from "#src/lib/evidence-coverage-gardener.js";
import { machineJudgeInputs } from "#src/lib/machine-filing-judge.js";
import { CONFIG_TEND_INTERVAL_MS, configCanariesDue, configCanariesPath } from "#src/lib/config-gardener.js";
import { gardenEffectsPath, gardenPassDue, gardenPendingSignal, gardenPendingWatchPath, gardenStatePath } from "#src/lib/gardener.js";
import { initialGardenState } from "#src/lib/gardener.js";
import { PLAN_GARDEN_CLASSES, PLAN_STATE_AGREEMENT_STEP, planCheapFingerprint, planStateAgreementGarden } from "#src/lib/plan-gardener.js";
import { boardOpenSnapshotPath } from "#src/lib/board-snapshot-cache.js";
import { readOriginMainSha } from "#src/lib/inbox.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildRegisteredGarden, registeredGardenDueProbe, type GardenBuildContext } from "#src/run-task.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// MEASURED 2026-10-01 14:00-15:54Z, after W1-T5114 moved every garden pass into a child process: 322
// garden.pass rows in about two hours (each garden every 3-4 minutes, median 29 s, all exit 0), about 5.4
// garden children alive on average and a host load near 13 on 8 CPUs. The gardener's own "nothing changed"
// skip ran only INSIDE the child, after a full node + tsx boot. The parent now asks first.

const classes = ["a"] as const;
const spec = (cheap: string) => ({ name: "probe", classes, cheapFingerprint: () => cheap });

function stateDir(t: { after: (fn: () => void) => void }, state?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-due-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (state) writeFileSync(gardenStatePath(dir, "probe"), JSON.stringify({ classes: { a: { alpha: 3, beta: 1 } }, ...state }));
  return dir;
}

function spy() {
  const calls: Array<readonly string[]> = [];
  const spawnPass: GardenPassSpawn = async (_name, args) => (calls.push(args), 0);
  return { calls, spawnPass };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function agreementPlanFixture(t: TestContext) {
  const checkout = gitRepo({ scope: t, kind: "plan-state-agreement" });
  const repoRoot = checkout.dir;
  const stateDir = join(repoRoot, "state");
  const publicPlanPath = join(repoRoot, "plan", "tasks.d", "W1-T1-test.yaml");
  const publicRecord = ["- id: W1-T1", "  title: test task W1-T1", "  repo: remudero", "  depends_on: []", "  type: implement", "  status: queued", "  files: [src/lib/example.ts]", ""].join("\n");
  mkdirSync(stateDir);
  mkdirSync(join(repoRoot, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(repoRoot, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(publicPlanPath, publicRecord);
  checkout.git("add", "plan");
  checkout.git("commit", "-qm", "file the public plan");
  return { repoRoot, stateDir, publicPlanPath, publicRecord, ledgerPath: join(stateDir, LEDGER_FILENAME), sha: checkout.git("rev-parse", "HEAD") };
}

test("an unchanged cheap fingerprint spawns no garden child", async (t) => {
  const dir = stateDir(t, { lastCheap: "same" });
  assert.equal(gardenPassDue(spec("same"), { stateDir: dir }), false, "the child would read nothing more");
  const { calls, spawnPass } = spy();
  const out: string[] = [];
  const garden = startGardenOffLoop("plan", 60 * 60 * 1000, { spawnPass, log: (step) => void out.push(step), due: () => gardenPassDue(spec("same"), { stateDir: dir }) });
  t.after(() => garden.stop());
  await settle();
  assert.equal(calls.length, 0, "no child is spawned for a pass that would skip");
  assert.equal(out.filter((s) => s === GARDEN_PASS_STEP).length, 0, "a skipped tick writes no row");
});

test("a changed cheap fingerprint still spawns a garden child", async (t) => {
  const dir = stateDir(t, { lastCheap: "before" });
  assert.equal(gardenPassDue(spec("after"), { stateDir: dir }), true);
  const { calls, spawnPass } = spy();
  const garden = startGardenOffLoop("plan", 60 * 60 * 1000, { spawnPass, log: () => {}, due: () => gardenPassDue(spec("after"), { stateDir: dir }) });
  t.after(() => garden.stop());
  await settle();
  assert.equal(calls.length, 1);
});

test("a garden with a pending PR, waiting effects or no state yet is always due", (t) => {
  const pending = stateDir(t, { lastCheap: "same", pending: { prUrl: "https://github.com/o/r/pull/1", actionClass: "a", baseline: { trials: 0, successes: 0 } } });
  assert.equal(gardenPassDue(spec("same"), { stateDir: pending }), true, "a pending PR's outcome is judged by the pass");
  const effects = stateDir(t, { lastCheap: "same" });
  writeFileSync(gardenEffectsPath(effects, "probe"), "[]");
  assert.equal(gardenPassDue(spec("same"), { stateDir: effects }), true, "overseer verdicts are folded by the pass");
  assert.equal(gardenPassDue(spec("same"), { stateDir: stateDir(t) }), true, "a first pass has no last look to match");
});

test("a garden inside its filing retry wait is not due", (t) => {
  const now = Date.parse("2026-10-01T16:00:00Z");
  const dir = stateDir(t, { lastCheap: "before", filingFailures: { count: 1, lastAt: new Date(now - 60_000).toISOString(), reason: "x" } });
  assert.equal(gardenPassDue(spec("after"), { stateDir: dir, clock: clockFromMillisFn(() => now) }), false);
});

test("an hourly evidence refresh spawns even when the inputs are unchanged", async (t) => {
  const { calls, spawnPass } = spy();
  const garden = startGardenOffLoop("test", 60 * 60 * 1000, { spawnPass, log: () => {}, due: () => false });
  t.after(() => garden.stop());
  await settle();
  assert.deepEqual(calls, [[GARDEN_HOURLY_FLAG]]);
});

test("a due probe that throws spawns the pass, as before the probe existed", async (t) => {
  const { calls, spawnPass } = spy();
  const out: string[] = [];
  const garden = startGardenOffLoop("plan", 60 * 60 * 1000, { spawnPass, log: (step) => void out.push(step), due: () => { throw new Error("state unreadable"); } });
  t.after(() => garden.stop());
  await settle();
  assert.equal(calls.length, 1, "the child runs and logs the failure itself");
});

test("the daemon builds each spec garden's due probe from the same registry", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-due-registry-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = { config: { root: dir }, repoRoot: process.cwd(), owner: "o", repo: "r", log: () => {}, raiseDuplicate: () => "" } as unknown as GardenBuildContext;
  for (const name of ["plan", "export"] as const) {
    const pass = await buildRegisteredGarden(name, ctx);
    assert.equal(typeof pass.due, "function", `${name} exposes its due probe`);
    assert.equal(pass.due!(), true, `${name} with no state yet is due`);
  }
});

test("the daemon wires both low-yield gardens to the persistent pacing probe", async (t) => {
  const fixture = (await import("#test/helpers/git-repo.js")).gitRepo({ kind: "low-yield-production-probe" });
  t.after(() => fixture.cleanup());
  const dir = join(fixture.dir, "state");
  mkdirSync(dir);
  const registry = await import("#src/lib/garden-registry.js");
  const ctx = { config: { root: fixture.dir }, repoRoot: fixture.dir, owner: "o", repo: "r", log: () => {}, raiseDuplicate: () => "" } as unknown as GardenBuildContext;
  for (const name of ["host-resource", "flow-remedy"] as const) {
    const pass = await buildRegisteredGarden(name, ctx);
    assert.equal(typeof pass.due, "function", `${name} has real production wiring`);
    registry.recordGardenPacing(dir, name, true, { inputs: "recorded" });
    assert.equal(pass.due!(), false, "the floor holds even when the real input reader sees a different stamp");
  }
});

test("the daemon's due probe answers from the built garden and is due until it is built", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-due-probe-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = { config: { root: dir }, repoRoot: process.cwd(), owner: "o", repo: "r", log: () => {}, raiseDuplicate: () => "" } as unknown as GardenBuildContext;
  const due = registeredGardenDueProbe("plan", ctx);
  assert.equal(due(), true, "before the garden is built the tick spawns, as it always has");
  await settle();
  assert.equal(due(), true, "a plan garden with no state yet is due");
  const overseer = registeredGardenDueProbe("overseer", ctx);
  await settle();
  assert.equal(overseer(), true, "a garden with no due probe of its own always spawns");
});

test("W1-T13593 criterion 3: the daily shadow row uses both catalogs and survives ledger rotation without creating a file", async (t) => {
  const w = agreementPlanFixture(t);
  let now = new Date("2026-01-10T23:59:00Z");
  const clock = clockFromDateFn(() => now);
  const opsPin = "a".repeat(40);
  const readOps = () => ({ outcome: "ok" as const, pin: opsPin, tasks: [{
    id: "OPS-T2", title: "ops test", repo: "remudero", depends_on: [], type: "implement" as const, status: "done" as const,
    verify: "auto" as const, risk: "medium" as const, attempts: 0, files: ["src/lib/example.ts"],
  }], shards: new Map(), sources: new Map() });
  const makePass = () => planStateAgreementGarden({ ...w, clock }, readOps,
    () => ({ isMerged: (task) => task.id === "W1-T1", depsUnobservable: (id) => id === "OPS-T2" ? "offline" : undefined }),
    (fields) => appendLedger(w.ledgerPath, { run_id: "garden-test", task_id: "DAEMON", step: PLAN_STATE_AGREEMENT_STEP, ...fields }, { clock }));
  appendLedger(w.ledgerPath, {
    run_id: "correction-test", task_id: "W1-T1", step: "correction.provenance", actual_pr_url: "https://github.com/acme/remudero/pull/1",
  }, { clock });

  const pass = makePass();
  assert.equal(await pass.due(), true);
  await Promise.all([pass.run(), pass.run()]);
  assert.equal(await pass.due(), false);
  const rows = readFileSync(w.ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  const row = rows[1]!;
  assert.equal(row.step, "plan.state_agreement");
  assert.equal(row.mode, "shadow");
  assert.equal(row.plan_sha, w.sha);
  assert.equal(row.ops_plan_sha, opsPin);
  assert.deepEqual(row.counts, { agree: 0, open_but_credited: 1, closed_but_uncredited: 0, unobservable: 1 });
  assert.deepEqual(row.samples, { agree: [], open_but_credited: ["W1-T1"], closed_but_uncredited: [], unobservable: ["OPS-T2"] });
  assert.deepEqual((await import("node:fs")).readdirSync(w.stateDir), [LEDGER_FILENAME]);
  assert.equal(readFileSync(w.publicPlanPath, "utf8"), w.publicRecord);

  const rotation = join(w.stateDir, "ledger.2026-01-10T23-59-30-000Z.ndjson");
  renameSync(w.ledgerPath, rotation);
  const restarted = makePass();
  assert.equal(await restarted.due(), false);
  await restarted.run();
  assert.deepEqual((await import("node:fs")).readdirSync(w.stateDir), ["ledger.2026-01-10T23-59-30-000Z.ndjson"]);

  now = new Date("2026-01-11T00:01:00Z");
  assert.equal(await restarted.due(), true);
  await restarted.run();
  const nextDay = readFileSync(w.ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(nextDay.length, 1);
  assert.equal(nextDay[0]!.day, "2026-01-11");
});

test("a resolver exception records one unknown shadow result without counts", async (t) => {
  const w = agreementPlanFixture(t);
  const clock = fixedClock(Date.parse("2026-01-10T23:59:00Z"));
  const rows: Array<Record<string, unknown>> = [];
  const pass = planStateAgreementGarden({ ...w, clock }, () => ({ outcome: "off" }), () => ({
    isMerged: () => { throw new Error("merge evidence unreadable"); }, depsUnobservable: () => undefined,
  }), (fields) => rows.push(fields));
  await pass.run();
  await pass.run();
  assert.deepEqual(rows, [{
    day: "2026-01-10", mode: "shadow", plan_sha: w.sha, ops_catalog: "off", status: "UNKNOWN", reason: "merge evidence unreadable",
  }]);
});

test("an unreadable receipt source holds the census until the ledger is readable", async (t) => {
  const w = agreementPlanFixture(t);
  const archive = join(w.stateDir, "ledger.2026-01-10T23-59-30-000Z.ndjson.gz");
  writeFileSync(archive, "unreadable archive");
  const fields: Array<Record<string, unknown>> = [];
  const pass = planStateAgreementGarden({ ...w, clock: fixedClock(Date.parse("2026-01-10T23:59:00Z")) },
    () => ({ outcome: "off" }), () => ({ isMerged: () => false, depsUnobservable: () => undefined }), (row) => fields.push(row));
  assert.equal(await pass.due(), false);
  await pass.run();
  assert.equal(fields.length, 0);

  const inaccessibleDir = planStateAgreementGarden({ ...w, stateDir: archive }, () => ({ outcome: "off" }),
    () => ({ isMerged: () => false, depsUnobservable: () => undefined }), (row) => fields.push(row));
  assert.equal(await inaccessibleDir.due(), false);
  renameSync(archive, join(w.repoRoot, "unreadable-archive"));
  assert.equal(await pass.due(), true);
  await pass.run();
  assert.equal(fields.length, 1);
});

test("the registered plan garden records live merge credit without writing a cache", async (t) => {
  const fixture = gitRepo({ kind: "plan-state-agreement-live" });
  t.after(() => fixture.cleanup());
  const repoRoot = fixture.dir;
  const stateDir = join(repoRoot, "state");
  const config = { root: repoRoot, claudeBin: "/bin/true" };
  mkdirSync(stateDir);
  mkdirSync(join(repoRoot, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(repoRoot, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(repoRoot, "plan", "tasks.d", "W1-T1-test.yaml"), [
    "- id: W1-T1", "  title: test task W1-T1", "  repo: remudero", "  depends_on: []",
    "  type: implement", "  status: queued", "  files: [src/lib/example.ts]", "",
  ].join("\n"));
  fixture.git("add", "plan");
  fixture.git("commit", "-qm", "file the public plan");
  mkdirSync(join(repoRoot, ".config", "remudero"), { recursive: true });
  writeFileSync(join(repoRoot, ".config", "remudero", "config.json"), JSON.stringify(config));
  writeFileSync(gardenStatePath(stateDir, "plan"), JSON.stringify({
    ...initialGardenState(PLAN_GARDEN_CLASSES), lastCheap: planCheapFingerprint(repoRoot, stateDir),
  }));
  const mergedAt = "2026-01-10T23:59:00Z";
  const mergedPr = {
    number: 1, html_url: "https://github.com/acme/remudero/pull/1", title: "implement W1-T1",
    state: "closed", merged_at: mergedAt, updated_at: mergedAt, body: "Remudero-Task: W1-T1",
    head: { ref: "run-W1-T1-1768089540000", sha: "a".repeat(40) },
  };
  const pass = await buildRegisteredGarden("plan", {
    config, repoRoot, owner: "acme", repo: "remudero", raiseDuplicate: () => { throw new Error("unexpected escalation"); },
    log: (step, fields) => writeFileSync(join(stateDir, LEDGER_FILENAME), `${JSON.stringify({ step, ...fields })}\n`, { flag: "a" }),
  });
  assert.equal(await pass.due!(), true);
  const calls = await withGhShim([
    { when: "api repos/acme/remudero/pulls?state=open", stdout: "[]" },
    { when: "api repos/acme/remudero/pulls?state=closed", stdout: JSON.stringify([mergedPr]) },
  ], async (shim) => {
    await pass();
    return shim.calls();
  });
  assert.ok(calls.some((call) => call.includes("/pulls?state=closed")), "the real gateway fetched closed PRs");
  assert.equal(await pass.due!(), false);
  const rows = readFileSync(join(stateDir, LEDGER_FILENAME), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].step, PLAN_STATE_AGREEMENT_STEP);
  assert.deepEqual(rows[0].counts, { agree: 0, open_but_credited: 1, closed_but_uncredited: 0, unobservable: 0 });
  assert.deepEqual((await import("node:fs")).readdirSync(stateDir).sort(), [LEDGER_FILENAME, "plan-gardener.json"]);
});

test("config is due only while an active canary's tend interval has elapsed", (t) => {
  const now = Date.parse("2026-10-01T16:00:00Z");
  const clock = clockFromMillisFn(() => now);
  const dir = stateDir(t);
  const write = (state: string, lastTendMs?: number) =>
    writeFileSync(configCanariesPath(dir), JSON.stringify({ canaries: [{ promotion: { state } }], ...(lastTendMs === undefined ? {} : { lastTendMs }) }));
  assert.equal(configCanariesDue(dir, clock), false, "no canaries, nothing to tend");
  write("rolled_back");
  assert.equal(configCanariesDue(dir, clock), false, "a finished canary needs no tending");
  write("shadow");
  assert.equal(configCanariesDue(dir, clock), true, "an active canary never tended is due");
  write("shadow", now - 60_000);
  assert.equal(configCanariesDue(dir, clock), false, "tended a minute ago, not due");
  write("shadow", now - CONFIG_TEND_INTERVAL_MS);
  assert.equal(configCanariesDue(dir, clock), true, "its tend interval has elapsed");
});

test("the daemon builds due probes for evidence-coverage, selector-shadow and machine-judge", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-due-paced-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const ctx = { config: { root }, repoRoot: process.cwd(), owner: "o", repo: "r", log: () => {}, raiseDuplicate: () => "" } as unknown as GardenBuildContext;
  for (const name of ["evidence-coverage", "selector-shadow", "machine-judge"] as const) {
    const pass = await buildRegisteredGarden(name, ctx);
    assert.equal(typeof pass.due, "function", `${name} exposes a due probe`);
    assert.equal(await pass.due!(), true, `${name} with nothing recorded is due`);
  }
  writeFileSync(evidenceCoverageStatePath(stateDir), JSON.stringify({ version: 1, cells: {}, lastPassAt: new Date().toISOString() }));
  assert.equal((await buildRegisteredGarden("evidence-coverage", ctx)).due!(), false, "measured just now");
  const judge = await buildRegisteredGarden("machine-judge", ctx);
  writeFileSync(gardenPacingPath(stateDir, "machine-judge"), JSON.stringify({
    lastPassAt: new Date(Date.now() - 60_000).toISOString(), lastNewAt: new Date(Date.now() - 3_600_000).toISOString(),
    inputs: machineJudgeInputs(process.cwd(), stateDir, "origin/main"),
  }));
  assert.equal(await judge.due!(), false, "nothing new for an hour, and the inputs are unchanged");
  writeFileSync(join(stateDir, "operator-releases.json"), JSON.stringify({ releases: { "W1-T1": "2026-10-09T12:00:00Z" } }));
  assert.equal(await judge.due!(), true, "an operator release is judged now");
});

test("the daemon's export garden paces a pending PR on the board's open-PR snapshot", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-due-pending-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const prUrl = "https://github.com/o/r/pull/9";
  const ctx = { config: { root: dir }, repoRoot: process.cwd(), owner: "o", repo: "r", log: () => {}, raiseDuplicate: () => "" } as unknown as GardenBuildContext;
  const pass = await buildRegisteredGarden("export", ctx);
  writeFileSync(gardenStatePath(stateDir, "export"), JSON.stringify({ classes: { "delete-unreferenced-export": { alpha: 3, beta: 1 } }, lastCheap: "none",
    pending: { prUrl, actionClass: "delete-unreferenced-export", baseline: { trials: 0, successes: 0 } } }));
  const snapshot = (head: string) => {
    const path = boardOpenSnapshotPath(dir, "o", "r");
    mkdirSync(dirname(path), { recursive: true });
    const rows = [{ number: 9, url: prUrl, state: "OPEN", headRefName: "b", headRefOid: head, body: "", title: "t", updatedAt: `u-${head}`, autoMergeRequest: null }];
    writeFileSync(path, JSON.stringify({ type: "board-open-snapshot", schema: 1, repository: "o/r", savedAt: new Date().toISOString(), rows }));
    return gardenPendingSignal(prUrl, rows, readOriginMainSha(process.cwd()));
  };
  const now = Date.now();
  writeFileSync(gardenPendingWatchPath(stateDir, "export"), JSON.stringify({ prUrl, signal: snapshot("aaa"),
    lastPassAt: new Date(now).toISOString(), quietSince: new Date(now - 3_600_000).toISOString() }));
  assert.equal(pass.due!(), false, "a quiet pending PR whose snapshot row has not moved is not due");
  snapshot("bbb");
  assert.equal(pass.due!(), true, "a moved head in the daemon's own snapshot makes it due");
});

function daemonInputFixture(t: { after: (fn: () => void) => void }) {
  const repo = gitRepo({ kind: "async-daemon-inputs" });
  t.after(() => repo.cleanup());
  for (const area of ["src", "scripts", "plan", "state"]) mkdirSync(join(repo.dir, area), { recursive: true });
  writeFileSync(join(repo.dir, ".gitignore"), "state/\n");
  writeFileSync(join(repo.dir, "src/input.ts"), "export const input = 1;\n");
  writeFileSync(join(repo.dir, "scripts/unicode.json"), '{"text":"café 🐾"}\n');
  writeFileSync(join(repo.dir, "scripts/example-baseline.json"), "{}\n");
  writeFileSync(join(repo.dir, "plan/policy.yaml"), "rules: []\n");
  repo.git("add", ".gitignore", "src", "scripts", "plan");
  repo.git("commit", "-m", "fixture: daemon input readers");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { repo, stateDir: join(repo.dir, "state") };
}

async function withoutSyncChildren<T>(run: () => Promise<T>): Promise<{ value: T; beats: number }> {
  const names = ["execFileSync", "execSync", "spawnSync"] as const;
  const original = Object.fromEntries(names.map((name) => [name, childProcess[name]]));
  for (const name of names) childProcess[name] = (() => { throw new Error("synchronous child was reached"); }) as never;
  syncBuiltinESMExports();
  let beats = 0;
  const timer = setInterval(() => beats++, 1);
  try { return { value: await run(), beats }; }
  finally {
    clearInterval(timer);
    for (const name of names) childProcess[name] = original[name] as never;
    syncBuiltinESMExports();
  }
}

test("daemon input reads: the real machine stamp and registered due probe avoid sync git and retain release and unreadable states", async (t) => {
  const { repo, stateDir } = daemonInputFixture(t);
  const sync = machine.machineJudgeInputs(repo.dir, stateDir);
  const result = await withoutSyncChildren(() => machine.machineJudgeInputsAsync(repo.dir, stateDir));
  assert.equal(result.value, sync);
  assert.ok(result.beats > 0);
  const now = Date.now();
  writeFileSync(registry.gardenPacingPath(stateDir, "machine-judge"), JSON.stringify({ inputs: sync,
    lastPassAt: new Date(now).toISOString(), lastNewAt: new Date(now - 3_600_000).toISOString() }));
  const ctx = { config: { root: repo.dir }, repoRoot: repo.dir, owner: "fixture", repo: "fixture", log: () => {}, raiseDuplicate: () => "" } as unknown as GardenBuildContext;
  const pass = await buildRegisteredGarden("machine-judge", ctx);
  const held = await withoutSyncChildren(async () => await pass.due!());
  assert.equal(held.value, false);
  writeFileSync(join(stateDir, "operator-releases.json"), "{}\n");
  const changed = await withoutSyncChildren(async () => await pass.due!());
  assert.equal(changed.value, true);
  assert.equal(await machine.machineJudgeInputsAsync(join(repo.dir, "missing"), stateDir), machine.machineJudgeInputs(join(repo.dir, "missing"), stateDir));
});
