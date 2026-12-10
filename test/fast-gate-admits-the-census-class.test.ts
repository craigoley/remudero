import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

import { defaultPreflightSpawn, type PreflightSpawn } from "#src/lib/commit-message.js";
import { AUTHOR_CENSUS_ANSWERED_ENV, FAST_GATE_CENSUS_BOUND_MS, FAST_GATE_STEPS, authorCiSplit, readAuthorCiContract, runPreflightFast } from "#src/lib/ci-parity.js";

// ── W1-T2478: the fast gate admits the census class under a MEASURED bound ─────────────────────
//
// THE DEFECT. Six suites walk the whole `src/**` population and assert over it — a pure source
// scan plus a written baseline/exemption table, structurally identical to `claims`/`jscpd`/
// `depcruise`, which `rmd preflight --fast` already runs. The fast gate ran none of them, because
// `FAST_GATE_STEPS`'s old design (iii) excluded anything that spawns `node --test` BY MECHANISM,
// not by cost. `test/bound-kind-declared.test.ts` blocked #3304 on a single undeclared
// bound-shaped constant, with a clean fast run immediately before it.
//
// WHAT THIS FILE PROVES, ONE TEST GROUP PER ACCEPTANCE CLAIM (see the task shard's own
// `acceptance:` list): the four census suites this task admits (bound-kind, catch-erasure,
// negative-reachability, no-shallowing) are reachable from `--fast` and measure under
// `FAST_GATE_CENSUS_BOUND_MS`; a step that runs OVER that bound is refused BY THE MEASUREMENT,
// generically, never by a name-matched exception; the admission reason is a stated predicate;
// the mode still never shells the full suite; the bound-kind suite's own fixture proves the
// #3304 omission shape is caught; the seven pre-existing steps are untouched; a failing census
// step names itself and its own failure text; and removing the census entries restores the old
// blind spot.
//
// A FIFTH SUITE (`test/enforcement-data-carveout.test.ts`, measured ~2.1s alone in this
// environment) is deliberately NOT added here — over `FAST_GATE_CENSUS_BOUND_MS`, it stays out
// until it is made cheaper or its own cost is argued separately, refused by the same predicate a
// future entry would be, never by a written exception (task rationale, "NOT IN SCOPE").


const REAL_PACKAGE_JSON = JSON.stringify({
  scripts: Object.fromEntries(FAST_GATE_STEPS.map((s) => [s.script, "echo stub"])),
});

/** Records every spawn call and answers from a lookup table keyed by a substring of
 *  `[file, ...args].join(" ")`, falling back to a clean `{status: 0}` for anything unlisted —
 *  duplicated locally per test/preflight-fast-mode.test.ts's own file-scoping convention. */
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

const CENSUS_STEPS = FAST_GATE_STEPS.filter((s) => s.boundMs !== undefined);
const NON_CENSUS_STEPS = FAST_GATE_STEPS.filter((s) => s.boundMs === undefined);

// ═══════════════════ acceptance: "the fast gate runs every census suite that ═══════════════════
// ═══════════════════ measures under the per-step bound" ═════════════════════════════════════

test("FAST_GATE_STEPS: exactly seven census entries, each bound at the shared FAST_GATE_CENSUS_BOUND_MS constant — never a one-off number per entry", () => {
  // W1-T2695 added a fifth (`authority-census`) under the same measured predicate this task's own
  // header describes — not the `enforcement-data-carveout` suite this file's header excludes.
  // W1-T2898 added a sixth (`ledger-literal-census`) on the same terms: clause (a) satisfied, and
  // MEASURED at a 452ms median, well under the shared bound. W1-T4422 added a seventh (`no-draft-pr-census`), measured at a
  // 1296ms median.
  assert.equal(CENSUS_STEPS.length, 7, "the task admits four of the six measured census suites, plus W1-T2695's authority-census, W1-T2898's ledger-literal-census and W1-T4422's no-draft-pr-census");
  for (const step of CENSUS_STEPS) {
    assert.equal(step.boundMs, FAST_GATE_CENSUS_BOUND_MS, `${step.job} must reference the shared PRIMARY CONTROL constant`);
  }
  assert.equal(
    NON_CENSUS_STEPS.length,
    14,
    "the seven pre-existing npm-script gates plus W1-T2491's branch-shape gate, W1-T2488's source-size-ratchet, the " +
      "comment-load ratchet, W1-T3702's lint-plan gate and the plan-shaped self-path-proof ratchet (a dir-walk suite, " +
      "so a plain step rather than a census member), plus W1-T4433's tree-derived rule-check runner, plus " +
      "W1-T6435's census-precheck (the pre-push hook's own command)",
  );
});

/** Observe the production spawn without replacing the command or its outcome. */
function recordingRealSpawn() {
  const calls: { args: string[]; result: ReturnType<PreflightSpawn> }[] = [];
  const spawn: PreflightSpawn = (file, args, opts) => {
    const result = defaultPreflightSpawn(file, args, opts);
    calls.push({ args, result });
    return result;
  };
  return { spawn, calls };
}

function assertCommandOutcomes(
  result: ReturnType<typeof runPreflightFast>,
  steps: typeof CENSUS_STEPS,
  calls: ReturnType<typeof recordingRealSpawn>["calls"],
) {
  assert.equal(calls.length, steps.length, "every command runs once under the controlled clock");
  assert.equal(result.steps.length, steps.length);
  for (const [index, step] of steps.entries()) {
    const command = calls[index];
    const reported = result.steps[index];
    assert.deepEqual(command.args, ["run", "--silent", step.script]);
    assert.notEqual(command.result.status, null, `${step.job}: command must actually exit: ${command.result.error}`);
    assert.equal(reported.name, step.job);
    assert.equal(reported.ok, command.result.status === 0, `${step.job} must preserve its real exit status`);
    assert.ok(reported.detail.startsWith(`${step.job}: ${reported.ok ? "PASS" : "FAIL"}`), reported.detail);
    if (!reported.ok) {
      const output = (command.result.stdout + command.result.stderr).trim();
      assert.ok(reported.detail.endsWith(output), `${step.job} must retain its real failure output`);
    }
    assert.doesNotMatch(reported.detail, /RUNAWAY|BOUND EXCEEDED/, "timing admission has separate deterministic tests");
  }
  assert.equal(result.ok, calls.every(({ result }) => result.status === 0), "aggregate status reflects command outcomes");
}

test("runPreflightFast: run for real (unmocked, real spawn, real package.json) over ONLY the census entries preserves each command's actual outcome", () => {
  // A census can legitimately reject the current tree. This integration test owns command
  // orchestration; each census owns its assertions and runs independently in CI. Control only
  // the clock so host contention cannot trigger re-measures in this outcome comparison.
  const { spawn, calls } = recordingRealSpawn();
  let tick = 0;
  const result = runPreflightFast(REPO_ROOT, { spawn, steps: CENSUS_STEPS, now: () => tick++ * 1000 });
  assertCommandOutcomes(result, CENSUS_STEPS, calls);
  for (const { result: command } of calls) {
    assert.match(command.stdout, /(?:^|\n)(?:#|ℹ) tests [1-9][0-9]*/, "the nested census must run tests, never silently skip them");
  }
});

test("W1-T7248 pins the cause of the intermittent failure", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-test-fast-gate-outcomes-"));
  try {
    // Real npm commands force a failure before a success, independent of the repository's
    // census findings. Both output streams must survive, and a later success cannot erase FAIL.
    writeFileSync(join(root, "outcome.cjs"),
      'console.log(`stdout-${process.argv[2]}`); console.error(`stderr-${process.argv[2]}`); process.exit(Number(process.argv[2]));\n');
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: {
      "fixture-fails": "node outcome.cjs 7",
      "fixture-passes": "node outcome.cjs 0",
    } }));
    const steps = [
      { job: "fixture-failure-census", script: "fixture-fails", reason: "failure before success", boundMs: FAST_GATE_CENSUS_BOUND_MS },
      { job: "fixture-success-census", script: "fixture-passes", reason: "success after failure", boundMs: FAST_GATE_CENSUS_BOUND_MS },
    ];
    const { spawn, calls } = recordingRealSpawn();
    let tick = 0;
    const result = runPreflightFast(root, { spawn, steps, now: () => tick++ * 1000 });
    assert.deepEqual(calls.map(({ result }) => result.status), [7, 0], "positive control: real failure before real success");
    assertCommandOutcomes(result, steps, calls);
    assert.deepEqual(result.steps.map((step) => step.ok), [false, true]);
    assert.match(result.steps[0].detail, /stdout-7/);
    assert.match(result.steps[0].detail, /stderr-7/);
    assert.equal(result.ok, false, "later success must not conceal the earlier failure");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ═══════════════════ acceptance: "a census suite measured over the bound is refused by ═════════
// ═══════════════════ the bound and not by an exception" ═════════════════════════════════════

// W1-T2545 RETARGETED THIS TEST, and only this one. The mechanism it pins is unchanged in
// kind — a step is still refused BY MEASURED COST, with its own exit code irrelevant, and still
// through a synthetic job name production source never mentions. What changed is the number the
// measurement is compared against: an ABSOLUTE ceiling ejected its own entries as the corpus they
// walk grew (measured on main: 2509ms against 2000ms, own result "would have PASSed", whole gate
// FAIL), so the refusal is a multiple of the SAME RUN's own census durations (W1-T3408: the
// MEDIAN of them, not the minimum — a single cheap sibling cannot manufacture the ratio, so this
// fixture carries two cheap siblings, not one, to give the median something to be).
test("runPreflightFast: an entry whose OWN measured wall time runs away from its siblings is refused as RUNAWAY even though its command exits zero — proven against a synthetic job name the production source never mentions, so the mechanism cannot be a name-matched exception", () => {
  const { spawn } = recordingSpawn(); // every call returns {status: 0} — the underlying command WOULD pass
  // Three steps, six reads: two cheap siblings (0->1000ms, 1000->2000ms) then the runaway
  // 2000->32000ms (30s, well over 4x the 1000ms median of [1000, 1000, 30000]).
  const clockTicks = [0, 1000, 1000, 2000, 2000, 32000, 32000, 62000, 62000, 63000]; // then one re-measure, also 30s, then the 1000ms reference re-time (W1-T5676)
  let tick = 0;
  const now = () => clockTicks[tick++];
  const syntheticSteps = [
    { job: "synthetic-cheap-census-zzq", script: "synthetic-cheap-census-zzq", reason: "test fixture only", boundMs: FAST_GATE_CENSUS_BOUND_MS },
    { job: "synthetic-cheap2-census-zzq", script: "synthetic-cheap2-census-zzq", reason: "test fixture only", boundMs: FAST_GATE_CENSUS_BOUND_MS },
    { job: "synthetic-slow-census-zzq", script: "synthetic-slow-census-zzq", reason: "test fixture only", boundMs: FAST_GATE_CENSUS_BOUND_MS },
  ];
  const packageJsonText = JSON.stringify({
    scripts: {
      "synthetic-cheap-census-zzq": "echo stub",
      "synthetic-cheap2-census-zzq": "echo stub",
      "synthetic-slow-census-zzq": "echo stub",
    },
  });

  const result = runPreflightFast(REPO_ROOT, { spawn, now, steps: syntheticSteps, packageJsonText });
  const step = result.steps[2];

  assert.equal(step.ok, false);
  assert.match(step.detail, /RUNAWAY/);
  assert.doesNotMatch(step.detail, /NaN/, "the fake clock covers the reference re-time");
  assert.match(step.detail, /re-timed back to back at 1000ms/, "the fake clock covers the reference re-time");
  assert.match(step.detail, /would have PASSed/, "the underlying command DID succeed — refusal is the measured bound, not the command's own exit code");
  assert.doesNotMatch(step.detail, /FAIL —/, "must not be reported as an ordinary command failure");
  assert.equal(result.ok, false);
  assert.equal(result.steps[0].ok, true, "a cheap sibling is untouched — a refusal is per-entry, never a class ejection");
  assert.equal(result.steps[1].ok, true, "the other cheap sibling is untouched too");
});

test("src/lib/ci-parity.ts contains no per-job-name branch deciding admission — the generic bound above fired for a job name the module's own source text never mentions", () => {
  const source = readFileSync(join(REPO_ROOT, "src", "lib", "ci-parity.ts"), "utf8");
  assert.doesNotMatch(source, /synthetic-slow-census-zzq/, "sanity: the fixture name really is foreign to production source");
  assert.doesNotMatch(source, /job\s*===\s*["']/, "no `job === \"...\"` branch anywhere in the module — admission is never decided by matching a job's own name");
});

// ═══════════════════ acceptance: "admission is decided by a stated predicate rather than ═══════
// ═══════════════════ an enumerated list" ═════════════════════════════════════════════════════

test("FAST_GATE_STEPS: every census entry's reason states the predicate (the tracked population it walks, that it asserts over every file, and its own baseline/exemption table) rather than resting on bare list membership", () => {
  for (const step of CENSUS_STEPS) {
    assert.match(step.reason, /walks tracked/, `${step.job}: reason must name the population it walks`);
    assert.match(step.reason, /asserts/, `${step.job}: reason must state what it asserts`);
    assert.match(step.reason, /baseline|EXEMPTIONS|grandfather/i, `${step.job}: reason must name its baseline/exemption table`);
  }
});

// ═══════════════════ acceptance: "the fast gate still never shells the full suite" ══════════════

test("package.json: every census:* script names exactly ONE test file, never the test/**/*.test.ts glob, test:ci, or a bare npm test", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  for (const step of CENSUS_STEPS) {
    const command = pkg.scripts[step.script];
    assert.ok(command, `package.json must declare "${step.script}"`);
    assert.doesNotMatch(command, /test:ci/, `${step.script} must not shell test:ci`);
    assert.doesNotMatch(command, /test\/\*\*/, `${step.script} must not shell the test/**/*.test.ts glob`);
    assert.doesNotMatch(command, /\bnpm (run )?test\b/, `${step.script} must not shell npm test`);
    const testFileMatches = command.match(/test\/[\w.\-/]+\.test\.ts/g) ?? [];
    assert.equal(testFileMatches.length, 1, `${step.script} must name exactly one test file, got: ${command}`);
  }
});

function withoutAuthorCensusAnswer<T>(operation: () => T): T {
  const inherited = process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  delete process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  try { return operation(); }
  finally {
    if (inherited === undefined) delete process.env[AUTHOR_CENSUS_ANSWERED_ENV];
    else process.env[AUTHOR_CENSUS_ANSWERED_ENV] = inherited;
  }
}

test("runPreflightFast: mocked end-to-end over all fourteen FAST_GATE_STEPS, no spawn call ever names test:ci, a bare npm test, or the test/**/*.test.ts glob", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-fast-gate-steps-"));
  mkdirSync(join(root, "plan/tasks.d"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { spawn, calls } = recordingSpawn();
  withoutAuthorCensusAnswer(() => runPreflightFast(root, { spawn, packageJsonText: REAL_PACKAGE_JSON }));
  assert.equal(calls.length, FAST_GATE_STEPS.length, "exactly one spawn per curated step, no extras");
  for (const [index, call] of calls.entries()) {
    const key = [call.file, ...call.args].join(" ");
    assert.doesNotMatch(key, /test:ci/);
    assert.doesNotMatch(key, /test\/\*\*/);
    if (FAST_GATE_STEPS[index]?.runner === "rule-checks") {
      assert.equal(call.file, process.execPath);
      assert.deepEqual(call.args, ["--import", "tsx", "scripts/list-rule-suites.mjs", "--run"]);
    } else if (FAST_GATE_STEPS[index]?.runner === "census-precheck") {
      assert.equal(call.file, process.execPath);
      assert.deepEqual(call.args, ["scripts/census-precheck.mjs", "--base", "origin/main"]);
    } else {
      assert.equal(call.file, "npm", "ordinary FAST_GATE_STEPS entries remain npm-script calls");
    }
  }
});

test("mocked preflight steps isolate and restore an inherited head-bound census answer", () => {
  const inherited = process.env[AUTHOR_CENSUS_ANSWERED_ENV];
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const answer = `${head}:ok`;
  try {
    process.env[AUTHOR_CENSUS_ANSWERED_ENV] = answer;
    const answered = recordingSpawn();
    runPreflightFast(REPO_ROOT, { spawn: answered.spawn, packageJsonText: REAL_PACKAGE_JSON });
    // W1-T12511: the matching answer marks the author static stage, which runs only the steps no CI job runs.
    const authorSteps = authorCiSplit(readAuthorCiContract(REPO_ROOT)).staticSteps;
    assert.ok(authorSteps.some((s) => s.runner === "census-precheck"), "the census step stays on the author path");
    assert.equal(answered.calls.length, authorSteps.length - 1, "matching author answer skips the actual census spawn");
    const isolated = recordingSpawn();
    withoutAuthorCensusAnswer(() => runPreflightFast(REPO_ROOT,
      { spawn: isolated.spawn, packageJsonText: REAL_PACKAGE_JSON }));
    assert.equal(isolated.calls.length, FAST_GATE_STEPS.length, "mocked full-step contract includes every step");
    assert.equal(process.env[AUTHOR_CENSUS_ANSWERED_ENV], answer, "the enclosing author's answer survives the test");
    assert.throws(() => withoutAuthorCensusAnswer(() => { throw new Error("fixture-error"); }), /fixture-error/);
    assert.equal(process.env[AUTHOR_CENSUS_ANSWERED_ENV], answer, "errors also restore the enclosing context");
  } finally {
    if (inherited === undefined) delete process.env[AUTHOR_CENSUS_ANSWERED_ENV];
    else process.env[AUTHOR_CENSUS_ANSWERED_ENV] = inherited;
  }
});


// ═══════════════════ acceptance: "the bound-kind census now fails a fast run on the ════════════
// ═══════════════════ omission that reddened the build" ══════════════════════════════════════

test("census:bound-kind targets test/bound-kind-declared.test.ts, and that suite's OWN fixture PROPERTY test proves an undeclared, non-grandfathered bound-shaped constant (the #3304 ADOPTION_MINT_CEILING shape) is reported as a violation — run directly, unmocked, filtered to that one property", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const command = pkg.scripts["census:bound-kind"];
  assert.match(command, /test\/bound-kind-declared\.test\.ts/, "census:bound-kind must target the bound-kind census file");

  // NODE_TEST_CONTEXT/NODE_OPTIONS stripped — same isolation test/reapable-prefix.test.ts and
  // test/route-scope-matrix.test.ts already establish for a nested `node --test` spawned from
  // WITHIN a `node --test` run (this file's own): left inherited, the child's own recursion
  // guard silently "skips running files" and exits 0 having asserted nothing, which is exactly
  // the false-PASS shape src/lib/ci-parity.ts's `withoutNodeTestContext` exists to prevent in
  // `runPreflightFast` itself — this direct call needs the identical guard.
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_OPTIONS;
  // W1-T2732: blank the coverage session var too -- `delete` is a no-op on it, and an unblanked
  // value would silently enrol this child in whatever coverage session is running this suite.
  childEnv.NODE_V8_COVERAGE = undefined;
  const output = execFileSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      "--import",
      "tsx",
      "--import",
      "./test/setup/tmp-hygiene.ts",
      "--test-name-pattern",
      "newly added bound-shaped constant with no declared kind fails and names it",
      "test/bound-kind-declared.test.ts",
    ],
    { cwd: REPO_ROOT, encoding: "utf8", env: childEnv },
  );
  assert.match(
    output,
    /# pass 1/,
    "the fixture PROPERTY test — which plants an undeclared bound-shaped constant and asserts it is reported as a violation, the exact #3304 shape — itself passes, proving the detection this census step now runs is real",
  );
});

test("FAST_GATE_STEPS now includes bound-kind-census wired to census:bound-kind — a --fast run reaches this suite for the first time", () => {
  assert.ok(FAST_GATE_STEPS.some((s) => s.job === "bound-kind-census" && s.script === "census:bound-kind"));
});

// ═══════════════════ acceptance: "every previously admitted fast step is still admitted ════════
// ═══════════════════ and still passes" ═══════════════════════════════════════════════════════

test("FAST_GATE_STEPS: the seven pre-existing entries carry no boundMs — this task does not re-audit their admission basis", () => {
  for (const step of NON_CENSUS_STEPS) {
    assert.equal(step.boundMs, undefined, `${step.job} must not carry a boundMs — its admission is unchanged by W1-T2478`);
  }
});

test("runPreflightFast: mocked, the seven pre-existing steps behave exactly as before this task — PASS, never timed, never BOUND EXCEEDED", () => {
  const { spawn } = recordingSpawn();
  const result = runPreflightFast(REPO_ROOT, { spawn, packageJsonText: REAL_PACKAGE_JSON });
  for (const step of NON_CENSUS_STEPS) {
    const reported = result.steps.find((s) => s.name === step.job);
    assert.ok(reported, `${step.job} missing from the result`);
    assert.equal(reported.ok, true, `${step.job}: ${reported.detail}`);
    assert.doesNotMatch(reported.detail, /BOUND EXCEEDED/, `${step.job} carries no boundMs and must never be timed`);
  }
});

test("package.json: the seven pre-existing FAST_GATE_STEPS commands retain their declared implementations", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts["cli-reference:check"], "tsx scripts/generate-cli-reference.mjs --check");
  assert.equal(pkg.scripts["claims"], "node scripts/claims-check.mjs");
  assert.equal(pkg.scripts["learnings-budget-ratchet"], "node scripts/learnings-budget-ratchet.mjs");
  // W1-T2907 widened the duplication gate to read scripts/ as well as src/ — that is the task's
  // own point ("the duplication gate reads scripts as well as src"), not drift. What this
  // assertion guards is that the CENSUS ADMISSION did not disturb the pre-existing steps; a
  // later, deliberate scope change to one of them is a different thing and is recorded here.
  assert.equal(pkg.scripts["jscpd"], "jscpd src scripts --config .jscpd.json");
  // W1-T16488: dependency-cruiser's own CLI, which bounds syntax-tree retention itself since 18.9.0.
  assert.equal(pkg.scripts["depcruise"], "depcruise src --config .dependency-cruiser.cjs");
  assert.equal(pkg.scripts["api-client:check"], "node scripts/generate-api-client.mjs --check");
  assert.equal(pkg.scripts["no-hand-rolled-fetch:check"], "node scripts/no-hand-rolled-fetch-check.mjs");
});

// ═══════════════════ acceptance: "the per-step bound is documented as a primary control and ════
// ═══════════════════ never as a backstop" ════════════════════════════════════════════════════

test("src/lib/ci-parity.ts documents the bound as a PRIMARY CONTROL and never labels it a backstop", () => {
  const source = readFileSync(join(REPO_ROOT, "src", "lib", "ci-parity.ts"), "utf8");
  // The bound-kind convention: the tag sits in the doc block directly above the bound's declaration.
  const lines = source.split("\n");
  const decl = lines.findIndex((line) => line.startsWith("export const FAST_GATE_CENSUS_BOUND_MS "));
  assert.ok(decl > 0, "sanity: FAST_GATE_CENSUS_BOUND_MS must still be declared");
  let start = decl;
  while (start > 0 && /^\s*(?:\/\*\*|\*|\/\/)/.test(lines[start - 1]!)) start--;
  assert.match(lines.slice(start, decl).join("\n"), /PRIMARY CONTROL/, "the bound's own doc block must tag its kind");
  assert.doesNotMatch(source, /is a backstop|as a backstop\b/i, "the bound must never itself be documented as a backstop");
});

// ═══════════════════ acceptance: "a failing census step names which suite failed rather than ═══
// ═══════════════════ a bare non-zero exit" ═══════════════════════════════════════════════════

test("runPreflightFast: a census step that genuinely fails (elapsed under the bound) reports the job name AND the captured failure text — never a bare non-zero exit, and never confused with BOUND EXCEEDED", () => {
  const failingOutput =
    "not ok 1 - PROPERTY every bound-shaped constant under src/ either declares its kind or is grandfathered\n" +
    "  ---\n" +
    "  error: undeclared, non-grandfathered bound(s): src/lib/newbound.ts:NEW_FEATURE_CAP\n";
  const { spawn } = recordingSpawn({ "census:bound-kind": { status: 1, stdout: failingOutput } });
  const result = runPreflightFast(REPO_ROOT, { spawn, packageJsonText: REAL_PACKAGE_JSON, steps: CENSUS_STEPS });

  const step = result.steps.find((s) => s.name === "bound-kind-census")!;
  assert.equal(step.ok, false);
  assert.match(step.detail, /^bound-kind-census: FAIL/, "named by its own job, not a bare exit code");
  assert.match(step.detail, /NEW_FEATURE_CAP/, "names the offending suite's own failure text, not just a status");
  assert.doesNotMatch(step.detail, /BOUND EXCEEDED/, "a genuine assertion failure under the bound must read as FAIL, not BOUND EXCEEDED");
});

// ═══════════════════ acceptance: "removing the census steps makes the omission pass a fast ═════
// ═══════════════════ run again" ══════════════════════════════════════════════════════════════

test("runPreflightFast: with the census entries removed from `steps`, a spawn that WOULD fail every census script is never even invoked for them — the fast gate goes back to blind, exactly the shape that let #3304 through a clean fast run", () => {
  const { spawn, calls } = recordingSpawn(Object.fromEntries(CENSUS_STEPS.map((s) => [s.script, { status: 1, stdout: "would have failed" }])));
  const result = runPreflightFast(REPO_ROOT, { spawn, packageJsonText: REAL_PACKAGE_JSON, steps: NON_CENSUS_STEPS });

  for (const step of CENSUS_STEPS) {
    const call = calls.find((c) => c.args.includes(step.script));
    assert.equal(call, undefined, `${step.script} must never be spawned once the census steps are removed from the list`);
  }
  // 14: the 12 existing non-census gates plus the tree-derived rule-check runner and W1-T6435's census-precheck.
  assert.equal(result.steps.length, 14);
  assert.equal(result.ok, true, "with every pre-existing step at its default clean PASS and no census step present, the run reads green — the exact blind spot #3304 fell through");
});
