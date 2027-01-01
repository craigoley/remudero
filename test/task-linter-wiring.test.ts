import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runTask, lintPlanCommand, HANDLERS, type LintPlanStatusDeps } from "../src/run-task.js";
import { assertLintClean } from "../src/lib/task-linter.js";
import { loadPlan } from "../src/lib/plan.js";
import type { Config } from "../src/lib/config.js";
import type { GitHub } from "../src/lib/status.js";
import type { spawnWorker } from "../src/lib/worker.js";
import { fakeGitHub } from "./helpers/fake-github.js";
import { gitRepo, type GitRepo } from "./helpers/git-repo.js";

const runTaskSrc = readFileSync(fileURLToPath(new URL("../src/cli/commands/run-task-verb.ts", import.meta.url)), "utf8");
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLAN_PORCELAIN_BEFORE = captureBeforeSnapshot(() => execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain", "--", "plan/"], { encoding: "utf8" }));

// ── §5C Layer A pre-dispatch guard is WIRED into the run path (W1-T20c) ───────

test("the run path INVOKES assertLintClean right after assertRunnable (the pre-dispatch guard is wired, not just implemented)", () => {
  assert.match(runTaskSrc, /assertLintClean\(/, "run-task.ts must call assertLintClean");
  assert.match(runTaskSrc, /TaskLintError/, "run-task.ts must convert a failing lint into a terminal verdict");
  // W1-T3216 added a fourth argument (the operator-released set), so the needle drops the closing
  // paren rather than pinning an argument list this test has no opinion about. What it guards is
  // the ORDER of the two guards, and that is unchanged.
  const assertRunnableIdx = runTaskSrc.indexOf("assertRunnable(plan, task, isMerged");
  const lintIdx = runTaskSrc.indexOf("assertLintClean(");
  assert.ok(assertRunnableIdx >= 0, "assertRunnable must be called");
  assert.ok(lintIdx > assertRunnableIdx, "the lint guard must run AFTER assertRunnable (unmet-deps/blocked/verify:human are checked first)");
});

test("the lint guard runs BEFORE the inflight lock and BEFORE any worktree/worker work — no spawn on a linter-failing task", () => {
  const lintIdx = runTaskSrc.indexOf("assertLintClean(");
  const inflightIdx = runTaskSrc.indexOf("acquireInflightLock(");
  const worktreeAddIdx = runTaskSrc.indexOf("await worktreeAddAsync(");
  const reconIdx = runTaskSrc.indexOf('"recon worker"');
  assert.ok(lintIdx >= 0, "assertLintClean must be called somewhere in run-task.ts");
  assert.ok(lintIdx < inflightIdx, "the lint guard must precede the inflight lock");
  assert.ok(lintIdx < worktreeAddIdx, "the lint guard must precede worktreeAdd (repo/worktree setup)");
  assert.ok(lintIdx < reconIdx, "the lint guard must precede the recon worker spawn");
});

// ── CRITERION 5 (BEHAVIORAL, injected-exec): rmd run-task REFUSES a linter-failing ────────
// task with blocked_illformed and NEVER spawns; a clean task passes the guard. This drives
// the REAL runTask dispatch path through injected seams (spawn + github) — not a source grep.

/** A fixture plan: TST-BAD trips the sizing linter (3 subsystems @ risk medium); TST-OK is clean. */
const FIXTURE_PLAN = `- id: TST-BAD
  title: "malformed — spans three subsystems at medium risk (sizing block)"
  repo: remudero
  depends_on: []
  type: implement
  design: |
    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve
  verify: auto
  risk: medium
  origin: architect
  files: [src/lib/daemon.ts, src/lib/launchd.ts, src/lib/review.ts]
  acceptance:
    - claim: "does the thing"
      proof: "unit test test/foo.test.ts asserts the thing"
  status: queued
  attempts: 0
- id: TST-OK
  title: "clean — one subsystem, observable proof, origin present"
  repo: remudero
  depends_on: []
  type: implement
  design: |
    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve
  verify: auto
  risk: medium
  origin: architect
  files: [src/lib/daemon.ts]
  acceptance:
    - claim: "does the thing"
      proof: "unit test test/daemon.test.ts asserts the thing"
  status: queued
  attempts: 0
- id: TST-WARN
  title: "clean sizing; the proof PARSES but names no resolvable artifact (W1-T101 warn rollout)"
  repo: remudero
  depends_on: []
  type: implement
  design: |
    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve
  verify: auto
  risk: medium
  origin: architect
  files: [src/lib/daemon.ts]
  acceptance:
    - claim: "does the thing"
      proof: "unit test: a seeded fixture, an injected clock, and a recorded verdict all agree"
  status: queued
  attempts: 0
- id: TST-PROSE
  title: "clean sizing, but the proof is free prose that can never execute (impl-AK: dialect BLOCKS)"
  repo: remudero
  depends_on: []
  type: implement
  design: |
    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve
  verify: auto
  risk: medium
  origin: architect
  files: [src/lib/daemon.ts]
  acceptance:
    - claim: "the daemon keeps polling after a failed tick"
      proof: "unit test: test/daemon.test.ts asserts the poll loop survives a failed tick"
    - claim: "the operator can see why a tick failed"
      proof: "the board visibly shows the failed tick when you look at it"
  status: queued
  attempts: 0
- id: TST-FWD
  title: "clean sizing; the proof FORWARD-REFERENCES a test file its own PR will create"
  repo: remudero
  depends_on: []
  type: implement
  design: |
    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve
  verify: auto
  risk: medium
  origin: architect
  files: [src/lib/daemon.ts]
  acceptance:
    - claim: "does the thing"
      proof: "unit test: test/impl-ak-not-yet-created.test.ts"
  status: queued
  attempts: 0
`;

/** An offline GitHub gateway: projectPlan runs with zero network round-trips. */
const OFFLINE_GITHUB: GitHub = {
  prByRef: () => null,
  findMergedByTrailer: () => null,
  headRefName: () => undefined,
  prBody: () => undefined,
};

function fixturePlanPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-lint-wiring-"));
  const planPath = join(dir, "tasks.yaml");
  writeFileSync(planPath, FIXTURE_PLAN);
  return planPath;
}

test("CRITERION 5 (behavioral): a linter-failing task -> verdict=blocked_illformed, costUsd 0, and the injected worker-spawn is NEVER called", async () => {
  const planPath = fixturePlanPath();
  const configRoot = mkdtempSync(join(tmpdir(), "rmd-lint-root-"));
  const config: Config = { claudeBin: "/bin/true", root: configRoot, installRoot: process.cwd() };

  let spawnCalls = 0;
  // A spawn stub that COUNTS calls and hard-fails if ever reached — a linter-failing
  // task must return before any worker is spawned. Typed as the real spawnWorker.
  const spawn = (async () => {
    spawnCalls++;
    throw new Error("spawn must never run for a linter-failing task");
  }) as typeof spawnWorker;

  const res = await runTask("TST-BAD", {
    skipGitSync: true, // fixture plan is read literally, no git fetch
    planPath,
    config,
    github: OFFLINE_GITHUB, // projectPlan runs offline
    spawn, // the recon/first worker-spawn is routed through this
  });

  assert.equal(res.verdict, "blocked_illformed", "a linter-failing task is REFUSED with a terminal blocked_illformed verdict");
  assert.equal(res.costUsd, 0, "no cost is incurred — the run never reached a worker");
  assert.equal(spawnCalls, 0, "the injected worker-spawn was NEVER called (no lock, no worktree, no worker)");
});

test("CRITERION 5 (behavioral): a CLEAN task PASSES the pre-dispatch guard (assertLintClean does not throw), while the malformed one throws", () => {
  const plan = loadPlan(fixturePlanPath());
  // assertLintClean is the EXACT guard runTask invokes at dispatch (run-task.ts).
  assert.doesNotThrow(() => assertLintClean(plan.byId.get("TST-OK")!), "a clean task must pass the guard");
  assert.throws(() => assertLintClean(plan.byId.get("TST-BAD")!), /lint|violation/i, "the malformed task must be refused by the same guard");
});

// ── W1-T101: the proof-resolvability warn rollout is REAL at the pre-dispatch call site ──
// (not just implemented in the linter) — a task whose only violation is an unresolvable
// dialect-prefixed proof passes assertLintClean (demoted to warn, same convention proof-dialect
// already established) AND the pre-dispatch loop LOGS it via `log("lint.warned", ...)` before
// falling through to the rest of the dispatch path.

test("CRITERION 5 (behavioral): a proof-resolvability-only violation WARNS (never refuses) at pre-dispatch, and the warning is ledgered", async () => {
  const planPath = fixturePlanPath();
  const configRoot = mkdtempSync(join(tmpdir(), "rmd-lint-root-"));
  const config: Config = { claudeBin: "/bin/true", root: configRoot, installRoot: process.cwd() };

  // Pre-seed a LIVE (this process' own pid) in-flight lock for TST-WARN so runTask refuses
  // with blocked_inflight right after the lint gate — proving the lint guard (and its warn
  // logging) already ran and PASSED without ever reaching a real worktree/worker spawn.
  const inflightDir = join(configRoot, "state", "inflight");
  mkdirSync(inflightDir, { recursive: true });
  writeFileSync(
    join(inflightDir, "TST-WARN.lock"),
    JSON.stringify({ pid: process.pid, run_id: "pre-existing-run", host: "test-host", startedAt: new Date().toISOString() }),
  );

  let spawnCalls = 0;
  const spawn = (async () => {
    spawnCalls++;
    throw new Error("spawn must never run once the pre-seeded inflight lock refuses the run");
  }) as typeof spawnWorker;

  const res = await runTask("TST-WARN", {
    skipGitSync: true,
    planPath,
    config,
    github: OFFLINE_GITHUB,
    spawn,
  });

  assert.equal(res.verdict, "blocked_inflight", "the lint gate must PASS (warn, not block) so the run reaches the inflight-lock check next");
  assert.equal(spawnCalls, 0, "the pre-seeded inflight lock refuses before any worker is spawned");

  const ledgerLines = readFileSync(join(configRoot, "state", "ledger.ndjson"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const warned = ledgerLines.find((l) => l.step === "lint.warned" && l.check === "proof-resolvability");
  assert.ok(warned, "the pre-dispatch loop must ledger a lint.warned line for the demoted proof-resolvability violation");
  assert.match(warned.message, /names no resolvable/, "the ledgered warning carries the linter's own remedy message");
});

test("blocked_illformed is a recognized terminal verdict on RunResult", () => {
  assert.match(runTaskSrc, /"blocked_illformed"/);
});

// ── impl-AK: proofDialect BLOCKS pre-dispatch; proofResolvability STAYS demoted ──────────
//
// The two halves of this section are deliberately asymmetric and must stay that way:
//   • a proof that cannot PARSE (free prose / a near-miss prefix) is REFUSED before the
//     in-flight lock — no lock, no worktree, no worker, cost 0;
//   • a proof that DOES parse but names no artifact resolvable TODAY still DISPATCHES,
//     because a queued task's proof legitimately forward-references the test its own PR
//     will create. The dispatch case is the regression lock on that carve-out.
//
// Both halves drive the REAL runTask path through injected seams. "Still dispatches" is
// proved by PRE-SEEDING a live (this process' own pid) in-flight lock for the task, so
// runTask refuses with `blocked_inflight` at the guard IMMEDIATELY AFTER the lint gate:
// reaching that verdict is positive proof the lint gate ran and PASSED, and the injected
// spawn counter proves no worker was reached either way. Never a timing assertion.

/** Drive runTask for `taskId` with a pre-seeded LIVE in-flight lock and a counting spawn
 *  stub. `blocked_inflight` ⇒ the pre-dispatch lint gate PASSED; `blocked_illformed` ⇒ it
 *  REFUSED. Returns the verdict, the spawn count, and the run's own ledger lines. */
async function dispatchProbe(taskId: string, opts: { seedInflight: boolean }) {
  const planPath = fixturePlanPath();
  const configRoot = mkdtempSync(join(tmpdir(), "rmd-implak-root-"));
  const config: Config = { claudeBin: "/bin/true", root: configRoot, installRoot: process.cwd() };

  if (opts.seedInflight) {
    const inflightDir = join(configRoot, "state", "inflight");
    mkdirSync(inflightDir, { recursive: true });
    writeFileSync(
      join(inflightDir, `${taskId}.lock`),
      JSON.stringify({ pid: process.pid, run_id: "pre-existing-run", host: "test-host", startedAt: new Date().toISOString() }),
    );
  }

  let spawnCalls = 0;
  const spawn = (async () => {
    spawnCalls++;
    throw new Error(`spawn must never be reached for ${taskId} on this path`);
  }) as typeof spawnWorker;

  const res = await runTask(taskId, { skipGitSync: true, planPath, config, github: OFFLINE_GITHUB, spawn });
  let ledger: Record<string, unknown>[] = [];
  try {
    ledger = readFileSync(join(configRoot, "state", "ledger.ndjson"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    ledger = [];
  }
  return { res, spawnCalls, ledger };
}

test("impl-AK: a free-prose proof is REFUSED at dispatch and no worker spawns", async () => {
  const { res, spawnCalls } = await dispatchProbe("TST-PROSE", { seedInflight: false });
  assert.equal(res.verdict, "blocked_illformed", "a proof that cannot execute must REFUSE dispatch, not merely warn");
  assert.equal(res.costUsd, 0, "the refusal costs nothing — it precedes the in-flight lock");
  assert.equal(spawnCalls, 0, "the injected worker-spawn counter proves NO worker was spawned");
});

test("impl-AK: the dialect refusal names the task, the criterion, and the offending proof string", async () => {
  const { res, ledger } = await dispatchProbe("TST-PROSE", { seedInflight: false });
  assert.equal(res.verdict, "blocked_illformed");
  const blocked = ledger.find((l) => l.step === "lint.blocked");
  assert.ok(blocked, "the refusal must be ledgered on the EXISTING lint.blocked channel, never a new one");
  assert.equal(blocked!.task_id, "TST-PROSE", "the ledgered refusal names WHICH task");
  const violations = blocked!.violations as { check: string; message: string }[];
  const dialect = violations.filter((v) => v.check === "proof-dialect");
  assert.equal(dialect.length, 1, "exactly the one non-parsing criterion is cited");
  assert.match(dialect[0]!.message, /criterion 2/, "the refusal names WHICH criterion");
  assert.match(
    dialect[0]!.message,
    /the board visibly shows the failed tick when you look at it/,
    "the refusal quotes WHICH proof string",
  );
  assert.match(dialect[0]!.message, /rewrite as `unit test: <path-or-test-title>` or `grep: <pattern> in <path>`/, "the refusal carries the remedy");
});

test("impl-AK: a parsing-but-unresolvable proof still DISPATCHES (the forward-reference carve-out)", async () => {
  const { res, spawnCalls, ledger } = await dispatchProbe("TST-WARN", { seedInflight: true });
  assert.equal(
    res.verdict,
    "blocked_inflight",
    "proofResolvability must STAY demoted to warn: reaching the in-flight guard proves the lint gate PASSED",
  );
  assert.equal(spawnCalls, 0, "the pre-seeded in-flight lock refuses before any worker is spawned");
  const warned = ledger.find((l) => l.step === "lint.warned" && l.check === "proof-resolvability");
  assert.ok(warned, "the still-demoted violation is ledgered as a WARNING, so the authoring gap stays visible");
  assert.match(String(warned!.message), /names no resolvable/, "the warning carries the linter's own remedy");
  assert.equal(
    ledger.find((l) => l.step === "lint.blocked"),
    undefined,
    "nothing blocked: a resolvability-only violation must never refuse dispatch",
  );
});

test("impl-AK: a forward-referenced test path still DISPATCHES", async () => {
  const plan = loadPlan(fixturePlanPath());
  const fwd = plan.byId.get("TST-FWD")!;
  assert.equal(
    existsSync(fileURLToPath(new URL("../test/impl-ak-not-yet-created.test.ts", import.meta.url))),
    false,
    "the proof's target must NOT exist — that is what makes this a forward reference",
  );
  assert.doesNotThrow(() => assertLintClean(fwd), "a path proof naming a file the PR will create passes the gate");
  const { res, spawnCalls } = await dispatchProbe("TST-FWD", { seedInflight: true });
  assert.equal(res.verdict, "blocked_inflight", "reaching the in-flight guard proves the lint gate PASSED");
  assert.equal(spawnCalls, 0);
});

test("impl-AK: a fully valid resolvable proof dispatches exactly as before", async () => {
  const { res, spawnCalls, ledger } = await dispatchProbe("TST-OK", { seedInflight: true });
  assert.equal(res.verdict, "blocked_inflight", "an unchanged clean task still passes the lint gate");
  assert.equal(spawnCalls, 0);
  assert.equal(ledger.find((l) => l.step === "lint.blocked"), undefined, "nothing blocked");
  assert.equal(ledger.find((l) => l.step === "lint.warned"), undefined, "nothing warned either");
});

test("impl-AK: the pre-dispatch gate passes ONE options object to both lint calls so they cannot drift", () => {
  assert.match(
    runTaskSrc,
    /const preDispatchLint = \{ proofResolvability: "warn" \} as const;/,
    "the pre-dispatch lint options are declared once, with proofDialect left at its blocking default",
  );
  assert.match(runTaskSrc, /assertLintClean\(task, preDispatchLint\);/, "the gate uses that one object");
  assert.doesNotMatch(runTaskSrc, /proofDialect: "warn"/, 'no call site may demote proofDialect to "warn"');
});

// ── the CI half is wired too ───────────────────────────────────────────────────

test("rmd lint-plan is wired into the CLI dispatch", async () => {
  // W1-T2893: main() resolves "lint-plan" against src/cli/registry.ts's HANDLERS map
  // (dispatchCommand) rather than its own `cmd === "lint-plan"` branch.
  assert.ok(HANDLERS.has("lint-plan"), "HANDLERS must have a 'lint-plan' entry for dispatchCommand to resolve");
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (message?: unknown) => { errors.push(String(message)); };
  try {
    assert.equal(await HANDLERS.get("lint-plan")!(["--wiring-probe-invalid-flag"]), 2);
    assert.match(errors.join("\n"), /lint-plan/);
    assert.match(errors.join("\n"), /--wiring-probe-invalid-flag/);
  } finally {
    console.error = originalError;
  }
});

// ── W1-T497: `proofNameResolutionViolations` (task-linter.ts, W1-T488) is WIRED at the
// `--base` changed-tasks call site in `lintPlanCommand` — behavioral, through the REAL
// lintPlanCommand path, never a source grep on the wiring line itself. Mirrors
// test/changed-tasks-raw-text.test.ts's own "the real --base path" shape.
//
// Before this task, `lintTask` never received `opts.resolveNameFilteredCandidates` from any
// production call site, so the check (correct, unit-tested in isolation in
// test/lint-proof-name-resolution.test.ts) always returned `[]` in a real run. The three tests
// below prove: (1) it now FIRES through the real --base path, (2) it stays silent through the
// whole-plan path where the resolver is deliberately never supplied — the same differential
// that would fail test (1) alone if the `if (scope)` wiring were ever deleted, and (3) firing
// never fails the run — severity stays `warn`.

/** A fixture whose only interesting trait is a name-filtered `unit test:` proof that resolves
 *  to ZERO tests today: metacharacter-bearing, non-scenario-narrative, guaranteed absent from
 *  the corpus — the exact high-precision shape test/lint-proof-name-resolution.test.ts's own
 *  ACCEPTANCE 1 already proves trips `proofNameResolutionViolations`.
 *
 *  ASSEMBLED FROM TWO HALVES ON PURPOSE — never one contiguous literal. `resolveNameFilteredCandidates`
 *  greps `test/**\/*.test.ts` (its own TEST_GLOB) with a FIXED STRING, and THIS FILE is itself
 *  inside that glob — a literal label written whole here would trivially "resolve" to this very
 *  file (the self-reference trap the task's own note names), certifying nothing. */
const PROBE_ID = "W1-T90497";
const PROBE_LABEL = "zzz-w1-t497-wiring-probe-nonexistent" + "-title [marker]";
const PROBE_PROOF = `unit test: ${PROBE_LABEL}`;

function probeShardYaml(): string {
  return [
    `- id: ${PROBE_ID}`,
    `  title: "W1-T497 wiring probe (fixture only — never a real task)"`,
    "  repo: remudero",
    "  origin: architect",
    "  depends_on: []",
    "  type: implement",
    "  design: |",
    "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
    "  verify: auto",
    "  risk: low",
    "  status: queued",
    "  attempts: 0",
    // W1-T3639: NOT a test/ path. `proofUnitTestUnresolvableViolations` (task-linter.ts) now also
    // fires — BLOCK — on a name-filtered `unit test:` proof resolving to zero when `files:` names a
    // test/ path, which this fixture's zero-resolving PROBE_PROOF would otherwise satisfy too,
    // turning this WARN-only wiring probe into an (unrelated, correct) BLOCK. This fixture's own
    // concern is proof-name-resolution's WARN behavior, so it deliberately stays outside that new
    // check's gate rather than asserting around a second check it was never written to cover.
    "  files: [src/lib/task-linter.ts]",
    "  acceptance:",
    '    - claim: "a fixture claim naming a name-filtered proof that resolves to nothing"',
    `      proof: "${PROBE_PROOF}"`,
    "",
  ].join("\n");
}

/** W1-T4226: lint-plan reads GitHub through its `LintPlanStatusDeps` seam, not the refused `gh` —
 *  offline, with a recording fake gateway so the caller can assert none was ever built (mirrors
 *  test/policy.test.ts's `offlineLintDeps`). Every check this file wires is checkout-local. */
function offlineLintDeps(gatewaysBuilt: string[], checkoutRoot = REPO_ROOT): LintPlanStatusDeps {
  const github = fakeGitHub();
  return {
    repoRoot: checkoutRoot,
    offline: true,
    ghGateway: (owner, repo) => {
      gatewaysBuilt.push(`${owner}/${repo}`);
      return github;
    },
  };
}

/** Captures console.log/error/warn during a `lintPlanCommand` call into ONE combined stream —
 *  the warning this task cares about is printed via console.warn (the soft-violation branch),
 *  distinct from test/lint-plan-open-only.test.ts's own helper, which discards warn entirely. */
async function runLintPlanCapturingEverything(args: string[], checkoutRoot = REPO_ROOT): Promise<{ exitCode: number; combined: string }> {
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;
  const lines: string[] = [];
  console.log = (m?: unknown) => void lines.push(String(m));
  console.error = (m?: unknown) => void lines.push(String(m));
  console.warn = (m?: unknown) => void lines.push(String(m));
  try {
    const gatewaysBuilt: string[] = [];
    const exitCode = await lintPlanCommand(args, offlineLintDeps(gatewaysBuilt, checkoutRoot));
    assert.deepEqual(gatewaysBuilt, [], "lint-plan must not build a GitHub gateway from this test");
    return { exitCode, combined: lines.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
  }
}

function seedWiringPlan(repo: GitRepo): void {
  const fixtureDir = join(repo.dir, "test", "fixtures", "live-plan-writers", "wiring");
  mkdirSync(fixtureDir, { recursive: true });
  writeFileSync(join(fixtureDir, "tasks.yaml"), readFileSync(join(REPO_ROOT, "test", "fixtures", "live-plan-writers", "wiring", "tasks.yaml")));
  writeFileSync(join(repo.dir, "test", "task-linter-wiring.test.ts"), readFileSync(fileURLToPath(import.meta.url)));
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed the real committed lint fixture and test corpus");
}

test("W1-T497 ACCEPTANCE 1+3: the isolated --base probe leaves the shared checkout clean while warning on a zero-resolving proof", async (t) => {
  const repo = gitRepo({ kind: "lint-wiring-isolated" });
  t.after(() => repo.cleanup());
  seedWiringPlan(repo);
  const fixturePlan = join(repo.dir, "test", "fixtures", "live-plan-writers", "wiring", "tasks.yaml");
  const shardPath = join(repo.dir, "test", "fixtures", "live-plan-writers", "wiring", "tasks.d", "zzz-w1-t497-wiring-probe.yaml");
  assert.equal(existsSync(shardPath), false, "the probe shard must not already exist on disk");
  mkdirSync(dirname(shardPath), { recursive: true }); // the fixture ships no tasks.d until a probe needs one
  const livePlanBefore = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], { encoding: "utf8" }).trim();
  writeFileSync(shardPath, probeShardYaml(), "utf8");
  try {
    // DURING, not only after: the dirty window IS the race, so the live tree is checked while the
    // probe is on disk rather than once it has been cleaned up.
    const livePlanDuring = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], { encoding: "utf8" }).trim();
    assert.equal(livePlanDuring, livePlanBefore, "the entire shared checkout must be untouched WHILE the probe shard exists");
    assert.ok(repo.git("status", "--porcelain").includes("tasks.d/"), "the real new shard is visible in its own Git checkout");
    const { exitCode, combined } = await runLintPlanCapturingEverything(["--plan", fixturePlan, "--base", "HEAD"], repo.dir);
    assert.match(
      combined,
      new RegExp(`⚠ ${PROBE_ID}: \\[proof-name-resolution\\]`),
      `the --base pass must WARN proof-name-resolution for ${PROBE_ID}; saw:\n${combined}`,
    );
    assert.match(combined, /resolves to ZERO tests today/, "the warning carries the check's own zero-match message");
    assert.doesNotMatch(combined, new RegExp(`✗ ${PROBE_ID}`), "a name-resolution-only violation must never BLOCK");
    assert.equal(exitCode, 0, "a warn-only violation must not fail the lint-plan run");
  } finally {
    rmSync(shardPath, { force: true });
  }
});

test("W1-T497 ACCEPTANCE 2: whole-plan mode (no --base) stays UNWIRED on purpose — the IDENTICAL fixture is silent there, proving the warning above depends on the --base wiring, not the check's own logic", async () => {
  // A self-contained fixture plan (mirrors test/lint-plan-open-only.test.ts's
  // buildCountingFixture), never the live 484-task plan — whole-plan mode deliberately never
  // supplies `opts.resolveNameFilteredCandidates` (the 66s-over-320-proofs regression this
  // task's rationale measured), so this must stay silent regardless of corpus size.
  const dir = mkdtempSync(join(REPO_ROOT, "test", ".tmp-w1-t497-wiring-"));
  try {
    mkdirSync(join(dir, "plan"), { recursive: true });
    const tasksPath = join(dir, "plan", "tasks.yaml");
    writeFileSync(tasksPath, probeShardYaml(), "utf8");
    const { combined } = await runLintPlanCapturingEverything(["--plan", tasksPath]);
    assert.doesNotMatch(
      combined,
      /proof-name-resolution/,
      `whole-plan mode must never fire proof-name-resolution (the resolver is never supplied there); saw:\n${combined}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── W1-T1225: `proofGrepUnmatchableViolations` (task-linter.ts) is WIRED at the SAME `--base`
// changed-tasks call site as W1-T497's resolver above, via `opts.readGrepProofFile` — a real
// filesystem reader bound to `repoRoot`, never a stub. Mirrors the W1-T497 wiring suite one
// section up: (1) fires through the real --base path, (2) stays silent in whole-plan mode (the
// reader is never supplied there either), and (3) the reader's own catch branch — reached when
// `existsSync` is true but `readFileSync` still throws (a directory sits where a file was
// expected) — is exercised directly, proving a real read failure degrades to the SAME "not on
// disk yet" silence as an absent path, rather than crashing the whole lint-plan run.

const GREP_PROBE_ID = "W1-T91225";
const GREP_CASE_PATTERN = "widget registry becomes authoritative";
const GREP_CASE_FILE_TEXT = "The Widget Registry becomes authoritative here.\n";

/** `caseFileRel`/`dirAsFileRel` are repo-root-relative paths supplied by the caller — the first
 *  names a real file carrying `GREP_CASE_FILE_TEXT` (case-only mismatch ⇒ WARN), the second
 *  names a real DIRECTORY (existsSync true, readFileSync throws ⇒ the catch branch ⇒ silence). */
function grepProbeShardYaml(caseFileRel: string, dirAsFileRel: string): string {
  return [
    `- id: ${GREP_PROBE_ID}`,
    `  title: "W1-T1225 wiring probe (fixture only — never a real task)"`,
    "  repo: remudero",
    "  origin: architect",
    "  depends_on: []",
    "  type: implement",
    "  design: |",
    "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
    "  verify: auto",
    "  risk: low",
    "  status: queued",
    "  attempts: 0",
    "  files: [test/task-linter-wiring.test.ts]",
    "  acceptance:",
    '    - claim: "the widget registry line is present, but only under different capitalisation"',
    `      proof: "grep: ${GREP_CASE_PATTERN} in ${caseFileRel}"`,
    '    - claim: "a path that is a DIRECTORY, not a file, must degrade to silence, never a crash"',
    `      proof: "grep: anything at all in ${dirAsFileRel}"`,
    "",
  ].join("\n");
}

test("W1-T1225 ACCEPTANCE: the isolated --base probe warns on case-only grep and preserves the real directory read refusal", async (t) => {
  const repo = gitRepo({ kind: "lint-wiring-isolated" });
  t.after(() => repo.cleanup());
  seedWiringPlan(repo);
  const fixturePlan = join(repo.dir, "test", "fixtures", "live-plan-writers", "wiring", "tasks.yaml");
  const shardPath = join(
    repo.dir,
    "test",
    "fixtures",
    "live-plan-writers",
    "wiring",
    "tasks.d",
    "zzz-w1-t1225-wiring-probe.yaml",
  );
  const tmpDir = mkdtempSync(join(repo.dir, "test", ".tmp-w1-t1225-wiring-"));
  const caseFileAbs = join(tmpDir, "case-fixture.md");
  // Named WITH an extension on purpose (R-12): parseDialectGrep and proof-grep-safety now refuse a
  // directory-SHAPED target (no extension on the final segment) before anything opens it, so an
  // extensionless name would BLOCK here and never reach the unmatchable check's own EISDIR branch —
  // the branch this test exists to drive. A dotted directory passes the shape rule.
  const dirAsFileAbs = join(tmpDir, "dir-as-file.md");
  const caseFileRel = relative(repo.dir, caseFileAbs);
  const dirAsFileRel = relative(repo.dir, dirAsFileAbs);
  assert.equal(existsSync(shardPath), false, "the probe shard must not already exist on disk");
  mkdirSync(dirname(shardPath), { recursive: true });
  const sharedBefore = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], { encoding: "utf8" }).trim();
  mkdirSync(dirAsFileAbs, { recursive: true }); // a REAL directory: existsSync true, readFileSync throws EISDIR
  writeFileSync(caseFileAbs, GREP_CASE_FILE_TEXT, "utf8");
  writeFileSync(shardPath, grepProbeShardYaml(caseFileRel, dirAsFileRel), "utf8");
  try {
    assert.equal(execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], { encoding: "utf8" }).trim(), sharedBefore, "case file, directory and shard must not mutate the shared checkout");
    const { exitCode, combined } = await runLintPlanCapturingEverything(["--plan", fixturePlan, "--base", "HEAD"], repo.dir);
    assert.match(
      combined,
      new RegExp(`⚠ ${GREP_PROBE_ID}: \\[proof-grep-unmatchable\\]`),
      `the --base pass must WARN proof-grep-unmatchable for ${GREP_PROBE_ID}; saw:\n${combined}`,
    );
    assert.match(combined, /DIFFERENT CAPITALISATION/, "the warning carries the check's own case-only message");
    assert.doesNotMatch(combined, new RegExp(`✗ ${GREP_PROBE_ID}`), "a grep-unmatchable-only violation must never BLOCK");
    assert.equal(exitCode, 0, "a warn-only violation must not fail the lint-plan run");
    // Exactly ONE proof-grep-unmatchable warning for this probe — the directory-path criterion
    // stayed silent (the catch branch degraded it to "not on disk", not a second warning).
    const warnCount = (combined.match(new RegExp(`⚠ ${GREP_PROBE_ID}: \\[proof-grep-unmatchable\\]`, "g")) ?? []).length;
    assert.equal(warnCount, 1, "the directory-as-file criterion must stay silent, not add a second warning");
  } finally {
    rmSync(shardPath, { force: true });
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("W1-T1225 ACCEPTANCE: whole-plan mode (no --base) stays UNWIRED on purpose — the IDENTICAL fixture is silent there, proving the warning above depends on the --base wiring, not the check's own logic", async () => {
  const dir = mkdtempSync(join(REPO_ROOT, "test", ".tmp-w1-t1225-wiring-wholeplan-"));
  try {
    mkdirSync(join(dir, "plan"), { recursive: true });
    const tasksPath = join(dir, "plan", "tasks.yaml");
    writeFileSync(tasksPath, grepProbeShardYaml("docs/does-not-matter.md", "docs/also-does-not-matter"), "utf8");
    const { combined } = await runLintPlanCapturingEverything(["--plan", tasksPath]);
    assert.doesNotMatch(
      combined,
      /proof-grep-unmatchable/,
      `whole-plan mode must never fire proof-grep-unmatchable (the reader is never supplied there); saw:\n${combined}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── W1-T2967: shared executable proofs are visible at filing time ───────────────────────────

const SHARED_PROOF_ID = "W1-T92967";
const WHOLE_FILE_SHARED_PROOF = "unit test: test/shared-proof.test.ts";
const TITLE_SHARED_PROOF = "unit test: shared proof fixture handles both claims";

function sharedProofShardYaml(proofs: string[]): string {
  return [
    `- id: ${SHARED_PROOF_ID}`,
    `  title: "W1-T2967 shared-proof probe (fixture only — never a real task)"`,
    "  repo: remudero",
    "  origin: architect",
    "  depends_on: []",
    "  type: implement",
    "  design: |",
    "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
    "  verify: auto",
    "  risk: low",
    "  status: queued",
    "  attempts: 0",
    "  files: [test/shared-proof.test.ts]",
    "  acceptance:",
    '    - claim: "the first claim has evidence"',
    `      proof: "${proofs[0]}"`,
    '    - claim: "the second claim has evidence"',
    `      proof: "${proofs[1]}"`,
    "",
  ].join("\n");
}

async function runSharedProofProbe(proofs: string[]): Promise<{ exitCode: number; combined: string }> {
  const dir = mkdtempSync(join(REPO_ROOT, "test", ".tmp-w1-t2967-shared-proof-"));
  try {
    mkdirSync(join(dir, "plan"), { recursive: true });
    const tasksPath = join(dir, "plan", "tasks.yaml");
    writeFileSync(tasksPath, sharedProofShardYaml(proofs), "utf8");
    return await runLintPlanCapturingEverything(["--plan", tasksPath]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("two criteria sharing one identical proof are named with their indices", async () => {
  const { combined } = await runSharedProofProbe([WHOLE_FILE_SHARED_PROOF, WHOLE_FILE_SHARED_PROOF]);

  assert.match(combined, new RegExp(`⚠ ${SHARED_PROOF_ID}: \\[shared-proof\\]`), `expected shared-proof warning; saw:\n${combined}`);
  assert.match(combined, /criteria 1, 2 share the identical proof/, "the warning names both colliding criterion indices");
  assert.match(combined, new RegExp(WHOLE_FILE_SHARED_PROOF), "the warning names the shared proof string");
});

test("distinct proofs per criterion draw no shared-proof warning", async () => {
  const { combined } = await runSharedProofProbe([WHOLE_FILE_SHARED_PROOF, "unit test: unique proof title"]);

  assert.doesNotMatch(combined, /\[shared-proof\]/, `distinct proofs must stay silent; saw:\n${combined}`);
});

test("the shared-proof warning names the test-title remedy", async () => {
  const { combined } = await runSharedProofProbe([TITLE_SHARED_PROOF, TITLE_SHARED_PROOF]);

  assert.match(combined, /per-criterion test-title proof/, "the warning names the remedy, not only the fault");
  assert.match(combined, /unit test: <exact test title>/, "the warning gives the concrete title-proof shape");
});

test("a shared-proof shard still lints with zero failures", async () => {
  const { exitCode, combined } = await runSharedProofProbe([WHOLE_FILE_SHARED_PROOF, WHOLE_FILE_SHARED_PROOF]);

  assert.equal(exitCode, 0, `warn-only shared-proof must not fail lint-plan; saw:\n${combined}`);
  assert.match(combined, /shared-proof/, "control: the advisory actually fired");
  assert.doesNotMatch(combined, new RegExp(`✗ ${SHARED_PROOF_ID}`), "the advisory must not become a blocking failure");
});

// ── W1-T515: the probe no longer lands in the live plan tree ─────────────────────────────────
test("the wiring probe shard lands outside the live plan tree", () => {
  // Asserted on the SOURCE of the probe's own path, so a future edit that points it back at
  // `plan/tasks.d/` fails here rather than being found by a flake three PRs later.
  const src = readFileSync(fileURLToPath(new URL("./task-linter-wiring.test.ts", import.meta.url)), "utf8");
  const probeLine = src.split("\n").find((l) => l.includes('"zzz-w1-t497-wiring-probe.yaml"'));
  assert.ok(probeLine, "the probe path line must still exist");
  assert.match(probeLine!, /fixtures/, "the probe shard must be built under test/fixtures, never the live plan tree");
  assert.doesNotMatch(probeLine!, /"plan",\s*"tasks\.d"/, "the probe must not address the live plan/tasks.d/ directory");
  // CONTROL: the query can see a live-plan path when one is present — this file still contains
  // REPO_ROOT-anchored joins, so a silent zero here would be the query failing, not the fix working.
  assert.match(src, /join\(REPO_ROOT/, "control: repo-root-anchored joins are still greppable in this file");
});

// W1-T2715 already ruled on this exact shape: an in-PROCESS snapshot of the shared tree "sees
// other workers' in-flight fixtures and blames whoever exits while they exist", which is why the
// tracked-tree check lives around the WHOLE suite in scripts/test-with-retry.mjs and not inside a
// test. This one survives that ruling only because it catches what a TRACKED-tree check cannot --
// an UNTRACKED probe landing in the live plan tree, which is W1-T515's actual hazard above. So it
// is NARROWED rather than removed.
//
// WHY `plan/feedback/` AND NOTHING ELSE: that directory is a shared landing zone other test FILES
// legitimately write into against THIS checkout -- test/feedback-landing.test.ts's "write a REAL
// entry into THIS checkout's own plan/feedback/" precedent, and W1-T905's default-wiring test in
// test/run-task.test.ts, whose `captureRepairFeedback` default has no fixture-root seam: it writes
// a real `plan/feedback/fb-repair-w1t905-coverage-<epochMs>.yaml` and removes it in its own
// `finally`. `node --test` runs test FILES in parallel and BOTH files land in coverage shard 1/4,
// so that transient is observable from here. MEASURED: it took #5215 red on run 34687177795,
// naming that exact path and nothing else.
const CONCURRENT_FEEDBACK_WRITE = /^\?\? plan\/feedback\//;

type BeforeSnapshot = { ok: true; porcelain: string } | { ok: false; message: string };

function captureBeforeSnapshot(read: () => string): BeforeSnapshot {
  try {
    return { ok: true, porcelain: read() };
  } catch (error) {
    return { ok: false, message: `Before-snapshot unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function checkPlanTreeUnchanged(snapshot: BeforeSnapshot, after: string): string | null {
  if (!snapshot.ok) return snapshot.message;
  const result = classifyPlanPorcelainDelta(snapshot.porcelain, after);
  return result.status === "clean" ? null : result.message;
}

function planPorcelainPaths(porcelain: string): string[] {
  return porcelain.split("\n")
    .filter(Boolean)
    .filter((line) => !CONCURRENT_FEEDBACK_WRITE.test(line))
    .map((line) => {
      const path = line.slice(3);
      // Rename and copy records show the source before the destination.
      return /[RC]/.test(line.slice(0, 2))
        ? path.replace(/^(?:"(?:[^"\\]|\\.)*"|[^"]*?) -> /, "")
        : path;
    });
}

function classifyPlanPorcelainDelta(before: string, after: string):
  | { status: "clean" }
  | { status: "pre_existing" | "introduced"; paths: string[]; message: string } {
  const afterPaths = planPorcelainPaths(after);
  if (afterPaths.length === 0) return { status: "clean" };

  const beforePaths = new Set(planPorcelainPaths(before));
  const introducedPaths = afterPaths.filter((path) => !beforePaths.has(path));
  if (introducedPaths.length > 0) {
    return {
      status: "introduced",
      paths: introducedPaths,
      message: `This suite's run left new plan dirt behind\n${introducedPaths.join("\n")}`,
    };
  }
  return {
    status: "pre_existing",
    paths: afterPaths,
    message: `This plan dirt predates this suite and was already present at startup (not a regression in this file)\n${afterPaths.join("\n")}`,
  };
}

test("a before-snapshot identical to after classifies as pre-existing dirt", () => {
  const path = "plan/tasks.d/inherited.yaml";
  const snapshot = `?? ${path}\n`;
  assert.deepEqual(classifyPlanPorcelainDelta(snapshot, snapshot), {
    status: "pre_existing",
    paths: [path],
    message: `This plan dirt predates this suite and was already present at startup (not a regression in this file)\n${path}`,
  });
});

test("a path present only in the after snapshot classifies as suite-introduced dirt", () => {
  const inherited = "plan/tasks.d/inherited.yaml";
  const introduced = "plan/tasks.d/introduced.yaml";
  const before = `R  "plan/tasks.d/old -> name.yaml" -> ${inherited}\n`;
  const after = ` M ${inherited}\n?? ${introduced}\n`;
  assert.deepEqual(classifyPlanPorcelainDelta(before, after), {
    status: "introduced",
    paths: [introduced],
    message: `This suite's run left new plan dirt behind\n${introduced}`,
  });
});

test("two empty snapshots classify clean with no finding", () => {
  assert.deepEqual(classifyPlanPorcelainDelta("", ""), { status: "clean" });
});

test("W1-T20498 criterion 1: a throwing before-snapshot read is captured, not thrown", () => {
  assert.deepEqual(captureBeforeSnapshot(() => { throw new Error("git status failed: permission denied"); }), {
    ok: false,
    message: "Before-snapshot unavailable: git status failed: permission denied",
  });
  assert.deepEqual(captureBeforeSnapshot(() => { throw "git unavailable"; }), {
    ok: false,
    message: "Before-snapshot unavailable: git unavailable",
  });
  assert.deepEqual(captureBeforeSnapshot(() => "?? plan/tasks.d/inherited.yaml\n"), {
    ok: true,
    porcelain: "?? plan/tasks.d/inherited.yaml\n",
  });
});

test("W1-T20498 criterion 2: an unavailable before-snapshot reports its message as the plan-tree failure", () => {
  const snapshot = captureBeforeSnapshot(() => { throw new Error("git status failed: permission denied"); });
  assert.equal(checkPlanTreeUnchanged(snapshot, ""), "Before-snapshot unavailable: git status failed: permission denied");

  // Fail only the startup git read in a fresh process; the after-read still uses real git.
  const preload = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const original = childProcess.execFileSync;
    let failed = false;
    childProcess.execFileSync = function(command, args, ...rest) {
      if (!failed && command === "git" && args.includes("status") && args.includes("plan/")) {
        failed = true;
        throw new Error("git status failed: permission denied");
      }
      return original.call(this, command, args, ...rest);
    };
    syncBuiltinESMExports();
  `;
  const child = spawnSync(process.execPath, [
    "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
    "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    "--test", "--test-reporter=tap",
    "--test-name-pattern=^(the run path INVOKES|the plan tree is unchanged after the suite runs)",
    fileURLToPath(import.meta.url),
  ], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 180_000,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.ifError(child.error);
  const output = child.stdout + child.stderr;
  assert.equal(child.status, 1, output);
  assert.match(output, /ok [0-9]+ - the run path INVOKES/, output);
  assert.match(output, /not ok [0-9]+ - the plan tree is unchanged after the suite runs/, output);
  assert.match(output, /Before-snapshot unavailable: git status failed: permission denied/, output);
  assert.match(output, /# pass 1\n# fail 1/, output);
});

test("W1-T20498 criterion 3: clean, pre-existing and introduced plan deltas classify as before", () => {
  const inherited = "plan/tasks.d/inherited.yaml";
  const introduced = "plan/tasks.d/introduced.yaml";
  for (const [before, after, status, message] of [
    ["", "", "clean", null],
    [`?? ${inherited}\n`, ` M ${inherited}\n`, "pre_existing",
      `This plan dirt predates this suite and was already present at startup (not a regression in this file)\n${inherited}`],
    [`?? ${inherited}\n`, ` M ${inherited}\n?? ${introduced}\n`, "introduced",
      `This suite's run left new plan dirt behind\n${introduced}`],
  ] as const) {
    assert.equal(classifyPlanPorcelainDelta(before, after).status, status);
    assert.equal(checkPlanTreeUnchanged(captureBeforeSnapshot(() => before), after), message);
  }
});

test("W1-T20498 criterion 4: a suite-introduced plan path still fails the check and is named", () => {
  const path = "plan/tasks.d/zzz-w1-t497-wiring-probe.yaml";
  const message = checkPlanTreeUnchanged(captureBeforeSnapshot(() => ""), `?? ${path}\n`);
  assert.equal(message, `This suite's run left new plan dirt behind\n${path}`);
  assert.throws(() => { if (message !== null) assert.fail(message); }, { message });
});

test("the plan tree is unchanged after the suite runs", () => {
  const after = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain", "--", "plan/"], { encoding: "utf8" });
  const message = checkPlanTreeUnchanged(PLAN_PORCELAIN_BEFORE, after);
  if (message !== null) assert.fail(message);
});

test("the concurrent-writer exclusion cannot hide anything this suite could leave behind", () => {
  // The ONLY line the exclusion may swallow -- the one observed on run 34687177795.
  assert.ok(
    CONCURRENT_FEEDBACK_WRITE.test("?? plan/feedback/fb-repair-w1t905-coverage-1789207422221.yaml"),
    "control: the exclusion matches the concurrent-writer line that took #5215's shard 1/4 red",
  );
  // W1-T515's hazard -- an untracked probe in the live plan tree -- still fails the check above.
  assert.ok(
    !CONCURRENT_FEEDBACK_WRITE.test("?? plan/tasks.d/zzz-w1-t497-wiring-probe.yaml"),
    "this suite's own probe landing in the live plan tree must still be observed",
  );
  // A TRACKED mutation is never untracked debris, even at the excluded path.
  assert.ok(
    !CONCURRENT_FEEDBACK_WRITE.test(" M plan/feedback/fb-repair-w1t905-coverage-1789207422221.yaml"),
    "a tracked-file mutation under plan/feedback/ must still be observed",
  );
  assert.ok(
    !CONCURRENT_FEEDBACK_WRITE.test("?? plan/MASTER-PLAN.md"),
    "only plan/feedback/ is excluded, and only when untracked",
  );
  // And the exclusion is safe only while THIS suite never writes a feedback entry itself. Asserted
  // on this file's own source, exactly as "the wiring probe shard lands outside the live plan tree"
  // above does, so an edit that starts writing one fails HERE rather than going unobserved.
  const self = readFileSync(fileURLToPath(new URL("./task-linter-wiring.test.ts", import.meta.url)), "utf8");
  for (const writer of ["captureFeedback", "captureRepairFeedback", "feedbackEntryPath"]) {
    assert.doesNotMatch(
      self,
      new RegExp(`${writer}\\(`),
      `this suite must never write a feedback entry (${writer}) while plan/feedback/ is excluded`,
    );
  }
  // CONTROL: a call shape IS findable in this file, so the four zeros above are a measurement.
  assert.match(self, /execFileSync\(/, "control: the call-shape query can see this file's corpus");
});
