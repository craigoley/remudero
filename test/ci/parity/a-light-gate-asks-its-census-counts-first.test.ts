// @not-a-rule-suite: it tests the order the light gate runs its jobs in, on stubbed children; it counts nothing in the tree.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  CENSUS_COUNTS_LOG_ENV, CENSUS_COUNTS_STEP_JOB, FAST_GATE_STEPS, LIGHT_GATE_SKIPPED_JOBS,
  createPreflightStepLog, runPreflightFast,
} from "#src/lib/ci-parity.js";
import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { readPreflightStepLog } from "#src/lib/preopen-gate.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const JOBS = FAST_GATE_STEPS.map(({ job }) => job);
const CENSUS = "census-precheck";

/** Every fast-gate step in one real `runPreflightFast`, with each child stubbed; `failing` names the commands that fail. */
function run(t: TestContext, light: boolean, failing: (command: string) => boolean = () => false) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-gate-order-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, "steps.ndjson");
  const commands: string[] = [];
  const spawn: PreflightSpawn = (_file, args, opts) => {
    const command = args.join(" ");
    commands.push(command);
    const ok = !failing(command);
    // The real script appends its counts verdict to the log it is handed.
    const countsLog = opts?.env?.[CENSUS_COUNTS_LOG_ENV];
    if (countsLog) appendFileSync(countsLog, `${JSON.stringify({ job: CENSUS_COUNTS_STEP_JOB, ok, ms: 1 })}\n`);
    return { status: ok ? 0 : 1, stdout: "", stderr: "" };
  };
  const prior = process.env.RMD_AUTHOR_CENSUS_ANSWERED;
  delete process.env.RMD_AUTHOR_CENSUS_ANSWERED;
  try {
    // A fixed clock keeps the cost pass from re-measuring a step, which would record it twice.
    const result = runPreflightFast(REPO_ROOT, {
      steps: FAST_GATE_STEPS, spawn, stepLog: createPreflightStepLog(logPath), now: () => 0, ...(light ? { light: true } : {}),
    });
    const log = readPreflightStepLog(logPath);
    assert.ok(Array.isArray(log));
    const recorded = log.filter(({ job }) => typeof job === "string").map(({ job, ok }) => ({ job: String(job), ok }));
    return { result, commands, recorded, jobs: recorded.map(({ job }) => job) };
  } finally {
    if (prior !== undefined) process.env.RMD_AUTHOR_CENSUS_ANSWERED = prior;
  }
}

test("W1-T17684 criterion 1: a light gate asks its census counts first", (t) => {
  const light = run(t, true);
  assert.equal(light.jobs[0], CENSUS_COUNTS_STEP_JOB);
  assert.ok(light.commands[0].includes("census-precheck.mjs") && light.commands[0].includes("--counts-only"), light.commands[0]);
  assert.ok(light.jobs.length > 1, "control: the other fast-gate jobs ran after it");

  const refused = run(t, true, (command) => command.includes("census-precheck.mjs"));
  assert.deepEqual(refused.recorded[0], { job: CENSUS_COUNTS_STEP_JOB, ok: false }, "a refusal is on record before any other job starts");
  assert.equal(refused.result.ok, false);
});

test("W1-T17684 invariant: the full gate keeps its order", (t) => {
  const full = run(t, false);
  assert.deepEqual(full.jobs.filter((job) => job !== CENSUS_COUNTS_STEP_JOB), JOBS);
  assert.equal(full.jobs[full.jobs.indexOf(CENSUS_COUNTS_STEP_JOB) + 1], CENSUS, "the counts are still asked at census-precheck's own place");
  assert.deepEqual(full.result.steps.map(({ name }) => name), JOBS);
});

test("W1-T17684 invariant: the light gate runs the same jobs once each", (t) => {
  const light = run(t, true, (command) => command.includes("census-precheck.mjs"));
  assert.deepEqual(light.jobs.slice(1), JOBS.filter((job) => !LIGHT_GATE_SKIPPED_JOBS.includes(job)));
  assert.equal(light.jobs.filter((job) => job === CENSUS_COUNTS_STEP_JOB).length, 1);
  assert.equal(light.commands.filter((command) => command.includes("census-precheck.mjs")).length, 1);
  assert.deepEqual(light.result.steps.map(({ name }) => name), JOBS, "each result keeps its place");
  assert.deepEqual(light.result.steps.filter(({ ok }) => !ok).map(({ name }) => name), [CENSUS], "and belongs to its own job");
});
