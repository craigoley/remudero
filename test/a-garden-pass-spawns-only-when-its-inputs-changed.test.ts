import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as machine from "#src/lib/machine-filing-judge.js";
import * as registry from "#src/lib/garden-registry.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AFTER_CHECK_SCORECARD_STEP, AFTER_CHECK_VERDICT_STEP } from "#src/lib/after-check.js";
import { clockFromMillisFn, fixedClock, systemClock } from "#src/lib/clock.js";
import { listFeedback } from "#src/lib/feedback.js";
import { overlayQueuedFeedbackEntries } from "#src/lib/feedback-landing.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { GARDEN_HOURLY_FLAG, GARDEN_PASS_STEP, gardenPacingPath, startGardenOffLoop, type GardenPassSpawn } from "#src/lib/garden-registry.js";
import { evidenceCoverageStatePath } from "#src/lib/evidence-coverage-gardener.js";
import { machineJudgeInputs } from "#src/lib/machine-filing-judge.js";
import { CONFIG_TEND_INTERVAL_MS, configCanariesDue, configCanariesPath } from "#src/lib/config-gardener.js";
import { gardenEffectsPath, gardenPassDue, gardenPendingSignal, gardenPendingWatchPath, gardenStatePath } from "#src/lib/gardener.js";
import { initialGardenState } from "#src/lib/gardener.js";
import { PLAN_GARDEN_CLASSES, PLAN_STATE_AGREEMENT_STEP, planCheapFingerprint } from "#src/lib/plan-gardener.js";
import { boardOpenSnapshotPath } from "#src/lib/board-snapshot-cache.js";
import { readOriginMainSha } from "#src/lib/inbox.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildRegisteredGarden, registeredGardenDueProbe, type GardenBuildContext } from "#src/run-task.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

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
  assert.deepEqual(rows.map((row) => row.step), [PLAN_STATE_AGREEMENT_STEP, AFTER_CHECK_SCORECARD_STEP]);
  assert.deepEqual(rows[0].counts, { agree: 0, open_but_credited: 1, closed_but_uncredited: 0, unobservable: 0 });
  assert.deepEqual((await import("node:fs")).readdirSync(stateDir).sort(), ["after-checks.json", LEDGER_FILENAME, "plan-gardener.json"]);
});

test("W1-T18047 criterion 6: the plan garden reports how many merged records were measured", async (t) => {
  const fixture = gitRepo({ kind: "after-check-garden" });
  t.after(() => fixture.cleanup());
  const root = fixture.dir;
  const stateDir = join(root, "state");
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;
  const iso = (ms: number): string => fixedClock(ms).iso();
  // Rows of one step: evenly over the 7 days before the merge, and over the 7 days that start 12 hours after it.
  const rows = (step: string, before: number, after: number): Array<Record<string, unknown>> => ([[mergedMs - 7 * DAY, before], [mergedMs + 12 * HOUR, after]] as const)
    .flatMap(([from, n]) => Array.from({ length: n }, (_, i) => ({ ts: iso(from + Math.floor(((i + 0.5) * 7 * DAY) / n)), step })));
  const mergedMs = Math.floor((systemClock.now() - 9 * DAY) / HOUR) * HOUR;
  for (const [id, check] of [["W1-T1", "  after_check: {step: build.refused}\n"], ["W1-T2", ""], ["W1-T3", ""]] as const) {
    writeFileSync(join(root, "plan", "tasks.d", `${id}-x.yaml`), `- id: ${id}\n  title: "${id}"\n  repo: remudero\n  depends_on: []\n  type: implement\n  status: queued\n  files: [src/${id}.ts]\n${check}`);
  }
  fixture.git("add", "plan");
  fixture.git("commit", "-qm", "file three tasks\n\nRemudero-Task: W1-T3");
  for (const id of ["W1-T1", "W1-T2"]) {
    writeFileSync(join(root, "src", `${id}.ts`), "export {};\n");
    fixture.git("add", "src");
    fixture.git("commit", "-qm", `fix: ${id}\n\nRemudero-Task: ${id}`, "--date", iso(mergedMs));
    fixture.git("-c", "rebase.autoStash=false", "rebase", "-q", "--committer-date-is-author-date", "HEAD~1");
  }
  writeLedger([...rows("build.refused", 20, 1), ...Array.from({ length: 24 }, (_, i) => rows(`other.step_${i}`, 20, 20)).flat()], { dir: stateDir });
  writeFileSync(gardenStatePath(stateDir, "plan"), JSON.stringify({ ...initialGardenState(PLAN_GARDEN_CLASSES), lastCheap: planCheapFingerprint(root, stateDir) }));
  const written: Array<Record<string, unknown>> = [];
  const garden = await buildRegisteredGarden("plan", { config: { root, claudeBin: "/bin/true" }, repoRoot: root, owner: "acme", repo: "remudero",
    raiseDuplicate: () => { throw new Error("unexpected escalation"); }, log: (step, fields) => void written.push({ step, ...fields }) });
  assert.equal(await garden.due!(), true);
  await withGhShim([{ when: "api repos/acme/remudero/pulls?state=open", stdout: "[]" }, { when: "api repos/acme/remudero/pulls?state=closed", stdout: "[]" }], async () => garden());
  const { day, ...report } = written.find((r) => r.step === AFTER_CHECK_SCORECARD_STEP)!;
  assert.match(String(day), /^\d{4}-\d\d-\d\d$/);
  assert.deepEqual(report, { step: AFTER_CHECK_SCORECARD_STEP, window_days: 30, merged: 2, named: 1, unnamed: 1, waiting: 0, fell: 1, fell_shared: 0, did_not_fall: 0, appeared: 0, never_ran: 0, not_measured: 1, not_measured_why: { "no-step-named": 1 } },
    "W1-T3 was only filed, not merged");
  assert.deepEqual(written.filter((r) => r.step === AFTER_CHECK_VERDICT_STEP).map((r) => [r.checked_task, r.verdict]), [["W1-T1", "fell"]]);
  assert.equal(await garden.due!(), false);
});

test("after-check: the daemon's plan garden stages the incident for triage, and never a second open one", async (t) => {
  const fixture = gitRepo({ kind: "after-check-never-ran" });
  t.after(() => fixture.cleanup());
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;
  const iso = (ms: number): string => fixedClock(ms).iso();
  type Row = Record<string, unknown>;
  const root = fixture.dir;
  const stateDir = join(root, "state");
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  const mergedMs = Math.floor((systemClock.now() - 3 * DAY) / HOUR) * HOUR + 10 * 60_000;
  writeFileSync(join(root, "plan", "tasks.d", "W1-T1-x.yaml"), "- id: W1-T1\n  title: \"W1-T1\"\n  repo: remudero\n  depends_on: []\n  type: implement\n  status: queued\n" +
    "  files: [src/a.ts]\n  after_check: {step: build.gate, has: [hosted_outcome], appears_when: {step: build.gate}}\n");
  fixture.git("add", "plan");
  fixture.git("commit", "-qm", "file one task");
  writeFileSync(join(root, "src", "a.ts"), "export {};\n");
  fixture.git("add", "src");
  fixture.git("commit", "-qm", "feat: a gate\n\nRemudero-Task: W1-T1", "--date", iso(mergedMs));
  fixture.git("-c", "rebase.autoStash=false", "rebase", "-q", "--committer-date-is-author-date", "HEAD~1");
  writeLedger(Array.from({ length: 264 }, (_, i) => ({ ts: iso(mergedMs - 8 * DAY + i * HOUR + 60_000), step: "build.gate" })), { dir: stateDir });
  const day = async (): Promise<Row[]> => {
    writeFileSync(gardenStatePath(stateDir, "plan"), JSON.stringify({ ...initialGardenState(PLAN_GARDEN_CLASSES), lastCheap: planCheapFingerprint(root, stateDir) }));
    const written: Row[] = [];
    const garden = await buildRegisteredGarden("plan", { config: { root, claudeBin: "/bin/true" }, repoRoot: root, owner: "acme", repo: "remudero",
      raiseDuplicate: () => { throw new Error("unexpected escalation"); }, log: (step, fields) => void written.push({ step, ...fields }) });
    await withGhShim([{ when: "api repos/acme/remudero/pulls?state=open", stdout: "[]" }, { when: "api repos/acme/remudero/pulls?state=closed", stdout: "[]" }], async () => garden());
    return written;
  };
  const staged = () => overlayQueuedFeedbackEntries(listFeedback(root), root).filter((e) => e.id.startsWith("after-check-"));

  assert.equal((await day()).find((r) => r.step === AFTER_CHECK_VERDICT_STEP)?.verdict, "never_ran");
  assert.equal(staged().length, 1);
  assert.match(staged()[0]!.raw, /W1-T1 merged and has never run/);
  assert.match(readFileSync(join(stateDir, "after-checks.json"), "utf8"), /never_ran/);

  writeFileSync(join(stateDir, "after-checks.json"), JSON.stringify({ judged: {} }));
  await day();
  assert.equal(staged().length, 1, "a lost state file judges again and files nothing twice");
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
