import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { FAST_GATE_STEPS, FAST_PROFILES, SANDBOX_REPOSITORY, fastProfileFor, runPreflightFast } from "#src/lib/ci-parity.js";
import type { PreflightPhaseEvent, PreflightPhaseReporter } from "#src/lib/preflight-phase-progress.js";
import { preflightCommand } from "#src/run-task.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { finishJudgedRun } from "#test/helpers/judged-pool-run.js";

// ── W1-T373: `rmd preflight --fast` — the deterministic npm-script gates, nothing else ──────
//
// `--ci-parity`'s `ci` job entry shells `npm run test:ci`, the full test/**/*.test.ts glob, so
// the only way to reach a two-second check like `claims` was to run everything else too — a CI
// round-trip instead of the ~4.3 seconds the curated gates actually cost (measured at 81af5af).
// This suite proves `--fast`: it runs ONLY FAST_GATE_STEPS's curated npm-script gates, reports
// each independently, and — the property that makes it a mode a worker can run habitually
// instead of a slow mode wearing a fast name — it never shells the test suite.

const REPO_ROOT = process.cwd();

const REAL_PACKAGE_JSON = JSON.stringify({
  scripts: Object.fromEntries(FAST_GATE_STEPS.map((s) => [s.script, "echo stub"])),
});

/** Records every spawn call and answers from a lookup table keyed by a substring of
 *  `[file, ...args].join(" ")`, falling back to a clean `{status: 0}` for anything unlisted —
 *  duplicated locally per test/preflight-ci-parity.test.ts's own file-scoping convention. */
function recordingSpawn(map: Record<string, { status: number; stdout?: string; stderr?: string }> = {}) {
  const calls: { file: string; args: string[]; opts?: { cwd?: string; input?: string } }[] = [];
  const spawn: PreflightSpawn = (file, args, opts) => {
    calls.push({ file, args, opts });
    const key = [file, ...args].join(" ");
    for (const [needle, result] of Object.entries(map)) {
      if (key.includes(needle)) {
        return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
      }
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { spawn, calls };
}

// ── acceptance 1: the fast mode runs the curated npm-script gates and reports each ──────────
// step's own pass/fail ───────────────────────────────────────────────────────────────────────

test("FAST_GATE_STEPS: the curated list names fifteen fast gates, including W1-T4433's tree-derived rule runner and W1-T6435's census-precheck, plus the eight measured census entries", () => {
  const scripts = FAST_GATE_STEPS.map((s) => s.script).sort();
  assert.deepEqual(scripts, [
    "api-client:check",
    "census-precheck",
    "census:authority",
    "census:bound-kind",
    "census:catch-erasure",
    "census:enforcement-data-carveout",
      "census:ledger-literal",
    "census:negative-reachability",
    "census:no-draft-pr",
    "census:no-shallowing",
    "census:self-path-proof",
    "claims",
    "cli-reference:check",
    "comment-load-signal",
    "depcruise",
    "jscpd",
    "learnings-budget-ratchet",
    "lint-plan:fast",
    "no-hand-rolled-fetch:check",
    "prompt-surface-gate",
    "rule-checks:population",
    "source-size-signal",
    "worker-branch-shape:check",
  ]);
});

test("FAST_GATE_STEPS: every entry states WHICH of the two curation reasons admits it (required-core or same-class)", () => {
  for (const step of FAST_GATE_STEPS) {
    assert.match(step.reason, /^required-core|^same-class/, `'${step.job}' names neither curation reason: ${step.reason}`);
  }
  const requiredCore = FAST_GATE_STEPS.filter((s) => s.reason.startsWith("required-core")).map((s) => s.job);
  assert.deepEqual(requiredCore.sort(), ["claims", "cli-reference"], "the required core is exactly cli-reference and claims, both demonstrated on #1352");
});

test("runPreflightFast: runs each curated npm gate and the tree-derived rule-check runner, and nothing else", () => {
  const { spawn, calls } = recordingSpawn();
  runPreflightFast(REPO_ROOT, { spawn, packageJsonText: REAL_PACKAGE_JSON });

  assert.equal(calls.length, FAST_GATE_STEPS.length, "exactly one spawn per curated step, no extras");
  for (const { script, runner } of FAST_GATE_STEPS) {
    if (runner === "rule-checks" || runner === "census-precheck") continue;
    const call = calls.find((c) => c.file === "npm" && c.args.join(" ") === `run --silent ${script}`);
    assert.ok(call, `expected an \`npm run --silent ${script}\` call`);
  }
  assert.ok(
    calls.some(({ file, args }) => file.endsWith("node") && args.join(" ").includes("scripts/list-rule-suites.mjs --run")),
    "the rule-check step invokes the same tree-derived runner as CI",
  );
});

test("runPreflightFast: every step's detail names itself in both directions (PASS/FAIL), never legible only as a missing success line", () => {
  const { spawn } = recordingSpawn();
  const result = runPreflightFast(REPO_ROOT, { spawn, packageJsonText: REAL_PACKAGE_JSON });
  assert.equal(result.steps.length, FAST_GATE_STEPS.length);
  for (const step of result.steps) {
    assert.match(step.detail, new RegExp(`^${step.name}: (PASS|FAIL|SCRIPT MISSING)`), `step '${step.name}' detail does not name itself: ${step.detail}`);
  }
});

test("W1-T2862: only the source-size step retains bounded successful output for the durable summary", () => {
  const report = {
    schema_version: 1,
    base: "a".repeat(40),
    head: "b".repeat(40),
    hotspots: [{ path: "src/lib/large.ts", before_lines: 900, after_lines: 1150, delta_lines: 250, delta_percent: 27.78 }],
  };
  const sourceOutput = `source-size-signal: OK\nsource-size-signal-json: ${JSON.stringify(report)}\n`;
  const { spawn } = recordingSpawn({
    "source-size-signal": { status: 0, stdout: sourceOutput },
    claims: { status: 0, stdout: "ordinary successful output must stay terse" },
  });
  const steps = [
    { job: "source-size", script: "source-size-signal", reason: "same-class", retainSuccessOutput: true },
    { job: "claims", script: "claims", reason: "required-core" },
  ];
  const result = runPreflightFast(REPO_ROOT, {
    spawn,
    packageJsonText: JSON.stringify({ scripts: { "source-size-signal": "echo stub", claims: "echo stub" } }),
    steps,
  });

  assert.deepEqual(result.steps[0].successOutput, { text: sourceOutput.trim(), truncated: false });
  assert.equal(result.steps[1].successOutput, undefined, "no other successful gate may retain stdout");
  assert.equal(result.steps[0].detail, "source-size: PASS — npm run --silent source-size-signal");
});

test("W1-T2862: retained successful output is capped and records truncation instead of growing the summary without bound", () => {
  const { spawn } = recordingSpawn({ "source-size-signal": { status: 0, stdout: "x".repeat(80_000) } });
  const result = runPreflightFast(REPO_ROOT, {
    spawn,
    packageJsonText: JSON.stringify({ scripts: { "source-size-signal": "echo stub" } }),
    steps: [{ job: "source-size", script: "source-size-signal", reason: "same-class", retainSuccessOutput: true }],
  });
  assert.equal(result.steps[0].successOutput?.truncated, true);
  assert.ok((result.steps[0].successOutput?.text.length ?? Infinity) <= 65_536);
});

test("runPreflightFast: one step's failure never blocks a later step from running and reporting — same independent-step discipline as --ci-parity", () => {
  const { spawn } = recordingSpawn({
    "cli-reference:check": { status: 1, stderr: "docs/cli-reference.md is stale" },
    claims: { status: 1, stderr: "missing operator-guide.md row" },
  });
  const result = runPreflightFast(REPO_ROOT, { spawn, packageJsonText: REAL_PACKAGE_JSON });

  const cliRef = result.steps.find((s) => s.name === "cli-reference")!;
  const claims = result.steps.find((s) => s.name === "claims")!;
  assert.equal(cliRef.ok, false);
  assert.equal(claims.ok, false);
  // every OTHER step still ran and reported despite the two earlier failures
  assert.ok(result.steps.some((s) => s.name === "depcruise" && s.ok));
  assert.ok(result.steps.some((s) => s.name === "jscpd" && s.ok));
  assert.equal(result.ok, false, "the overall verdict is red — but only after every step reported");
});

// ── acceptance 2: the fast mode never shells the test suite ─────────────────────────────────

test("runPreflightFast: never invokes `npm run test:ci`, `npm test`, or a direct `node --test` — no path to the full suite exists in this mode", () => {
  const { spawn, calls } = recordingSpawn();
  runPreflightFast(REPO_ROOT, { spawn, packageJsonText: REAL_PACKAGE_JSON });

  for (const call of calls) {
    const key = [call.file, ...call.args].join(" ");
    assert.doesNotMatch(key, /test:ci/, `runPreflightFast must never shell test:ci, saw: ${key}`);
    assert.doesNotMatch(key, /\bnode\b.*--test\b/, `runPreflightFast must never spawn node --test directly, saw: ${key}`);
  }
});

test("runPreflightFast: FAST_GATE_STEPS itself names no test:ci/test-suite script — the refusal (design iii) is enforced in the data, not just at the call site", () => {
  for (const step of FAST_GATE_STEPS) {
    assert.doesNotMatch(step.script, /^test/, `'${step.job}' names a test-suite-shaped script: ${step.script}`);
  }
});

test("preflightCommand: --fast ADDS the fast-mode steps after the three hand-route steps, and never prints or runs anything ci-parity- or test:ci-shaped", async () => {
  // runPreflightFast reads the REPO's real package.json (not through `spawn`) — this repo
  // already declares every FAST_GATE_STEPS script (confirmed by package.json itself), so no
  // fixture is needed here; only the individual gate commands are stubbed.
  const spawn: PreflightSpawn = (file, args) => {
    const key = [file, ...args].join(" ");
    if (key.includes("commitlint")) return { status: 0, stdout: "", stderr: "" };
    if (key.includes("tsc")) return { status: 0, stdout: "", stderr: "" };
    if (key.includes("git log")) return { status: 0, stdout: "\0feat(x): fine\n", stderr: "" };
    if (key.includes("run --silent claims")) return { status: 1, stdout: "", stderr: "docs row missing" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  let code: number;
  try {
    code = await preflightCommand(["--fast"], { spawn });
  } finally {
    console.log = originalLog;
  }
  assert.equal(code, 1, "a failing fast-mode step must fail the overall command even when the three hand-route steps are clean");
  assert.ok(lines.some((l) => l.includes("typecheck: PASS")), "the hand-route steps still print");
  assert.ok(lines.some((l) => l.includes("claims: FAIL")), "the fast-mode steps print too, under --fast");
  // A checkout path or changed filename can contain "ci-parity" without running the mode.
  assert.equal(lines.some((l) => l.startsWith("ci-parity:")), false, "no --ci-parity step output when only --fast was passed");
});

test("preflightCommand (W1-T3737, reverses the --fast opt-in): the fast gate runs by DEFAULT, and only --no-fast declines it", async () => {
  // The judged census children (W1-T8379) pass only on a tally: this fake stands for finished runs.
  const spawn: PreflightSpawn = (_file, args, opts) => ({ ...finishJudgedRun(args, opts), stdout: "\0feat(x): fine\n", stderr: "" });
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  let code: number;
  try {
    code = await preflightCommand([], { spawn });
  } finally {
    console.log = originalLog;
  }
  assert.equal(code, 0);
  // W1-T3737 REVERSES THIS. It used to assert that no fast step printed without the flag, which
  // was true and was the problem: MEASURED on origin/main, the default passed in 12s on a diff CI
  // then refused, while --fast caught it in 35s running twenty checks with no false reds. The
  // checks were built; nobody passed the flag. They now run by default.
  for (const { job } of FAST_GATE_STEPS) {
    assert.equal(
      lines.some((l) => l.startsWith(`${job}:`)),
      true,
      `'${job}' must print by default now`,
    );
  }
});

// ── acceptance 3: a step whose script is missing reports itself DISTINCTLY from a step that ──
// ran and failed ─────────────────────────────────────────────────────────────────────────────

test("runPreflightFast: a script absent from package.json's \"scripts\" is reported as SCRIPT MISSING, never as FAIL, and never spawns npm for it", () => {
  const packageJsonMissingClaims = JSON.stringify({
    scripts: Object.fromEntries(FAST_GATE_STEPS.filter((s) => s.script !== "claims").map((s) => [s.script, "echo stub"])),
  });
  const { spawn, calls } = recordingSpawn();
  const result = runPreflightFast(REPO_ROOT, { spawn, packageJsonText: packageJsonMissingClaims });

  const claimsStep = result.steps.find((s) => s.name === "claims")!;
  assert.equal(claimsStep.ok, false, "a missing script can never run, so it can never read as a pass");
  assert.match(claimsStep.detail, /SCRIPT MISSING/, "a missing script must be named distinctly, not as an ordinary FAIL");
  assert.doesNotMatch(claimsStep.detail, /claims: FAIL/, "must not be indistinguishable from a step that ran and failed");
  assert.equal(result.ok, false);

  const npmClaimsCall = calls.find((c) => c.file === "npm" && c.args.includes("claims"));
  assert.equal(npmClaimsCall, undefined, "a step reported as SCRIPT MISSING must never actually spawn npm for it — there is nothing to run");

  // every other step still ran and reported.
  assert.ok(result.steps.some((s) => s.name === "depcruise" && s.ok));
});

test("runPreflightFast: a script that IS defined and genuinely fails is reported as FAIL, never as SCRIPT MISSING — the two outcomes stay distinguishable in both directions", () => {
  const { spawn } = recordingSpawn({ claims: { status: 1, stderr: "docs row missing" } });
  const result = runPreflightFast(REPO_ROOT, { spawn, packageJsonText: REAL_PACKAGE_JSON });

  const claimsStep = result.steps.find((s) => s.name === "claims")!;
  assert.equal(claimsStep.ok, false);
  assert.match(claimsStep.detail, /claims: FAIL/);
  assert.doesNotMatch(claimsStep.detail, /SCRIPT MISSING/);
});

// ── W1-T15966: the sandbox's registered fast profile ────────────────────────────────────────

/** The sandbox as it is: scripts/*.mjs and no package.json, tsconfig.json or node_modules. */
function sandboxFastFixture(t: TestContext) {
  const f = gitRepo({ kind: "sandbox-fast", scope: t });
  f.addRemote("origin", "https://github.com/craigoley/remudero-sandbox.git");
  mkdirSync(join(f.dir, "scripts/lib"), { recursive: true });
  writeFileSync(join(f.dir, "scripts/ci-gate-from-contract.mjs"), "export {};\n");
  writeFileSync(join(f.dir, "scripts/lib/argv.mjs"), "export {};\n");
  return f;
}

test("W1-T15966 criterion 1: runPreflightFast selects and runs the registered sandbox quality profile", async (t) => {
  const f = sandboxFastFixture(t);
  const { spawn, calls } = recordingSpawn();
  // Direct: the explicit identity selects the profile.
  const direct = runPreflightFast(f.dir, { spawn, repository: SANDBOX_REPOSITORY });
  assert.deepEqual(direct.steps.map((s) => s.name), ["sandbox-scripts-syntax"]);
  assert.equal(direct.ok, true, direct.steps.map((s) => s.detail).join("\n"));
  assert.match(direct.steps[0]!.detail, /PASS — node --check over 2 scripts/);
  assert.deepEqual(calls.map((c) => c.args), [["--check", "scripts/ci-gate-from-contract.mjs"], ["--check", "scripts/lib/argv.mjs"]]);
  assert.deepEqual(fastProfileFor(SANDBOX_REPOSITORY)?.steps.map((s) => s.job), ["sandbox-scripts-syntax"]);

  // Production path: preflightCommand resolves the identity from the checkout's origin and hands it to runPreflightFast.
  const seen = recordingSpawn();
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
  let code: number;
  try {
    code = await preflightCommand(["--summary-file", join(f.dir, "summary.json")], { projectRoot: f.dir, spawn: seen.spawn, projectTestSlot: { memoryHeadroom: () => undefined } });
  } finally { console.log = log; }
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(lines.some((l) => l.startsWith("sandbox-scripts-syntax: PASS")), lines.join("\n"));
  assert.ok(seen.calls.some((c) => c.args[0] === "--check" && c.args[1] === "scripts/lib/argv.mjs"));

  // A script node cannot parse fails the step, and --no-fast declines it.
  const bad = recordingSpawn({ "scripts/lib/argv.mjs": { status: 1, stderr: "SyntaxError" } });
  const failed = runPreflightFast(f.dir, { spawn: bad.spawn, repository: SANDBOX_REPOSITORY });
  assert.equal(failed.ok, false);
  assert.match(failed.steps[0]!.detail, /1 of 2 scripts failed node --check[\s\S]*SyntaxError/);
});

test("W1-T15966 criterion 2: the sandbox quality profile omits checks unavailable in sandbox worktrees", (t) => {
  const f = sandboxFastFixture(t);
  const { spawn, calls } = recordingSpawn();
  // No package.json exists here: core's selection would throw reading it, the sandbox's never reads it.
  const result = runPreflightFast(f.dir, { spawn, repository: SANDBOX_REPOSITORY });
  assert.equal(result.ok, true);
  const coreJobs = new Set(FAST_GATE_STEPS.map((s) => s.job));
  assert.deepEqual(result.steps.filter((s) => coreJobs.has(s.name)), []);
  assert.equal(calls.some((c) => c.file === "npm" || c.args.includes("tsc")), false, "no npm script or toolchain is invoked");
  assert.equal(calls.some((c) => c.args.some((a) => /list-rule-suites|census-precheck/.test(a))), false);
  assert.throws(() => runPreflightFast(f.dir, { spawn }), /package\.json/, "without the identity the core selection still needs package.json");

  // A sandbox with no scripts/ directory has nothing to parse and still passes.
  const empty = gitRepo({ kind: "sandbox-fast-empty", scope: t });
  const none = runPreflightFast(empty.dir, { spawn, repository: SANDBOX_REPOSITORY });
  assert.equal(none.ok, true);
  assert.match(none.steps[0]!.detail, /SKIPPED — no scripts\/ directory/);
});

test("W1-T19619 criterion 1: the sandbox fast profile is distinct from the §5C task pre-flight gate", async (t) => {
  const profile = fastProfileFor(SANDBOX_REPOSITORY)!;
  assert.match(profile.scope, /scoped quality profile/);
  assert.match(profile.scope, /does not satisfy the §5C task pre-flight gate/);
  assert.match(profile.scope, /plan-PR and pre-dispatch task-linter obligations/);

  const f = sandboxFastFixture(t);
  const passed = runPreflightFast(f.dir, { spawn: recordingSpawn().spawn, repository: SANDBOX_REPOSITORY });
  assert.equal(passed.ok, true);
  assert.match(passed.steps[0]!.detail, /PASS — node --check over 2 scripts/);
  assert.ok(passed.steps[0]!.detail.includes(profile.scope));

  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { lines.push(args.join(" ")); });
  const code = await preflightCommand(["--summary-file", join(f.dir, "summary.json")], {
    projectRoot: f.dir, spawn: recordingSpawn().spawn, projectTestSlot: { memoryHeadroom: () => undefined },
  });
  assert.equal(code, 0);
  assert.ok(lines.some((line) => line.startsWith("sandbox-scripts-syntax: PASS") && line.includes(profile.scope)),
    "the checkout's origin selects the scoped profile and its scope reaches the command's report");

  writeFileSync(join(f.dir, "scripts/lib/argv.mjs"), "export {;\n");
  const bad = recordingSpawn({ "scripts/lib/argv.mjs": { status: 1, stderr: "SyntaxError" } });
  const failed = runPreflightFast(f.dir, { spawn: bad.spawn, repository: SANDBOX_REPOSITORY });
  assert.equal(failed.ok, false);
  assert.match(failed.steps[0]!.detail, /1 of 2 scripts failed node --check/);
  assert.ok(failed.steps[0]!.detail.includes(profile.scope));

  const empty = gitRepo({ kind: "sandbox-fast-scope-empty", scope: t });
  const skipped = runPreflightFast(empty.dir, { spawn: recordingSpawn().spawn, repository: SANDBOX_REPOSITORY });
  assert.equal(skipped.ok, true);
  assert.match(skipped.steps[0]!.detail, /SKIPPED — no scripts\/ directory/);
  assert.ok(skipped.steps[0]!.detail.includes(profile.scope));
});

test("W1-T15966 criterion 3: registering the sandbox quality profile preserves existing harness and consumer selections", () => {
  assert.deepEqual(FAST_PROFILES.map((p) => p.repository), [SANDBOX_REPOSITORY]);
  for (const repository of ["craigoley/remudero", "craigoley/remudero-ops", "craigoley/remudero-console", "craigoley/wreckterra", "someone/remudero-sandbox", undefined]) {
    assert.equal(fastProfileFor(repository), undefined, `${repository} keeps its existing selection`);
  }
  const bare = recordingSpawn();
  const harness = recordingSpawn();
  const without = runPreflightFast(REPO_ROOT, { spawn: bare.spawn, packageJsonText: REAL_PACKAGE_JSON });
  const named = runPreflightFast(REPO_ROOT, { spawn: harness.spawn, packageJsonText: REAL_PACKAGE_JSON, repository: "craigoley/remudero" });
  assert.deepEqual(named.steps.map((s) => s.name), without.steps.map((s) => s.name));
  assert.deepEqual(harness.calls.map((c) => [c.file, ...c.args]), bare.calls.map((c) => [c.file, ...c.args]));
  assert.ok(without.steps.length >= FAST_GATE_STEPS.length - 1);
});

// ── W1-T16609: a silent fast gate names the step it is in ──

const PROGRESS_STEPS = ["census:a", "census:b", "census:c"].map((script) => ({
  job: script, script, reason: "same-class", boundMs: 60_000,
}));
const PROGRESS_PACKAGE_JSON = JSON.stringify({ scripts: Object.fromEntries(PROGRESS_STEPS.map(({ script }) => [script, "echo stub"])) });

/** Runs three census steps on a fake clock and records observer and spawn calls in order. `slow` costs enough to be re-measured
 *  once, `throws` never returns, `fails` exits 1. */
function observedFastRun(opts: { slow?: string; throws?: string; fails?: string; onPhase?: PreflightPhaseReporter | "record" } = {}) {
  const order: string[] = [];
  const events: PreflightPhaseEvent[] = [];
  let clock = 0;
  const seen = new Set<string>();
  const spawn: PreflightSpawn = (_file, args) => {
    const script = args.at(-1)!;
    order.push(`spawn:${script}`);
    clock += script === opts.slow && !seen.has(script) ? 50_000 : 1_000;
    seen.add(script);
    if (script === opts.throws) throw new Error("spawn refused");
    return { status: script === opts.fails ? 1 : 0, stdout: "", stderr: script === opts.fails ? "gate said no" : "" };
  };
  const record: PreflightPhaseReporter = (event) => { events.push(event); order.push(`${event.event}:${event.phase}`); };
  const onPhase = opts.onPhase === "record" ? record : opts.onPhase;
  const result = runPreflightFast(REPO_ROOT, {
    spawn, packageJsonText: PROGRESS_PACKAGE_JSON, steps: PROGRESS_STEPS, now: () => clock, ...(onPhase ? { onPhase } : {}),
  });
  return { result: { ok: result.ok, steps: result.steps.map(({ name, ok, detail }) => ({ name, ok, detail })) }, order, events };
}

test("preflight fast announces each step before that step spawns a process", () => {
  assert.deepEqual(observedFastRun({ onPhase: "record" }).order, PROGRESS_STEPS.flatMap(({ job }) => [
    `started:${job}`, `spawn:${job}`, `returned:${job}`,
  ]));
});

test("preflight fast closes each announced step with a returned or threw event", () => {
  const { events, result } = observedFastRun({ onPhase: "record", throws: "census:b" });
  assert.deepEqual(events.map(({ phase, event }) => [phase, event]), [
    ["census:a", "started"], ["census:a", "returned"],
    ["census:b", "started"], ["census:b", "threw"],
    ["census:c", "started"], ["census:c", "returned"],
  ]);
  for (let i = 0; i < events.length; i += 2) assert.equal(events[i]!.phaseId, events[i + 1]!.phaseId);
  assert.equal(result.steps[1]!.ok, false, "a step that throws still fails");
});

test("a remeasured fast census step is announced again on the observer", () => {
  const { order, events, result } = observedFastRun({ onPhase: "record", slow: "census:c" });
  assert.match(result.steps[2]!.detail, /RE-MEASURED: .*census:b re-timed back to back/);
  const run = (job: string) => [`started:${job}`, `spawn:${job}`, `returned:${job}`];
  assert.deepEqual(order, ["census:a", "census:b", "census:c", "census:c", "census:b"].flatMap(run),
    "the re-measured step and the reference re-timed beside it are each announced before they spawn: no process runs silently");
  const ids = events.map(({ phaseId }) => phaseId);
  for (let i = 0; i < ids.length; i += 2) assert.equal(ids[i], ids[i + 1], "each run closes the phase it opened");
  assert.equal(new Set(ids).size, 5, "every run, first or repeated, is a phase of its own");
});

test("preflight fast verdicts are identical with and without a progress observer", () => {
  for (const opts of [{}, { fails: "census:a" }, { throws: "census:b" }, { slow: "census:c" }]) {
    assert.deepEqual(observedFastRun({ ...opts, onPhase: "record" }).result, observedFastRun(opts).result);
  }
});

test("a throwing preflight fast observer cannot change a step verdict", () => {
  const expected = observedFastRun({ fails: "census:a" });
  const throwing = observedFastRun({ fails: "census:a", onPhase: () => { throw new Error("observer broke"); } });
  const rejecting = observedFastRun({ fails: "census:a", onPhase: () => Promise.reject(new Error("observer broke later")) });
  for (const run of [throwing, rejecting]) {
    assert.deepEqual(run.result, expected.result);
    assert.deepEqual(run.order, expected.order, "no step is skipped");
  }
});

async function commandRun(onPhase: PreflightPhaseReporter) {
  const spawn: PreflightSpawn = (_file, args, opts) => ({ ...finishJudgedRun(args, opts), stdout: "\0feat(x): fine\n", stderr: "" });
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    return { code: await preflightCommand([], { spawn, onPhase, loadavg: () => [0, 0, 0], cpuCount: 1 }), lines };
  } finally {
    console.log = originalLog;
  }
}

test("preflightCommand routes fast step progress to the injected observer", async (t) => {
  const stderr: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => { stderr.push(String(chunk)); return true; });
  /** Every fast step opens and closes inside the command's own `fast` phase, on this observer and nowhere else. */
  const assertInsideFast = (order: string[], jobs: readonly string[]) => {
    const fast = order.slice(order.indexOf("started:fast") + 1, order.indexOf("returned:fast"));
    assert.deepEqual([...new Set(fast.map((entry) => entry.slice(entry.indexOf(":") + 1)))], [...jobs]);
    for (const job of jobs) assert.deepEqual(fast.filter((entry) => entry.endsWith(`:${job}`)).slice(0, 2), [`started:${job}`, `returned:${job}`]);
  };
  const core: string[] = [];
  await commandRun(({ event, phase }) => { core.push(`${event}:${phase}`); });
  assertInsideFast(core, FAST_GATE_STEPS.map(({ job }) => job));

  // A repository with its own registered profile reports through the same observer.
  const f = sandboxFastFixture(t);
  const sandbox: string[] = [];
  t.mock.method(console, "log", () => {});
  await preflightCommand(["--summary-file", join(f.dir, "summary.json")], {
    projectRoot: f.dir, spawn: recordingSpawn().spawn, projectTestSlot: { memoryHeadroom: () => undefined },
    onPhase: ({ event, phase }) => { sandbox.push(`${event}:${phase}`); },
  });
  assertInsideFast(sandbox, ["sandbox-scripts-syntax"]);
  assert.deepEqual(stderr.filter((line) => line.includes("preflight.phase")), [], "the default reporter stays unused");
});

test("preflight fast progress never writes to stdout", async () => {
  const { lines } = await commandRun(() => undefined);
  assert.equal(lines.some((line) => line.includes("preflight.phase")), false);
  const jobs = FAST_GATE_STEPS.map(({ job }) => job);
  const printed = lines.map((line) => jobs.find((job) => line.startsWith(`${job}: PASS`))).filter((job) => job !== undefined);
  assert.deepEqual(printed, jobs, "each step still prints its own line, in the gate's order");
});
