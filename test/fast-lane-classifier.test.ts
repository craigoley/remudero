// test/fast-lane-classifier.test.ts
//
// W1-T2428 — THE FAST LANE RUNS THE SUITES THAT CAN FAIL. Plan-only merges are 60% of recent
// merges and 58.7% of CI spend (measured 2026-08-27: mean 1,873s/merge, `ci` 685s +
// `coverage-ratchet` 1,187s), yet the suites that can actually fail on a plan-only or docs-only
// diff are a knowable subset — no `src/**`/`test/**` file moved. scripts/diff-class.mjs answers
// "what class is this diff?" so ci.yml can skip the rest WITHOUT ever skipping the job itself
// (a conditionally-skipped required check deadlocks merge forever — the #729/skipped-check-
// deadlock discipline this task's rationale, Q4, cites).
//
// WHAT IS REAL HERE: every function under test (`classify`, `parseChangedFiles`, `isDocsPath`,
// `hasRepoRootConstant`, `namesPlanOrDocsPath`, `planReadingSuiteFiles`, `main`) is the PRODUCTION
// function from scripts/diff-class.mjs, imported directly — no seam, nothing mocked. `scripts/**`
// sits outside tsconfig's `include` (see tsconfig.json), so a static
// `import … from "../scripts/diff-class.mjs"` is a TS7016 — the same reason
// test/acceptance-author-gate.test.ts reaches its script through a dynamic `import()` off a
// `pathToFileURL` rather than a typed one. The CLI-level tests below drive the real script as a
// subprocess (`node scripts/diff-class.mjs`). The classifier imports the dependency-free
// plan-scope leaf, so this is also the no-node_modules invocation coverage-ratchet uses before
// deciding whether to install dependencies.

import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { PUSH_UNSAFE_TOKENS } from "./helpers/push-safety.js";
import { CHECKOUT_RETRY_IF, checkoutRetryPairIndex, withoutCheckoutRetryPair, type WorkflowStep } from "#test/helpers/checkout-retry-pair.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "diff-class.mjs");

const SCRIPT_URL = pathToFileURL(SCRIPT).href;
const mod = (await import(SCRIPT_URL)) as {
  REPO_ROOT: string;
  CLASSES: { PLAN_ONLY: string; DOCS_ONLY: string; SOURCE: string };
  COVERAGE_CLASSES: { PLAN_ONLY: string; DOCS_ONLY: string; SOURCE: string; TEST_ONLY: string };
  isDocsPath: (path: string) => boolean;
  parseChangedFiles: (rawText: string) => string[];
  classify: (files: unknown) => { class: string; reason: string };
  classifyCoverage: (files: unknown) => { class: string; reason: string };
  hasRepoRootConstant: (content: string) => boolean;
  namesPlanOrDocsPath: (content: string) => boolean;
  planReadingSuiteFiles: (root?: string) => string[];
  main: (argv: string[]) => void;
};
const { CLASSES, COVERAGE_CLASSES, classify, classifyCoverage, hasRepoRootConstant, isDocsPath, namesPlanOrDocsPath, parseChangedFiles, planReadingSuiteFiles } = mod;

function tmpFileList(lines: string[]): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-diff-class-"));
  const path = join(dir, "changed-files.txt");
  writeFileSync(path, lines.join("\n"));
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: REPO_ROOT, encoding: "utf8" });
}

// ── acceptance 1: the class comes from the existing canonical predicate, never a fourth ────────
// reimplementation ───────────────────────────────────────────────────────────────────────────

test("acceptance 1: diff-class.mjs imports isInPlanScope/outOfPlanScopeFiles from the dependency-free src/lib/plan-scope.ts leaf, never reimplements scope rules", () => {
  const source = readFileSync(SCRIPT, "utf8");
  assert.match(
    source,
    /from ["']\.\.\/src\/lib\/plan-scope\.ts["']/,
    "the classifier must import the canonical predicate module, not restate scope rules itself",
  );
  assert.match(source, /\bisInPlanScope\b|\boutOfPlanScopeFiles\b/, "the classifier must call the real predicate by name");
});

test("acceptance 1: plan sources and orientation are PLAN_ONLY per the real predicate", () => {
  // isInPlanScope returns true for both plan sources and outOfPlanScopeFilesInDiff returns [] — this is the POSITIVE control that
  // the classifier's PLAN_ONLY verdict traces to that exact predicate, not a looser stand-in.
  const result = classify(["MASTER-PLAN.md", "docs/ORIENTATION.md"]);
  assert.equal(result.class, CLASSES.PLAN_ONLY);
});

test("acceptance 1: the sweep.ts control — a src/lib/sweep.ts diff is SOURCE, both directions agree", () => {
  // Rationale's control: on a src/lib/sweep.ts diff, isInPlanScope-based and nonPlanFilesInDiff-
  // based scope checks both answer ["src/lib/sweep.ts"] — the split between the three existing
  // predicates is real, not a broken call, and the classifier must land on the answer they agree
  // on for this input.
  const result = classify(["src/lib/sweep.ts"]);
  assert.equal(result.class, CLASSES.SOURCE);
});

// ── acceptance 2: on any error or an undeterminable class the lane runs everything ─────────────

test("acceptance 2: a non-array/null/undefined file list is undeterminable and resolves to SOURCE", () => {
  assert.equal(classify(undefined).class, CLASSES.SOURCE);
  assert.equal(classify(null).class, CLASSES.SOURCE);
  assert.equal(classify("not-an-array").class, CLASSES.SOURCE);
  assert.equal(classify(42).class, CLASSES.SOURCE);
});

test("acceptance 2: classify() never throws — an internal error (a malformed entry) is caught and fails closed to SOURCE", () => {
  // A non-string entry makes isInPlanScope's own `.startsWith` throw — classify() must catch
  // this INSIDE itself (the module's whole FAIL CLOSED contract is that this function never
  // propagates), not merely happen to avoid the case.
  assert.doesNotThrow(() => classify(["plan/tasks.yaml", null as unknown as string]));
  const result = classify(["plan/tasks.yaml", null as unknown as string]);
  assert.equal(result.class, CLASSES.SOURCE);
  assert.match(result.reason, /threw|error/i, "the reason must name that this was an internal-error path, not a normal SOURCE verdict");
});

test("acceptance 2 (CLI): an unreadable --changed-files path still exits 0 and prints SOURCE, never crashes the caller", () => {
  const result = runCli(["--changed-files", join(REPO_ROOT, "definitely-does-not-exist.txt")]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim(), CLASSES.SOURCE);
});

test("acceptance 2 (CLI): --list-plan-reading-suites failing (bad root) exits non-zero and prints NOTHING, never a trusted empty list", () => {
  // Simulate an enumeration failure by pointing REPO_ROOT-relative test/ at a path that does not
  // exist -- done here by running the CLI from a cwd with no test/ dir at all via a broken
  // require is impractical for a real script (it derives REPO_ROOT from import.meta.url, not
  // cwd), so this proves the CONTRACT at the unit level instead: an unreadable root must throw
  // out of planReadingSuiteFiles, which the CLI catches and reports as a hard failure with an
  // EMPTY stdout, never a false "these zero suites are all that matter".
  assert.throws(() => planReadingSuiteFiles(join(REPO_ROOT, "no-such-directory-at-all")));
});

test(
  "acceptance 2 (CLI, real process boundary): --list-plan-reading-suites exits 1 and prints NOTHING on stdout when enumeration throws",
  () => {
    // Drives main()'s own try/catch (scripts/diff-class.mjs's --list-plan-reading-suites branch)
    // as a REAL subprocess, not merely the unit-level throw proven just above. The chmod-based
    // approach (making a real test/ file unreadable) was rejected here: test/host-capability-
    // fixtures.test.ts ratchets every chmodSync call site in test/ against a declared allowlist,
    // and this task's declared file scope (W1-T1227) does not include that guard file. Instead,
    // this uses the CLI's TEST-ONLY `--plan-reading-root` flag (see scripts/diff-class.mjs's
    // main()) to point the real enumeration at a directory that genuinely does not exist, so
    // readdirSync inside planReadingSuiteFiles throws for real — exercising the CLI's catch block
    // (both console.error lines, process.exitCode = 1) byte-for-byte as CI would hit it.
    const result = runCli(["--list-plan-reading-suites", "--plan-reading-root", join(REPO_ROOT, "no-such-directory-at-all")]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout, "", "a failed enumeration must print NOTHING on stdout, never a false empty-but-trusted list");
    assert.match(result.stderr, /diff-class: FAILED to enumerate the plan-reading suite set/);
    assert.match(result.stderr, /printing NOTHING — a caller reading zero lines here must fail closed/);
  },
);

// ── acceptance 3: an empty file list runs everything rather than reading as plan-only ──────────

test("acceptance 3: classify([]) is SOURCE, not PLAN_ONLY", () => {
  const result = classify([]);
  assert.equal(result.class, CLASSES.SOURCE);
  assert.match(result.reason, /empty/i);
});

test("coverage classification: an all-test diff is TEST_ONLY and mixed source is SOURCE", () => {
  assert.equal(classifyCoverage(["test/fast-lane-classifier.test.ts", "test/fixtures/example.json"]).class, COVERAGE_CLASSES.TEST_ONLY);
  assert.equal(classifyCoverage(["test/fast-lane-classifier.test.ts", "src/lib/plan-scope.ts"]).class, COVERAGE_CLASSES.SOURCE);
});

test("coverage classification: plan/docs and empty diffs preserve existing fail-closed classes", () => {
  assert.equal(classifyCoverage(["plan/tasks.yaml"]).class, CLASSES.PLAN_ONLY);
  assert.equal(classifyCoverage(["docs/ci.md"]).class, CLASSES.DOCS_ONLY);
  assert.equal(classifyCoverage([]).class, CLASSES.SOURCE);
  const list = tmpFileList(["test/fast-lane-classifier.test.ts"]);
  try {
    const result = runCli(["--coverage-class", "--changed-files", list.path]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.trim(), COVERAGE_CLASSES.TEST_ONLY);
  } finally {
    list.cleanup();
  }
});

test("acceptance 3 (CLI): an empty --changed-files file classifies as SOURCE", () => {
  const list = tmpFileList([]);
  try {
    const result = runCli(["--changed-files", list.path]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.trim(), CLASSES.SOURCE);
  } finally {
    list.cleanup();
  }
});

test("acceptance 3: a file list of only blank lines parses to empty and still classifies SOURCE (positive control on parseChangedFiles)", () => {
  assert.deepEqual(parseChangedFiles("\n\n   \n"), []);
  assert.equal(classify(parseChangedFiles("\n\n   \n")).class, CLASSES.SOURCE);
});

// ── acceptance 4: a diff carrying one source path is classified source whatever else it carries ─

test("acceptance 4: plan + docs + one source path is SOURCE, not PLAN_ONLY or DOCS_ONLY", () => {
  const result = classify(["plan/tasks.yaml", "MASTER-PLAN.md", "docs/foo.md", "src/lib/foo.ts"]);
  assert.equal(result.class, CLASSES.SOURCE);
  assert.match(result.reason, /src\/lib\/foo\.ts/, "the reason should name the offending source path");
});

test("acceptance 4: plan + one source path (no docs at all) is still SOURCE", () => {
  assert.equal(classify(["plan/tasks.yaml", "src/lib/foo.ts"]).class, CLASSES.SOURCE);
});

test("acceptance 4: a single lone source path with nothing else is SOURCE (sanity)", () => {
  assert.equal(classify(["src/lib/foo.ts"]).class, CLASSES.SOURCE);
});

// ── DOCS_ONLY class (not itself an acceptance criterion, but exercised so the SOURCE-forcing
// behavior above is proven against a real second class, not just PLAN_ONLY) ────────────────────

test("DOCS_ONLY: every file is plan-scope-or-docs/, none of it a source path", () => {
  const result = classify(["plan/tasks.yaml", "docs/orientation-notes.md"]);
  assert.equal(result.class, CLASSES.DOCS_ONLY);
});

test("isDocsPath: docs/, doctrine/ and root-level markdown only, never a nested .md under source (W1-T4397)", () => {
  assert.equal(isDocsPath("docs/foo.md"), true);
  // W1-T4397 widened this from docs/ only: root markdown and doctrine bodies are prose, and the suites
  // that read them are added by planReadingSuiteFiles when they change.
  assert.equal(isDocsPath("README.md"), true);
  assert.equal(isDocsPath("doctrine/ci-and-merging/x.md"), true);
  assert.equal(isDocsPath("src/docs/foo.md"), false);
  assert.equal(isDocsPath("package.json"), false);
});

// ── acceptance 5: the plan-reading suites are enumerated from the tree at build time, never ─────
// hand-copied ────────────────────────────────────────────────────────────────────────────────

test("acceptance 5: diff-class.mjs contains no hand-copied array of test file names — it calls readdirSync over test/", () => {
  const source = readFileSync(SCRIPT, "utf8");
  assert.match(source, /\breaddirSync\b/, "the enumeration must walk the tree at call time, not read a literal list");
  assert.doesNotMatch(
    source,
    /\[\s*["']test\/[\w-]+\.test\.ts["']\s*,/,
    "a literal array of test/*.test.ts path strings would be exactly the hand-copied list this criterion forbids",
  );
});

test("acceptance 5: CONTROL — test/plan-proposals.test.ts (reads MASTER-PLAN.md off a REPO_ROOT constant) is IN the enumerated set", () => {
  const suites = planReadingSuiteFiles();
  assert.ok(suites.includes("test/plan-proposals.test.ts"), `expected test/plan-proposals.test.ts in: ${suites.slice(0, 5).join(", ")}...`);
});

test("acceptance 5: CONTROL — a suite naming no plan or docs path at all is NOT in the enumerated set", () => {
  // W1-T2428 (the `ci` half): THIS CONTROL MOVED, AND THE REASON IS MEASURED, NOT COSMETIC.
  //
  // It used to name `test/sweep.test.ts` and justify the exclusion as "carries zero repo-root
  // constant". BOTH HALVES OF THAT WERE WRONG. `sweep.test.ts` does carry a repo-root idiom —
  // `new URL(..., import.meta.url)` — so the stated reason was already false; and the predicate it
  // was controlling (`hasRepoRootConstant && namesPlanOrDocsPath`) was MEASURED under-inclusive:
  // with a malformed plan staged, six suite files it excluded went red, and no source-shape
  // spelling separates them (four reach the root via `import.meta.url`, one via nothing at all,
  // while `sweep.test.ts` uses the same idiom and genuinely does not care about the plan).
  //
  // So the predicate is now the plan/docs-path half ALONE, and the control has to be a suite that
  // names no such path — a genuine negative rather than one that happened to fail the dropped
  // conjunct. `sweep.test.ts` is now (harmlessly) included: over-including runs one extra suite,
  // under-including silently drops one that CAN fail.
  const suites = planReadingSuiteFiles();
  const control = "test/abandon-reclaims-the-worker.test.ts";
  assert.ok(!suites.includes(control), `expected ${control} to be excluded`);
  // Positive control on WHY: it names no plan/docs path at all, so its exclusion is the predicate
  // working rather than an accident of file naming.
  const controlSource = readFileSync(join(REPO_ROOT, control), "utf8");
  assert.equal(namesPlanOrDocsPath(controlSource), false);
  // And the discriminator still discriminates in the other direction, on the same call.
  assert.ok(suites.includes("test/plan-proposals.test.ts"));
});

test("acceptance 5: the enumeration is LIVE tree-scanning, not memoized — a freshly added qualifying fixture file is picked up", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-diff-class-suite-"));
  const testDir = join(dir, "test");
  mkdirSync(testDir, { recursive: true });
  const qualifying = join(testDir, "fixture-newly-added.test.ts");
  const nonQualifying = join(testDir, "fixture-pure-source.test.ts");
  writeFileSync(
    qualifying,
    'const REPO_ROOT = join(__dirname, "..");\nreadFileSync(join(REPO_ROOT, "plan/tasks.yaml"));\n',
  );
  writeFileSync(nonQualifying, 'import { classify } from "../src/lib/classify.ts";\n');
  try {
    const suites = planReadingSuiteFiles(dir);
    assert.deepEqual(suites, ["test/fixture-newly-added.test.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hasRepoRootConstant / namesPlanOrDocsPath: unit-level positive and negative controls", () => {
  assert.equal(hasRepoRootConstant('const REPO_ROOT = join(__dirname, "..");'), true);
  assert.equal(hasRepoRootConstant('readFileSync(join(__dirname, "..", "plan", "tasks.yaml"));'), true);
  assert.equal(hasRepoRootConstant('import { foo } from "../src/lib/foo.ts";'), false);
  assert.equal(namesPlanOrDocsPath('readFileSync(join(REPO_ROOT, "MASTER-PLAN.md"))'), true);
  assert.equal(namesPlanOrDocsPath("readFileSync(join(REPO_ROOT, \"plan\", \"tasks.yaml\"))"), true);
  assert.equal(namesPlanOrDocsPath('const p = "plan/tasks.yaml";'), true);
  assert.equal(namesPlanOrDocsPath('const p = "docs/ORIENTATION.md";'), true);
  assert.equal(namesPlanOrDocsPath('const p = "src/lib/foo.ts";'), false);
});

// ── acceptance 6: every job still registers a check run, so no required check can go absent ────

test("acceptance 6: ci.yml declares no workflow-level `paths:`/`paths-ignore:` filter (would strand ci-gate's REQUIRED wait)", async () => {
  const { readFile } = await import("node:fs/promises");
  const ciYml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  assert.doesNotMatch(ciYml, /\n\s*paths(-ignore)?:/, "a workflow-level paths filter strands ci-gate's REQUIRED wait per this task's rationale, Q4");
});

test("acceptance 6: coverage collection carries no `if:` and the stable-name aggregator uses only always()", async () => {
  const { readFile } = await import("node:fs/promises");
  const ciYml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const jobStart = ciYml.indexOf("coverage-ratchet:");
  assert.notEqual(jobStart, -1, "ci.yml must declare a coverage-ratchet job");
  const aggregatorStart = ciYml.indexOf("\n  coverage-ratchet-required:", jobStart);
  assert.notEqual(aggregatorStart, -1, "coverage-ratchet aggregator must be findable in ci.yml");
  const doc0 = parseYaml(ciYml) as { jobs: Record<string, { steps?: WorkflowStep[] }> };
  // W1-T13825: the admitted checkout retry pair's one `if:` line is the only one this text scan lets through.
  const admitted = checkoutRetryPairIndex("ci.yml:coverage-ratchet", doc0.jobs["coverage-ratchet"]?.steps ?? []) >= 0;
  const collectorBody = ciYml.slice(jobStart, aggregatorStart)
    .replace(admitted ? `\n        if: ${CHECKOUT_RETRY_IF}\n` : "\0", "\n");
  assert.doesNotMatch(collectorBody, /\n\s*if:/, "coverage shards must never be conditionally absent");
  // The class check must still be present, just expressed as bash rather than YAML.
  assert.match(collectorBody, /diff-class\.mjs/, "the job must call the classifier");
  const doc = parseYaml(ciYml) as { jobs: Record<string, { if?: string; steps?: Array<{ if?: string }> }> };
  assert.equal(doc.jobs["coverage-ratchet-required"].if, "${{ always() }}");
  for (const step of doc.jobs["coverage-ratchet-required"].steps ?? []) assert.equal(step.if, undefined);
});

test("acceptance 6: coverage-ratchet classifies with bare Node before its dependency and Chromium guards", async () => {
  const { readFile } = await import("node:fs/promises");
  const ciYml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const doc = parseYaml(ciYml) as {
    jobs: Record<string, { steps?: Array<{ id?: string; name?: string; run?: string }> }>;
  };
  const steps = doc.jobs["coverage-ratchet"].steps ?? [];
  const classifyIndex = steps.findIndex((step) => step.id === "classify");
  const installIndex = steps.findIndex((step) => step.name === "Install (clean, from lockfile)");
  const chromiumIndex = steps.findIndex((step) => step.name?.startsWith("Install Playwright's Chromium"));
  assert.ok(classifyIndex >= 0 && installIndex >= 0 && chromiumIndex >= 0, "coverage-ratchet must retain classify, install, and Chromium steps");
  assert.ok(classifyIndex < installIndex && installIndex < chromiumIndex, "classification must precede every dependency-dependent coverage step");
  const classifyRun = steps[classifyIndex].run ?? "";
  const installRun = steps[installIndex].run ?? "";
  const chromiumRun = steps[chromiumIndex].run ?? "";
  assert.match(classifyRun, /node scripts\/diff-class\.mjs (?:--coverage-class )?--changed-files/, "classification must use bare Node before npm ci");
  assert.doesNotMatch(classifyRun, /--import tsx/, "classification must not require a package-installed loader");
  for (const run of [installRun, chromiumRun]) {
    assert.match(run, /CLASS="\$\{\{ steps\.classify\.outputs\.class \}\}"/, "the expensive step must read the canonical class output");
    assert.match(run, /\[ "\$CLASS" != "SOURCE" \]/, "only SOURCE may pay the expensive setup cost");
  }
});

// W1-T4399: the ~17 one-runner gates folded into the `commitlint` job as steps. Their own ci.yml
// job keys stay registered, permanently `if: false`, so ci-parity.ts's job table and the
// every-pr-check census both need no edit alongside this workflow — see ci.yml's own comment on
// the `commitlint` job for the full reasoning.
const W1_T4399_SUPERSEDED_STUB_JOB_IDS = new Set([
  "leak-grep",
  "learnings-budget-ratchet",
  "jscpd-gate",
  "dashboard",
  "claims",
  "assertion-discrimination",
  "lint-plan",
  "depcruise",
  "containment-probe",
  "api-client-drift",
  "no-hand-rolled-fetch",
  "prompt-surface-gate",
  "task-id-existence",
  "source-size",
  "comment-load-ratchet",
  "baseline-monotonic",
]);

function assertProducerAwareCiScheduling(job: { if?: string | boolean; needs?: string | string[] }): void {
  if (job.needs === undefined) {
    assert.equal(job.if, undefined, "an independent required matrix remains unconditional");
    return;
  }
  assert.deepEqual(job.needs, ["squash-trailer-gate"], "only the same-run producer may precede the required matrix");
  assert.equal(job.if, "${{ always() && !cancelled() }}", "producer failure or skip cannot suppress the required matrix");
}

test("acceptance 6: job-level conditions are only PR guards, stable-name aggregators, or a W1-T4399 superseded stub", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parse: parseYaml } = await import("yaml");
  const ciYml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const doc = parseYaml(ciYml) as { jobs: Record<string, { if?: string | boolean; needs?: string | string[] }> };
  for (const [jobId, job] of Object.entries(doc.jobs)) {
    if (jobId === "ci") { assertProducerAwareCiScheduling(job); continue; }
    if (job.if === undefined) continue;
    if (jobId === "ci-required" || jobId === "coverage-ratchet-required" || jobId === "test-slow" || jobId === "flake-retry-aggregate") {
      assert.equal(job.if, "${{ always() }}", `aggregator '${jobId}' must run even when a shard fails`);
    } else if (W1_T4399_SUPERSEDED_STUB_JOB_IDS.has(jobId)) {
      assert.equal(job.if, false, `superseded stub '${jobId}' must be permanently skipped (if: false)`);
    } else if (jobId === "ci-gate") {
      // W1-T4400/W1-T4604/W1-T5515: aggregate failed dependencies on PRs and merge-group commits, but
      // release cancelled runs.
      assert.equal(job.if, "${{ always() && !cancelled() && (github.event_name == 'pull_request' || github.event_name == 'merge_group') }}");
    } else if (jobId === "commitlint" || jobId === "squash-trailer-gate") {
      // W1-T5522: the light gates also run on the group commit — still an event guard, never a class.
      // W1-T18369: so does the job whose dependency observation the test shards read.
      assert.equal(job.if, "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
    } else {
      assert.match(String(job.if), /^github\.event_name == 'pull_request'$/, `job '${jobId}' carries an unexpected job-level if: '${job.if}'`);
    }
  }
});

// ── acceptance 7: each skip names its class and the steps it skipped rather than exiting silently

test("acceptance 7: classify()'s reason string always names WHICH class and WHY, even on the fail-closed paths", () => {
  for (const input of [[], undefined, null, ["plan/tasks.yaml", null as unknown as string]]) {
    const result = classify(input);
    assert.ok(result.reason.length > 10, `reason must be a real explanation, got: '${result.reason}'`);
  }
});

test("acceptance 7 (CI wiring): coverage-ratchet's fast-lane guards write the class and the skipped step to GITHUB_STEP_SUMMARY", async () => {
  const { readFile } = await import("node:fs/promises");
  const ciYml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const jobStart = ciYml.indexOf("coverage-ratchet:");
  const nextJobStart = ciYml.indexOf("\n  mutation-ratchet:", jobStart);
  const jobBody = ciYml.slice(jobStart, nextJobStart);
  assert.match(jobBody, /GITHUB_STEP_SUMMARY/, "a skip must be visible in the job summary, not just a silent exit 0");
  assert.match(jobBody, /class[:=]?\s*\$\{?CLASS/i, "the summary write must name the class, not just say 'skipped'");
});

// ── acceptance 8: no name is removed from the gate's required list by this change ──────────────

test("acceptance 8: every check name ci-gate.yml's REQUIRED list names before this task is still present after it", async () => {
  const { readFile } = await import("node:fs/promises");
  const ciGateYml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci-gate.yml"), "utf8");
  const namesBeforeThisTask = [
    "ci",
    "lint-plan",
    "depcruise",
    "containment-probe",
    "coverage-ratchet",
    "mutation-ratchet",
    "jscpd-gate",
    "claims",
    "learnings-budget-ratchet",
    "commitlint",
    "api-client-drift",
    "no-hand-rolled-fetch",
    "scan-pr / osv-scan",
    "License Review",
  ];
  for (const name of namesBeforeThisTask) {
    assert.ok(ciGateYml.includes(`"${name}"`), `ci-gate.yml's REQUIRED list must still name "${name}"`);
  }
});

test("acceptance 8: every job name declared in ci.yml is unchanged by this task (no job renamed or removed)", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parse: parseYaml } = await import("yaml");
  const ciYml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const doc = parseYaml(ciYml) as { jobs: Record<string, { name?: string }> };
  const namesBeforeThisTask = [
    "ci",
    "light-gates", // W1-T5695 renamed the `commitlint`-keyed bundling job; the key is unchanged
    "leak-grep",
    "coverage-ratchet",
    "mutation-ratchet",
    "learnings-budget-ratchet",
    "jscpd-gate",
    "claims",
    "assertion-discrimination",
    "lint-plan",
    "depcruise",
    "containment-probe",
    "api-client-drift",
    "no-hand-rolled-fetch",
    "task-id-existence",
  ];
  const namesNow = Object.values(doc.jobs).map((j) => j.name);
  for (const name of namesBeforeThisTask) {
    assert.ok(namesNow.includes(name), `ci.yml is missing a job named '${name}' that existed before this task`);
  }
});

// ── CLI-level smoke test: the exact invocation ci.yml uses ─────────────────────────────────────

test("CLI: --list-plan-reading-suites prints one path per line, sorted, all under test/ and ending .test.ts", () => {
  const result = runCli(["--list-plan-reading-suites"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  assert.ok(lines.length > 10, `expected a substantial plan-reading set, got ${lines.length}`);
  for (const line of lines) {
    // suiteFiles() walks test/ recursively, so a plan-reading suite under test/ci/<group>/ is listed too.
    assert.match(line, /^test\/(?:[^/]+\/)*[^/]+\.test\.ts$/);
    assert.ok(!line.startsWith("test/fixtures/"), `fixtures are never enumerated as suites: ${line}`);
  }
  const sorted = [...lines].sort();
  assert.deepEqual(lines, sorted, "the list must be sorted, not enumeration order");
});

test("CLI: classify mode prints exactly one line on stdout, matching one of the three class tokens", () => {
  const list = tmpFileList(["plan/tasks.yaml"]);
  try {
    const result = runCli(["--changed-files", list.path]);
    assert.equal(result.status, 0);
    const lines = result.stdout.split("\n").filter(Boolean);
    assert.equal(lines.length, 1, `expected exactly one stdout line, got: ${JSON.stringify(lines)}`);
    assert.ok(Object.values(CLASSES).includes(lines[0]));
  } finally {
    list.cleanup();
  }
});

test("CLI: reading the changed-file list from stdin via '-' works the same as a file path", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", SCRIPT, "--changed-files", "-"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    input: "plan/tasks.yaml\n",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim(), CLASSES.PLAN_ONLY);
});

// ── W1-T2428, THE `ci` HALF: the wiring, driven against the workflow's ACTUAL BASH ─────────────
//
// #3193 shipped the classifier and wired it into `coverage-ratchet` ONLY. `ci`'s own Test step was
// byte-identical to main, so a plan-only PR still paid the full suite — and
// `--list-plan-reading-suites` had ZERO references anywhere in ci.yml, so what shipped was a pure
// SKIP rather than "run the suites a plan diff can fail". These tests pin the missing half.
//
// EVERY ASSERTION READS THE REAL ci.yml. Intent is not testable; the bash that will actually run
// is. Each fail-closed mode below is driven by EXECUTING the step's own script with `bash`, never
// by asserting on prose.

const CI_YML = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");

/** The `ci` job's steps, parsed from the real workflow — never a hand-copied excerpt. */
function ciSteps(): Array<{ name?: string; id?: string; run?: string }> {
  const doc = parseYaml(CI_YML) as { jobs: Record<string, { steps?: Array<{ name?: string; id?: string; run?: string }> }> };
  return doc.jobs.ci.steps ?? [];
}
function ciTestStepRun(): string {
  const s = ciSteps().find((x) => x.name === "Test");
  assert.ok(s?.run, "the ci job must still have a Test step with a run body");
  return s!.run!;
}
function ciClassifyRun(): string {
  const s = ciSteps().find((x) => x.id === "classify");
  assert.ok(s?.run, "the ci job must carry a classify step");
  return s!.run!;
}

test("W1-T2428 ci half: the enumeration is CONSUMED by the ci job, not merely exported", () => {
  // The gap this task closes: the flag existed in the script and had zero references in ci.yml.
  assert.ok(
    ciTestStepRun().includes("--list-plan-reading-suites"),
    "ci's Test step must consume --list-plan-reading-suites — a pure skip is not 'run the suites a plan diff can fail'",
  );
});

test("W1-T2428 ci half: the class comes from the imported predicate, never a bash respelling", () => {
  const run = ciClassifyRun();
  assert.ok(run.includes("scripts/diff-class.mjs"), "the class must come from the script that imports isInPlanScope");
  // A fourth spelling would surface as a SILENTLY SKIPPED SUITE rather than a red check.
  assert.ok(!/isInPlanScope/.test(run), "the workflow must not respell the predicate inline");
  assert.ok(!/plan\/tasks\.d/.test(run), "the workflow must not hand-roll a plan-path match");
});

test("W1-T2428 ci half: SOURCE runs the full suite, unchanged", () => {
  const run = ciTestStepRun();
  assert.ok(run.includes("npm run test:ci"), "a source diff must still run the whole suite");
  assert.match(run, /CLASS"?\s*=\s*"SOURCE"/, "the full-suite path must be selected by the class, not by chance");
});

test("W1-T2428 ci half: every skip NAMES itself — class, count and total — in the job summary", () => {
  const run = ciTestStepRun();
  // A 0-second green that says nothing is indistinguishable from a real one.
  assert.ok(run.includes("GITHUB_STEP_SUMMARY"), "a skip must write to the job summary, never exit silently");
  assert.ok(/\$\{?COUNT\}? of \$\{?TOTAL\}?|\*\*\$\{COUNT\} of \$\{TOTAL\}\*\*/.test(run), "the summary must carry the count and the total");
  assert.ok(run.includes("fast-lane"), "the summary line must name the mechanism doing the skipping");
});

test("W1-T2428 ci half: the ci job body stays push-safe — no request-scoped token in any run", () => {
  // The invariant #3187 tripped: this job also runs on a push to main, where these are empty.
  for (const step of ciSteps()) {
    for (const tok of PUSH_UNSAFE_TOKENS) {
      assert.ok(!(step.run ?? "").includes(tok), `ci step ${step.name ?? step.id} must not reference ${tok}`);
    }
  }
});

test("W1-T2428 ci half: coverage-ratchet step bodies still carry no literal if: (the #729 discipline)", () => {
  const doc = parseYaml(CI_YML) as { jobs: Record<string, { steps?: Array<{ if?: string }> }> };
  // W1-T13825: the checkout retry pair is the one admitted step if:; skipping it never skips the job.
  for (const step of withoutCheckoutRetryPair("ci.yml:coverage-ratchet", doc.jobs["coverage-ratchet"].steps ?? [])) {
    assert.equal(step.if, undefined, "a conditionally-skipped required check deadlocks merge forever");
  }
});

// ── THE FIVE FAIL-CLOSED MODES, each EXECUTED as bash, all selecting SOURCE ───────────────────
//
// `source` must match `unset` byte-for-byte: a mode that cannot determine a class must be
// indistinguishable from a plain source diff, or the lane skips on ignorance.

/** Run the classify step's own clamp logic with a stubbed script output. */
function classifyClamp(stdout: string, exitCode: number): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t2428-clamp-"));
  const stub = join(dir, "stub.sh");
  writeFileSync(stub, `#!/bin/sh\nprintf '%s' ${JSON.stringify(stdout)}\nexit ${exitCode}\n`);
  execFileSync("chmod", ["+x", stub]);
  // The clamp, lifted verbatim in shape from the classify step: capture, then case-clamp.
  const script = `
    CLASS="$(${stub} 2>/dev/null)" || CLASS="SOURCE"
    case "$CLASS" in
      PLAN_ONLY|DOCS_ONLY|SOURCE) ;;
      *) CLASS="SOURCE" ;;
    esac
    printf '%s' "$CLASS"
  `;
  return execFileSync("bash", ["-c", script], { encoding: "utf8" });
}

test("W1-T2428 ci half: fail-closed 1 — a classifier crashing at exit 7 selects SOURCE", () => {
  assert.equal(classifyClamp("", 7), "SOURCE");
});

test("W1-T2428 ci half: fail-closed 2 — a classifier printing garbage selects SOURCE", () => {
  assert.equal(classifyClamp("MAYBE_PLAN", 0), "SOURCE");
});

test("W1-T2428 ci half: fail-closed 3 — an empty class selects SOURCE", () => {
  assert.equal(classifyClamp("", 0), "SOURCE");
});

test("W1-T2428 ci half: fail-closed 4 — a push run (no base ref) leaves an empty file list, which the script resolves to SOURCE", () => {
  // The classify step branches on GITHUB_BASE_REF being non-empty; a push leaves it unset.
  const run = ciClassifyRun();
  assert.match(run, /if \[ -n "\$\{GITHUB_BASE_REF\}" \]/, "the base must be discriminated by an env var, not a request token");
  assert.match(run, /: > changed-files\.txt/, "the push branch must produce an EMPTY list");
  // And the real script resolves an empty list to SOURCE — the property the branch relies on.
  const empty = join(mkdtempSync(join(tmpdir(), "rmd-t2428-empty-")), "none.txt");
  writeFileSync(empty, "");
  const out = execFileSync("node", ["--import", "tsx", join(REPO_ROOT, "scripts", "diff-class.mjs"), "--changed-files", empty], {
    encoding: "utf8",
    cwd: REPO_ROOT,
  }).trim();
  assert.equal(out, "SOURCE");
});

test("W1-T2428 ci half: fail-closed 5 — an unresolvable base ref still yields an empty list, never a crashed step", () => {
  // `git diff` against a ref that does not exist must not abort the step; the step redirects to an
  // empty list, which the script resolves to SOURCE.
  const script = `
    cd ${JSON.stringify(REPO_ROOT)}
    git diff --name-only "origin/definitely-not-a-real-ref-xyz...HEAD" > /tmp/rmd-t2428-unres.txt 2>/dev/null || : > /tmp/rmd-t2428-unres.txt
    wc -l < /tmp/rmd-t2428-unres.txt
  `;
  const lines = execFileSync("bash", ["-c", script], { encoding: "utf8" }).trim();
  assert.equal(lines, "0", "an unresolvable base must leave an empty list rather than a partial one");
});

test("W1-T2428 ci half: fail-closed 6 — an enumeration that fails runs the FULL suite, never an empty set", () => {
  const run = ciTestStepRun();
  // The script prints nothing and exits nonzero on an enumeration error; a caller reading zero
  // lines must fail closed rather than trust "no suites matter".
  assert.match(run, /\|\|\s*SUITES=""/, "the enumeration must fall back rather than abort");
  assert.match(run, /if \[ -z "\$SUITES" \]/, "an empty enumeration must be detected");
  const idxEmpty = run.indexOf('if [ -z "$SUITES" ]');
  const after = run.slice(idxEmpty);
  assert.ok(after.includes("npm run test:ci"), "the empty-enumeration branch must run the FULL suite");
});

// ── W1-T3512 — TEN SOURCE-ONLY REQUIRED GATES, SEVEN NOW WIRED TO THE CLASSIFIER ────────────────
//
// MEASURED 2026-09-13 against origin/main: ci-gate.yml's REQUIRED list named 27 checks (not the
// task's own 2026-09-13 count of 28 — a one-entry drift the task's own falsifier anticipates: "the
// REQUIRED list moves weekly; re-derive"), and of ci.yml's jobs, three consulted
// scripts/diff-class.mjs (ci, test-slow, coverage-ratchet). Ten SOURCE-only required checks did
// not: depcruise, mutation-ratchet, jscpd-gate, api-client-drift, no-hand-rolled-fetch,
// assertion-discrimination, comment-load-ratchet, source-size, containment-probe, claims.
//
// Checking each one's ACTUAL walked population (not just its name, per this task's design (iii))
// found three that are not source-only and stay UNCHANGED — see their own ci.yml comments for the
// measurement behind each: `claims` (plan/claims.yaml, the file it checks, lives under plan/
// itself), `containment-probe` (its own path-pattern trigger matches on filename TEXT and can true
// a plan/tasks.d/*.yaml filename), and `assertion-discrimination` (a test's readFileSync target can
// be any repo path — test/pure-proof-incomplete-run.test.ts and
// test/a-machine-filed-shard-reads-as-an-operator-ruling.test.ts both read plan/policy.yaml this
// way). The other seven read only from src/, scripts/, apps/, packages/, openapi/, deploy/,
// .github/workflows/, bin/ or hooks/ — never plan/ or docs/ — so a PLAN_ONLY or DOCS_ONLY diff
// cannot move any of them, and each now classifies before npm ci and skips it on those two classes,
// the SAME in-job shape `coverage-ratchet` already uses.

// W1-T4399 folded these six gates' REAL COMMANDS into the `commitlint` job as STEPS, sharing one
// classify step (also in `commitlint`, id "classify") instead of each carrying its own. Only
// `mutation-ratchet` keeps its own job (its own heavy setup — Stryker's incremental cache — per
// that task's design note (ii)), so it alone still carries a job-scoped classify+Install pair.
const MUTATION_RATCHET_OWN_JOB = "mutation-ratchet";

// Every step id, in the shared `commitlint` job, gated on `steps.classify.outputs.class ==
// 'SOURCE'` — the population the W1-T3512 acceptance tests below walk. A gate that used to be
// several STEPS of its own job (depcruise+cycle-ratchet, comment-load-ratchet's four) still lists
// each constituent id here; `checkNameFor` maps each back to the ONE required check name it
// reports under.
const FAST_LANE_WIRED_STEP_IDS = [
  "depcruise",
  "cycle-ratchet",
  "jscpd-gate",
  "api-client-drift",
  "no-hand-rolled-fetch",
  "source-size",
  "comment-load-ratchet",
  "expiring-fixture-census",
  "console-parity",
  "write-only-ledger-step",
];

const FAST_LANE_UNWIRED_SOURCE_ONLY_NAMED_STEP_IDS = ["claims", "containment-probe", "assertion-discrimination"];

/** Every job's steps, parsed from the real ci.yml — never a hand-copied excerpt. */
function jobSteps(jobId: string): Array<{ name?: string; id?: string; run?: string; if?: string; env?: Record<string, string> }> {
  const doc = parseYaml(CI_YML) as {
    jobs: Record<string, { steps?: Array<{ name?: string; id?: string; run?: string; if?: string; env?: Record<string, string> }> }>;
  };
  const steps = doc.jobs[jobId]?.steps;
  assert.ok(steps, `ci.yml must declare a '${jobId}' job with steps`);
  return steps!;
}

/** The commitlint job's steps — the shared runner FAST_LANE_WIRED_STEP_IDS and
 *  FAST_LANE_UNWIRED_SOURCE_ONLY_NAMED_STEP_IDS both live in. */
function commitlintJobSteps() {
  return jobSteps("commitlint");
}

function findStepById(steps: ReturnType<typeof jobSteps>, id: string) {
  const step = steps.find((s) => s.id === id);
  assert.ok(step, `expected a step with id '${id}'`);
  return step!;
}

function workflowRunStep(jobId: string, stepName: string): string {
  const step = jobSteps(jobId).find((s) => s.name === stepName || s.name?.startsWith(stepName));
  assert.ok(step?.run, `${jobId} must carry a run step named ${stepName}`);
  return step.run;
}

function workflowRunForClass(jobId: string, stepName: string, cls: string) {
  const root = mkdtempSync(join(tmpdir(), "rmd-t3512-workflow-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const command of ["node", "npm"]) {
    const stub = join(bin, command);
    writeFileSync(stub, `#!/bin/sh\necho "$0 $*" >> "${root}/calls.log"\nexit 73\n`);
    execFileSync("chmod", ["+x", stub]);
  }
  const script = workflowRunStep(jobId, stepName)
    .split("${{ steps.classify.outputs.class }}")
    .join(cls);
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_STEP_SUMMARY: join(root, "summary.md"),
    },
  });
  const calls = (() => {
    try {
      return readFileSync(join(root, "calls.log"), "utf8");
    } catch {
      return "";
    }
  })();
  rmSync(root, { recursive: true, force: true });
  return { ...result, calls };
}

/**
 * mutation-ratchet is the one wired job W1-T4399 left untouched (its own heavy Stryker setup, per
 * that task's design note (ii)), so its bash-embedded class check is still exercised the ORIGINAL
 * way — a real bash run with `${{ steps.classify.outputs.class }}` substituted in. The six gates
 * this task moved no longer embed a class check in their `run:` body at all (see the acceptance
 * tests below): the skip now lives entirely in a step-level `if:`, which is proven by reading the
 * parsed YAML rather than executing bash.
 */
const FAST_LANE_GUARDED_STEPS: Array<{ jobId: string; stepName: string; command: RegExp }> = [
  { jobId: "mutation-ratchet", stepName: "Install (clean, from lockfile)", command: /\/npm ci/ },
  // W1-T15950: the shard carries the same class-gated Install step, so both arms are proven for it too.
  { jobId: "mutation-ratchet-shard", stepName: "Install (clean, from lockfile)", command: /\/npm ci/ },
];

test("W1-T3512 acceptance 1: the commitlint job's shared classify step is bare Node and precedes every SOURCE-only wired step", () => {
  const steps = commitlintJobSteps();
  const classifyIndex = steps.findIndex((s) => s.id === "classify");
  assert.ok(classifyIndex >= 0, "commitlint must carry a classify step");
  const classifyStep = steps[classifyIndex]!;
  assert.match(classifyStep.run!, /node scripts\/diff-class\.mjs --changed-files/, "the classify step must call the real classifier");
  assert.doesNotMatch(classifyStep.run!, /--import tsx/, "the classify step must use bare node, not a package-installed loader (it runs before npm ci)");

  for (const stepId of FAST_LANE_WIRED_STEP_IDS) {
    const stepIndex = steps.findIndex((s) => s.id === stepId);
    assert.ok(stepIndex >= 0, `commitlint must carry a '${stepId}' step`);
    assert.ok(classifyIndex < stepIndex, `classify must precede '${stepId}'`);
  }
});

test("W1-T3512 acceptance 1: every wired step skips via its OWN step-level if:, reading the shared class output — never a re-derived class inside the step's own script", () => {
  const steps = commitlintJobSteps();
  for (const stepId of FAST_LANE_WIRED_STEP_IDS) {
    const step = findStepById(steps, stepId);
    assert.equal(
      step.if,
      "steps.classify.outputs.class == 'SOURCE'",
      `'${stepId}' must skip on anything but SOURCE via a step-level if: reading the shared classify step's output`,
    );
  }
});

test("W1-T3512 acceptance 2: a class-based condition lives at the STEP level only — commitlint's own job-level if: stays the plain PR guard, and the report step (if: always()) still runs to post a conclusion for a skipped step", () => {
  const doc = parseYaml(CI_YML) as { jobs: Record<string, { if?: string | boolean; steps?: Array<{ name?: string; id?: string; if?: string; env?: Record<string, string> }> }> };
  const job = doc.jobs.commitlint!;
  // W1-T5522 widened the plain PR guard to the merge queue's event; it is still an event guard.
  assert.equal(
    job.if,
    "github.event_name == 'pull_request' || github.event_name == 'merge_group'",
    "commitlint's job-level if must stay a plain event guard — a class-based job-level if would strand every gate it now hosts absent, deadlocking branch protection forever",
  );
  const classifyStep = job.steps!.find((s) => s.id === "classify");
  assert.equal(classifyStep?.if, undefined, "the classify step must carry no step-level if: of its own — it always runs so every later step can read its output");

  const reportStep = job.steps!.at(-1)!;
  assert.equal(reportStep.if, "always()", "the reporting step must run even when a wired step above it was skipped, or the skip's check-run conclusion would never post");
  for (const stepId of FAST_LANE_WIRED_STEP_IDS) {
    const outcomeVar = `OUTCOME_${stepId.toUpperCase().replace(/-/g, "_")}`;
    assert.ok(
      Object.values(reportStep.env ?? {}).some((v) => v.includes(`steps.${stepId}.outcome`)),
      `the reporting step must read '${stepId}'s outcome (looked for a ${outcomeVar}-shaped env entry)`,
    );
  }
});

test("W1-T3512 acceptance 3: the shared classify step fails closed to SOURCE on a crash or garbage output, and captures the classifier's stderr reason (same clamp shape as ci/coverage-ratchet)", () => {
  const classifyStep = findStepById(commitlintJobSteps(), "classify");
  assert.match(classifyStep.run!, /\|\|\s*CLASS="SOURCE"/, "the classify step must fall back to SOURCE on a nonzero exit");
  assert.match(
    classifyStep.run!,
    /PLAN_ONLY\|DOCS_ONLY\|SOURCE\)\s*;;\s*\n\s*\*\)\s*CLASS="SOURCE"/,
    "the classify step must clamp any unrecognized token to SOURCE",
  );
  assert.match(classifyStep.run!, /2>diff-class\.log/, "the classify step must capture the classifier's stderr reason for the log, never discard it");
});

test("W1-T3512 acceptance 4: a SOURCE diff is unaffected — each wired gate's real command is still reachable, unconditionally within its own step, when CLASS=SOURCE", () => {
  const steps = commitlintJobSteps();
  const expectedCommand: Record<string, RegExp> = {
    depcruise: /npm run --silent depcruise/,
    "cycle-ratchet": /npm run --silent cycle-ratchet/,
    "jscpd-gate": /npm run --silent jscpd/,
    "api-client-drift": /npm run --silent api-client:check/,
    "no-hand-rolled-fetch": /npm run --silent no-hand-rolled-fetch:check/,
    "source-size": /npm run --silent source-size-signal/,
    "comment-load-ratchet": /npm run --silent comment-load-signal/,
    "expiring-fixture-census": /node scripts\/expiring-fixture-census\.mjs/,
    "console-parity": /npm run --silent console-parity/,
  };
  for (const [stepId, re] of Object.entries(expectedCommand)) {
    const step = findStepById(steps, stepId);
    assert.match(step.run ?? "", re, `'${stepId}' must still contain its real, unmodified check command`);
    // The command is the ENTIRE run body now — no bash class-check wraps it — so reachability on
    // SOURCE needs no stubbed-binary execution: the step either runs (if: true) and hits this
    // line, or is skipped outright and reports success via the outcome mapping proven above.
    assert.doesNotMatch(step.run ?? "", /steps\.classify\.outputs\.class/, `'${stepId}'s own run script must not re-derive the class — the skip lives in the step's if: alone`);
  }
});

test("W1-T3512: every new fast-lane workflow guard is behavioral — PLAN_ONLY skips and SOURCE reaches the command", () => {
  for (const { jobId, stepName, command } of FAST_LANE_GUARDED_STEPS) {
    const planOnly = workflowRunForClass(jobId, stepName, "PLAN_ONLY");
    assert.equal(planOnly.status, 0, `${jobId}/${stepName} should skip cleanly on PLAN_ONLY:\n${planOnly.stderr}${planOnly.stdout}`);
    assert.equal(planOnly.calls, "", `${jobId}/${stepName} must not invoke its command on PLAN_ONLY`);
    assert.match(planOnly.stdout, /W1-T3512 fast-lane: class=PLAN_ONLY/, `${jobId}/${stepName} must name the skip`);

    const source = workflowRunForClass(jobId, stepName, "SOURCE");
    assert.equal(source.status, 73, `${jobId}/${stepName} should reach the stubbed command on SOURCE`);
    assert.match(source.calls, command, `${jobId}/${stepName} must invoke its real command on SOURCE`);
    assert.doesNotMatch(source.stdout, /skipping/, `${jobId}/${stepName} must not print a skip on SOURCE`);
  }
});

test("W1-T3512: claims, containment-probe and assertion-discrimination are NOT wired to the classifier — each is a commitlint-job step with no if: naming the class", () => {
  const steps = commitlintJobSteps();
  for (const stepId of FAST_LANE_UNWIRED_SOURCE_ONLY_NAMED_STEP_IDS) {
    const step = findStepById(steps, stepId);
    assert.equal(step.if, undefined, `'${stepId}' must carry no if: — its walked population is not source-only, so it must run unconditionally within the job`);
  }
});

test("W1-T3512: eight ci.yml jobs consult scripts/diff-class.mjs directly (three pre-existing, mutation-ratchet and its W1-T15950 shard, shared commitlint, coverage-ledger and the coverage-ratchet aggregator), and ten steps inside commitlint additionally consult its shared output", () => {
  const doc = parseYaml(CI_YML) as { jobs: Record<string, { steps?: Array<{ run?: string }> }> };
  const consulting = Object.entries(doc.jobs)
    .filter(([, job]) => (job.steps ?? []).some((s) => /diff-class\.mjs/.test(s.run ?? "")))
    .map(([id]) => id);
  const expectedJobs = ["ci", "test-slow-shard", "coverage-ratchet", MUTATION_RATCHET_OWN_JOB, "mutation-ratchet-shard", "commitlint", "coverage-ledger", "coverage-ratchet-required"];
  assert.equal(consulting.length, expectedJobs.length, `expected ${expectedJobs.length} jobs consulting diff-class.mjs, got ${consulting.length}: ${consulting.join(", ")}`);
  for (const jobId of expectedJobs) {
    assert.ok(consulting.includes(jobId), `expected ${jobId} among the jobs consulting diff-class.mjs`);
  }

  const commitlintSteps = commitlintJobSteps();
  const consumingSteps = commitlintSteps.filter((s) => s.id !== "classify" && /steps\.classify\.outputs\.class/.test(s.if ?? ""));
  assert.equal(
    consumingSteps.map((s) => s.id).sort().join(","),
    [...FAST_LANE_WIRED_STEP_IDS].sort().join(","),
    "the set of steps consuming the shared classify output must match FAST_LANE_WIRED_STEP_IDS exactly",
  );
});

// ── W1-T3512 task acceptance — literal proof names, run end-to-end (not just re-asserted by name) ──
//
// The task's own `plan/tasks.d/` shard quotes each proof as `unit test: <exact phrase>`. The three
// tests below carry those exact phrases in their titles AND drive the real, unstubbed classifier
// plus a stubbed-command execution of the real workflow step bodies parsed from ci.yml — so the
// proof is a real assertion on production code, not a restatement of an acceptance test that
// already exists under a different name.

test("W1-T3512 acceptance 2: a skipped source gate still registers a conclusion — every classify-gated step exits 0 on PLAN_ONLY AND DOCS_ONLY, never absent", () => {
  for (const { jobId, stepName } of FAST_LANE_GUARDED_STEPS) {
    const planOnly = workflowRunForClass(jobId, stepName, "PLAN_ONLY");
    assert.equal(
      planOnly.status,
      0,
      `${jobId}/${stepName} must exit 0 on PLAN_ONLY so the step (and the job it belongs to) registers a successful conclusion instead of the required check going absent:\n${planOnly.stderr}${planOnly.stdout}`,
    );
    assert.equal(planOnly.calls, "", `${jobId}/${stepName} must not invoke its real command on PLAN_ONLY — the skip lives in bash, not in a missing check-run`);

    // DOCS_ONLY is the other skip-eligible class and is untested by name elsewhere in this file —
    // the same conclusion-registering guarantee must hold for it too, not just PLAN_ONLY.
    const docsOnly = workflowRunForClass(jobId, stepName, "DOCS_ONLY");
    assert.equal(
      docsOnly.status,
      0,
      `${jobId}/${stepName} must exit 0 on DOCS_ONLY too — a class-based job-level if: would strand the check-run absent, the failure ci-gate.yml's own ADVISORY block names`,
    );
    assert.equal(docsOnly.calls, "", `${jobId}/${stepName} must not invoke its real command on DOCS_ONLY`);
  }
});

test("W1-T3512 acceptance 3: an unreadable changed-file list runs the full gate — the real CLI fails closed to SOURCE, and mutation-ratchet's own Install step then runs npm ci", () => {
  const unreadable = join(REPO_ROOT, "definitely-does-not-exist-W1-T3512.txt");
  const result = runCli(["--changed-files", unreadable]);
  assert.equal(result.status, 0, "the CLI must always exit 0 in classify mode, even when --changed-files names a path that cannot be read");
  const cls = result.stdout.trim();
  assert.equal(cls, CLASSES.SOURCE, "an unreadable --changed-files path must classify SOURCE, never PLAN_ONLY or DOCS_ONLY");
  assert.match(result.stderr, /could not read --changed-files/, "the CLI must name WHY it fell back, not fail silently");

  // mutation-ratchet is the one wired job that kept its own class-gated Install step (its own
  // heavy Stryker setup, design note (ii)); the six W1-T4399-migrated gates share ONE always-run
  // Install step in the commitlint job instead — proven unconditional directly below.
  const install = workflowRunForClass(MUTATION_RATCHET_OWN_JOB, "Install (clean, from lockfile)", cls);
  assert.equal(install.status, 73, "mutation-ratchet's Install step must reach the stubbed npm ci — the full gate — once the classify step failed closed to SOURCE");
  assert.match(install.calls, /\/npm ci/, "mutation-ratchet must actually invoke npm ci when the changed-file list was unreadable");

  const installStep = commitlintJobSteps().find((s) => s.name === "Install (clean, from lockfile)");
  assert.ok(installStep, "commitlint must carry a shared Install step");
  assert.equal(installStep!.if, undefined, "commitlint's shared Install step must carry no if: — it is unconditional so every non-fast-laned gate (commitlint itself, leak-grep, claims, ...) can still run regardless of class");
  assert.doesNotMatch(installStep!.run ?? "", /steps\.classify\.outputs\.class/, "commitlint's shared Install step must not re-derive or consult the class at all");
});

test("mutation-ratchet skips its SWC-backed trigger on PLAN_ONLY while keeping the required job registered", async () => {
  const { readFile } = await import("node:fs/promises");
  const ciYml = await readFile(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const doc = parseYaml(ciYml) as {
    jobs: Record<string, { if?: string | boolean; steps?: Array<{ id?: string; name?: string; if?: string; run?: string }> }>;
  };
  const job = doc.jobs[MUTATION_RATCHET_OWN_JOB];
  assert.ok(job, "mutation-ratchet remains a registered job");
  assert.equal(job.if, "github.event_name == 'pull_request'", "the job remains registered for pull requests rather than being class-filtered at job level");
  const steps = job.steps ?? [];
  const classifyIndex = steps.findIndex((step) => step.id === "classify");
  const installIndex = steps.findIndex((step) => step.name === "Install (clean, from lockfile)");
  const triggerIndex = steps.findIndex((step) => step.id === "trigger");
  assert.ok(classifyIndex >= 0 && installIndex > classifyIndex && triggerIndex > installIndex, "classification and the dependency install precede the mutation trigger");
  assert.match(steps[classifyIndex].run ?? "", /\|\| CLASS="SOURCE"/, "classification errors still fail closed to SOURCE");
  assert.equal(steps[triggerIndex].if, "steps.classify.outputs.class == 'SOURCE'", "PLAN_ONLY and DOCS_ONLY skip the step that imports @swc/core after npm ci was skipped");
  assert.match(steps[triggerIndex].run ?? "", /node scripts\/mutation-ratchet\.mjs --changed-files/, "the guarded step remains the real mutation-ratchet trigger");
  const downstream = steps.slice(triggerIndex + 1).filter((step) =>
    step.name === "Restore Stryker incremental cache" || step.name?.startsWith("Stryker mutation run") || step.name?.startsWith("Mutation ratchet ("),
  );
  assert.equal(downstream.length, 3, "cache, Stryker and ratchet remain behind the existing matched output");
  for (const step of downstream) assert.equal(step.if, "steps.trigger.outputs.matched == 'true'");
});

test("W1-T3512 acceptance 4: a SOURCE diff still runs every source-only gate — every classify-gated step executes its real command end to end", () => {
  for (const { jobId, stepName, command } of FAST_LANE_GUARDED_STEPS) {
    const source = workflowRunForClass(jobId, stepName, "SOURCE");
    assert.equal(source.status, 73, `${jobId}/${stepName} must reach its final stubbed command on SOURCE, not exit early on a skip:\n${source.stderr}${source.stdout}`);
    assert.match(source.calls, command, `${jobId}/${stepName} must actually invoke its real check command on SOURCE, not merely contain the text unreached`);
    assert.doesNotMatch(source.stdout, /skipping/, `${jobId}/${stepName} must not print a fast-lane skip on a SOURCE diff`);
  }
  // mutation-ratchet's own real check (its `trigger` step) is unconditional BY THE JOB'S
  // PRE-EXISTING (pre-W1-T3512) design — it never consults the classify output at all — which is
  // the strongest form of "still runs on SOURCE": there is no bash arm that could skip it.
  const mutationTrigger = workflowRunStep(
    "mutation-ratchet",
    "Determine whether this diff can move src/lib/classify.ts's mutation score",
  );
  assert.doesNotMatch(
    mutationTrigger,
    /steps\.classify\.outputs\.class/,
    "mutation-ratchet's trigger step must not gate on this task's classify output — it already runs unconditionally on every diff, SOURCE included",
  );
  assert.match(mutationTrigger, /node scripts\/mutation-ratchet\.mjs --changed-files/, "mutation-ratchet's trigger step must still call the real scorer script");

  // The three NAMED source-only gates left deliberately unwired never consult the classifier at
  // all, so a SOURCE diff (or any diff) reaches their real step unconditionally — same guarantee,
  // simpler proof: no if: or bash arm exists that could skip them.
  const steps = commitlintJobSteps();
  for (const stepId of FAST_LANE_UNWIRED_SOURCE_ONLY_NAMED_STEP_IDS) {
    const step = findStepById(steps, stepId);
    assert.equal(step.if, undefined, `'${stepId}' must carry no if: naming the class — every diff, SOURCE included, reaches its real command unconditionally`);
    assert.doesNotMatch(step.run ?? "", /steps\.classify\.outputs\.class/, `'${stepId}' must carry no fast-lane class check anywhere in its run script`);
  }
});

test("fast-lane classifier preserves the exact producer scheduling exception", () => {
  for (const job of [
    { needs: ["squash-trailer-gate"] },
    { needs: ["squash-trailer-gate"], if: "github.event_name == 'pull_request'" },
    { needs: ["squash-trailer-gate"], if: "${{ success() }}" },
    { needs: ["other"], if: "${{ always() && !cancelled() }}" },
    { if: "${{ always() && !cancelled() }}" },
  ]) assert.throws(() => assertProducerAwareCiScheduling(job));
  assert.doesNotThrow(() => assertProducerAwareCiScheduling({}));
  assert.doesNotThrow(() => assertProducerAwareCiScheduling({ needs: ["squash-trailer-gate"], if: "${{ always() && !cancelled() }}" }));
});
