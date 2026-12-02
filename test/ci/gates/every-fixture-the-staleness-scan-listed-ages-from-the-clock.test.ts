import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runSuitesShifted } from "#src/lib/gate-gardener.js";
import { admitStaticWorkAsync, testRunArgv, unwrapLowPriority } from "#src/lib/test-slot.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T15072. OBSERVED 2026-11-27: scripts/expiring-fixture-census.mjs listed these suites as crossing, each holding
// a fixed date stamp in a field a real-clock threshold ages. Each suite now derives those dates from the clock, so
// none is counted and none crosses as the wall clock moves. No threshold was raised and no exemption marker added.
// `scripts/**` sits outside tsconfig's `include`, so the census is loaded through a dynamic specifier, as
// test/expiring-fixture-census.test.ts does.
const { censusExpiringFixtures, EXEMPT_MARKER } = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "expiring-fixture-census.mjs")).href)) as {
  EXEMPT_MARKER: string;
  censusExpiringFixtures: (o: { files: string[]; readFile: (p: string) => string; now: number; thresholdDays: number }) => {
    population: number;
    populationByFile: Record<string, number>;
  };
};

const LISTED = [
  "test/a-board-commit-carries-the-lines-it-already-holds.test.ts",
  "test/a-clean-pr-keeps-its-merge-facts-when-a-pass-reads-no-main-or-no-rollup.test.ts",
  "test/a-refused-dependabot-pr-gets-a-full-review.test.ts",
  "test/a-review-setup-refused-at-the-same-input-is-not-re-admitted-every-pass.test.ts",
  "test/an-aborted-review-posts-no-binding-verdict.test.ts",
  "test/console-api/the-inbox-list-shape-carries-list-fields-only.test.ts",
  "test/fix-lane/a-fix-child-derives-only-its-own-task.test.ts",
  "test/fix-lane/a-fix-child-rereads-the-fleet-hold-at-its-claim-and-its-worker-start.test.ts",
  "test/fix-lane/a-fix-child-writes-how-long-each-step-before-its-admission-took.test.ts",
  "test/fix-lane/a-harness-verdict-without-off-host-proof-never-holds-a-pull-request.test.ts",
  "test/gardeners/a-re-observed-escalation-updates-one-rolling-observation-comment.test.ts",
  "test/gardeners/an-update-that-cannot-cure-a-crossing-is-never-repeated.test.ts",
  "test/github/a-codeql-configuration-not-found-warning-is-captured-and-re-observed-not-fixed.test.ts",
  "test/inbox/an-escalation-opens-with-what-is-needed-in-plain-words.test.ts",
  "test/inbox/an-open-prs-escalation-counts-on-its-own-task-row.test.ts",
  "test/inbox/the-escalation-answer-walk-reads-only-issues-with-a-new-or-edited-comment.test.ts",
  "test/review/a-review-s-pending-post-reads-its-pr-lifecycle-off-the-loop.test.ts",
  "test/review/a-setup-refusal-from-a-healed-tree-holds-the-review.test.ts",
  "test/review/the-daemon-accepts-a-hand-run-review-that-left-a-verifiable-record.test.ts",
  "test/sweep/a-dependency-hold-on-unchanged-inputs-is-not-judged-again.test.ts",
  "test/sweep/a-held-id-whose-holder-branch-is-gone-gets-the-gates-hand-off-line.test.ts",
  "test/sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails.test.ts",
  "test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts",
  "test/sweep/a-queued-host-fix-dispatch-never-holds-its-key-unexplained.test.ts",
  "test/sweep/a-reviewer-code-requeue-posts-pending-only-on-a-pass-that-admits-its-review.test.ts",
  "test/sweep/an-armed-re-judge-carries-a-clean-verdict-across-a-main-move-no-gate-reads.test.ts",
  "test/sweep/an-idle-light-pass-decides-from-the-tick-reads-open-pr-views.test.ts",
  "test/sweep/scout-sweep-fix-child-refused.test.ts",
  "test/sweep/the-open-pr-views-phase-finishes-in-under-a-minute.test.ts",
  "test/the-merge-time-judge-counts-off-the-daemon-loop.test.ts",
  "test/the-sweeps-arm-decision-reads-no-ledger-union-on-the-loop.test.ts",
] as const;

/** The listed suites in seven groups by serial run time in scripts/test-tier-manifest.json: two 44 s suites alone, the
 *  third 44 s suite with the two that are clean at main, the rest about 18 s per group. Every group holds a suite main
 *  still stamps, so each group's census check fails at the merge base. OBSERVED 2026-12-01 (#21416): four groups run
 *  side by side, as proof-discrimination runs its proofs, took up to 160 s each on 4 cores, too near the reviewer's
 *  180 s per-proof bound. Together they are exactly LISTED. */
const GROUPS: readonly (readonly (typeof LISTED)[number][])[] = [
  [
    "test/sweep/a-held-id-whose-holder-branch-is-gone-gets-the-gates-hand-off-line.test.ts",
  ],
  [
    "test/sweep/the-open-pr-views-phase-finishes-in-under-a-minute.test.ts",
  ],
  [
    "test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts",
    "test/sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails.test.ts",
    "test/sweep/scout-sweep-fix-child-refused.test.ts",
    "test/the-sweeps-arm-decision-reads-no-ledger-union-on-the-loop.test.ts",
  ],
  [
    "test/a-board-commit-carries-the-lines-it-already-holds.test.ts",
    "test/fix-lane/a-harness-verdict-without-off-host-proof-never-holds-a-pull-request.test.ts",
    "test/gardeners/a-re-observed-escalation-updates-one-rolling-observation-comment.test.ts",
    "test/inbox/an-escalation-opens-with-what-is-needed-in-plain-words.test.ts",
    "test/the-merge-time-judge-counts-off-the-daemon-loop.test.ts",
  ],
  [
    "test/an-aborted-review-posts-no-binding-verdict.test.ts",
    "test/console-api/the-inbox-list-shape-carries-list-fields-only.test.ts",
    "test/fix-lane/a-fix-child-writes-how-long-each-step-before-its-admission-took.test.ts",
    "test/inbox/the-escalation-answer-walk-reads-only-issues-with-a-new-or-edited-comment.test.ts",
    "test/sweep/a-queued-host-fix-dispatch-never-holds-its-key-unexplained.test.ts",
    "test/sweep/a-reviewer-code-requeue-posts-pending-only-on-a-pass-that-admits-its-review.test.ts",
  ],
  [
    "test/a-clean-pr-keeps-its-merge-facts-when-a-pass-reads-no-main-or-no-rollup.test.ts",
    "test/a-refused-dependabot-pr-gets-a-full-review.test.ts",
    "test/gardeners/an-update-that-cannot-cure-a-crossing-is-never-repeated.test.ts",
    "test/review/a-review-s-pending-post-reads-its-pr-lifecycle-off-the-loop.test.ts",
    "test/sweep/a-dependency-hold-on-unchanged-inputs-is-not-judged-again.test.ts",
    "test/sweep/an-idle-light-pass-decides-from-the-tick-reads-open-pr-views.test.ts",
  ],
  [
    "test/a-review-setup-refused-at-the-same-input-is-not-re-admitted-every-pass.test.ts",
    "test/fix-lane/a-fix-child-derives-only-its-own-task.test.ts",
    "test/fix-lane/a-fix-child-rereads-the-fleet-hold-at-its-claim-and-its-worker-start.test.ts",
    "test/github/a-codeql-configuration-not-found-warning-is-captured-and-re-observed-not-fixed.test.ts",
    "test/inbox/an-open-prs-escalation-counts-on-its-own-task-row.test.ts",
    "test/review/a-setup-refusal-from-a-healed-tree-holds-the-review.test.ts",
    "test/review/the-daemon-accepts-a-hand-run-review-that-left-a-verifiable-record.test.ts",
    "test/sweep/an-armed-re-judge-carries-a-clean-verdict-across-a-main-move-no-gate-reads.test.ts",
  ],
];

test("W1-T15072 criterion 1: the suites the census listed hold no counted stamp", () => {
  const read: string[] = [];
  const readFile = (p: string): string => {
    read.push(p);
    return readFileSync(join(REPO_ROOT, p), "utf8");
  };
  for (const file of LISTED) assert.ok(existsSync(join(REPO_ROOT, file)), `${file} exists — a ghost path would read as a clean zero`);
  const census = censusExpiringFixtures({ files: [...LISTED], readFile, now: Date.now(), thresholdDays: 14 });
  assert.deepEqual([...new Set(read)].sort(), [...LISTED].sort(), "the census opened every listed suite");
  assert.deepEqual(LISTED.filter((file) => (census.populationByFile[file] ?? 0) > 0), []);
  assert.equal(census.population, 0);
  for (const file of LISTED) assert.ok(!readFileSync(join(REPO_ROOT, file), "utf8").includes(EXEMPT_MARKER), `${file} adds no exemption marker`);

  // Positive control: the same call counts a fixed stamp of the shape these suites held, so the zero above is a reading.
  // The stamp is written from the clock (20 days back, past the 14-day threshold), so this file holds no literal the
  // census would itself count. OBSERVED 2026-12-01 (#21416): a literal here read as a near crossing, and the CI census
  // re-ran this whole file shifted until the job timed out.
  const stamp = new Date(Date.now() - 20 * 24 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const fixed = `const pr = { number: 1, lastActivityAt: "${stamp}" };\n`;
  const control = censusExpiringFixtures({ files: ["test/control.test.ts"], readFile: () => fixed, now: Date.now(), thresholdDays: 14 });
  assert.equal(control.population, 1);
});

/** Workers per leg: the host's cores, or the group when smaller. OBSERVED 2026-12-01 (#21416): one worker per suite on
 *  both legs ran 22 processes for an 11-suite group (about 6.7 GB), and the proof-discrimination gate runs its proofs
 *  side by side, so two groups at once took the 16 GB hosted runner down. More workers than cores add memory, not speed. */
function workersFor(suites: readonly string[]): number {
  return Math.max(1, Math.min(suites.length, availableParallelism()));
}

/** runSuitesShifted's own child (its batch, clock shift, judge and reporters), started at this test's priority with
 *  {@link workersFor} workers. OBSERVED 2026-11-27 (W1-T15078, #21093): the gardener's own run is niced and gets one worker
 *  on a loaded host, so a batch of suites ran one after another and outlasted the reviewer's proof bound. */
const atTestPriority = (workers: number, taps: string[] = []): NonNullable<NonNullable<Parameters<typeof runSuitesShifted>[3]>["execFile"]> => (command, args, options) => {
  const child = unwrapLowPriority(command, args);
  // spawnSync keeps the child's TAP on a red exit too; the throw is execFileSync's shape, which runShiftedChild reads.
  const run = spawnSync(child.file, testRunArgv(child.args, workers), options as SpawnSyncOptionsWithStringEncoding);
  taps.push(String(run.stdout ?? ""));
  if (run.error) throw run.error;
  if (run.status !== 0 || run.signal) throw Object.assign(new Error(`${child.file} exited ${run.status ?? run.signal}`), { status: run.status, signal: run.signal, stdout: run.stdout });
  return run.stdout;
};

/** The `not ok` blocks of a shifted child's TAP, so a red shifted leg names the inner test and its error. */
const failingBlocks = (taps: readonly string[]): string =>
  taps.flatMap((tap) => tap.split(/\n(?=\s*(?:not )?ok \d+ - |# Subtest: )/).filter((block) => /^\s*not ok \d+ - /.test(block))).join("\n").slice(-6000);

/** The listed suites at the real clock, in a child started BEFORE the shifted batch and written to a file (never a
 *  pipe the blocked event loop would leave full), with the shifted batch's worker count. */
function realClockRun(suites: readonly string[]): Promise<{ code: number | null; tap: string }> {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t15072-"));
  const out = join(dir, "real-clock.tap"), fd = openSync(out, "w");
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: dir, NODE_V8_COVERAGE: "" };
  for (const name of ["NODE_TEST_CONTEXT", "FK_SHIFT_DAYS", "RMD_SELF_SYNC_DONE"]) delete env[name];
  // As the shifted child does: this run is not part of an enclosing coverage measurement.
  env.NODE_OPTIONS = (env.NODE_OPTIONS ?? "").replace(/(^|\s)--experimental-test-coverage(?=\s|$)/g, "$1").trim();
  if (!env.NODE_OPTIONS) delete env.NODE_OPTIONS;
  const child = spawn(process.execPath, ["--test", `--test-concurrency=${workersFor(suites)}`, "--test-reporter=tap", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", ...suites],
    { cwd: REPO_ROOT, env, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  return new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", (code) => {
      try { done({ code, tap: readFileSync(out, "utf8") }); } catch (error) { fail(error); } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}

/** Each run names its measured peak in a static admission over a directory every copy on the host shares, so a flake
 *  screen's parallel copies wait for memory instead of starting together; the run itself is unchanged. */
const RUN_PEAK_BYTES = 3 * 1024 ** 3; // MEASURED 2026-12-01 on 4 cores: one group alone peaked at 2.5 GB over the idle host
const ADMISSION_DIR = join(tmpdir(), "rmd-w1-t15072-shifted-suite-admission");

/** One group, both legs at once: the real-clock child and runSuitesShifted's +7-day batch. */
async function assertGroupPassesNowAndInSevenDays(group: readonly (typeof LISTED)[number][], k: number): Promise<void> {
  const read: string[] = [];
  const census = censusExpiringFixtures({ files: [...group], readFile: (p) => (read.push(p), readFileSync(join(REPO_ROOT, p), "utf8")), now: Date.now(), thresholdDays: 14 });
  assert.deepEqual([...new Set(read)].sort(), [...group].sort(), "the census opened every suite of the group");
  assert.deepEqual(group.filter((file) => (census.populationByFile[file] ?? 0) > 0), [], `group ${k} holds no counted stamp`);
  mkdirSync(ADMISSION_DIR, { recursive: true });
  const admission = await admitStaticWorkAsync(`test:W1-T15072 shifted suites group ${k}`, { memoryBytes: RUN_PEAK_BYTES, dir: ADMISSION_DIR, log: () => {} });
  const shiftedTaps: string[] = [];
  let real: Awaited<ReturnType<typeof realClockRun>>;
  let results: ReturnType<typeof runSuitesShifted>;
  try {
    const running = realClockRun(group);
    results = runSuitesShifted(REPO_ROOT, group, 7, { execFile: atTestPriority(workersFor(group), shiftedTaps) });
    real = await running;
  } finally {
    admission.release();
  }
  assert.equal(results.size, group.length, "every suite reported its own result");
  const failed = [...results].filter(([, r]) => "error" in r || !r.passed).map(([file, r]) => ("error" in r ? `${file}: ${r.error.message}` : file));
  assert.deepEqual(failed, [], `every suite passes with Date.now shifted +7 days:\n${failingBlocks(shiftedTaps)}`);
  for (const [file, r] of results) if (!("error" in r)) assert.ok(r.tests > 0, `${file} ran named tests`);
  const { code, tap } = real;
  const count = (name: string) => Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(tap)?.[1] ?? NaN);
  assert.ok(count("tests") > group.length, `the real-clock run reported its tests:\n${tap.slice(-2000)}`);
  assert.deepEqual([code, count("fail"), count("cancelled")], [0, 0, 0], `every suite passes at the real clock:\n${tap.slice(-2000)}`);
}

test("W1-T15072 criterion 9: the seven groups are exactly the listed suites", () => {
  const flat = GROUPS.flat();
  assert.equal(GROUPS.length, 7);
  assert.equal(flat.length, new Set(flat).size, "no suite sits in two groups");
  assert.deepEqual([...flat].sort(), [...LISTED].sort());
});

test("W1-T15072 criterion 2: the listed suites of group 1 of 7 hold no counted stamp and pass now and seven days from now", { timeout: 600_000 }, () => assertGroupPassesNowAndInSevenDays(GROUPS[0]!, 1));
test("W1-T15072 criterion 3: the listed suites of group 2 of 7 hold no counted stamp and pass now and seven days from now", { timeout: 600_000 }, () => assertGroupPassesNowAndInSevenDays(GROUPS[1]!, 2));
test("W1-T15072 criterion 4: the listed suites of group 3 of 7 hold no counted stamp and pass now and seven days from now", { timeout: 600_000 }, () => assertGroupPassesNowAndInSevenDays(GROUPS[2]!, 3));
test("W1-T15072 criterion 5: the listed suites of group 4 of 7 hold no counted stamp and pass now and seven days from now", { timeout: 600_000 }, () => assertGroupPassesNowAndInSevenDays(GROUPS[3]!, 4));
test("W1-T15072 criterion 6: the listed suites of group 5 of 7 hold no counted stamp and pass now and seven days from now", { timeout: 600_000 }, () => assertGroupPassesNowAndInSevenDays(GROUPS[4]!, 5));
test("W1-T15072 criterion 7: the listed suites of group 6 of 7 hold no counted stamp and pass now and seven days from now", { timeout: 600_000 }, () => assertGroupPassesNowAndInSevenDays(GROUPS[5]!, 6));
test("W1-T15072 criterion 8: the listed suites of group 7 of 7 hold no counted stamp and pass now and seven days from now", { timeout: 600_000 }, () => assertGroupPassesNowAndInSevenDays(GROUPS[6]!, 7));
