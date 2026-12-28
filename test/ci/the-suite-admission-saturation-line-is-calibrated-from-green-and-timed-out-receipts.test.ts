import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-expect-error The executable JavaScript module has no declaration file.
import { deriveSuiteAdmissionCalibration, main, readSuiteAdmissionCalibration } from "#scripts/calibrate-suite-admission.mjs";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const derivedAt = "2026-12-28T12:00:00.000Z";
const calibrationName = "suite-admission-calibration.json";
type Reading = number | "UNKNOWN";

function authorReceipt(id: number, cohort: "green" | "timedOut", load: Reading, psi: Reading, effectiveCores: Reading = 2) {
  const green = cohort === "green";
  const startedAt = new Date(Date.parse(derivedAt) - id * 60_000).toISOString();
  const suite = "test/example.test.ts";
  return {
    path: `receipt-${id}.json`,
    receipt: {
      version: 1, assurance: "author-only", dryRun: false, verdict: green ? "passed" : "failed",
      headSha: "a".repeat(40), startedAt, suites: [suite],
      testSlot: { cpuObservation: {
        effectiveCores,
        load: { load1: typeof load === "number" ? load * 2 : "UNKNOWN", perEffectiveCore: load },
        psiSome: { avg10: psi }, psiFull: { avg10: 100 },
      } },
      steps: [{
        name: green ? "affected-tests" : "affected-tests-subset",
        ok: green, error: green ? null : { code: "ERR_AUTHOR_STEP_TIMEOUT" },
        judge: { given: 1, reported: green ? 1 : 0, lastStarted: `${suite} > example` as string | null },
        diagnostics: { stdout: `coverage/rmd-author-${id}/affected-tests.stdout.log` },
      }],
    },
  };
}

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-suite-calibration-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("W1-T12302 criterion 1: calibration chooses the highest separated green load reading", () => {
  const low = authorReceipt(1, "green", 0.5, 0);
  const high = authorReceipt(2, "green", 2, 12);
  const timedOut = authorReceipt(3, "timedOut", 6, 34);
  const spawnTimeout = authorReceipt(4, "timedOut", 7, 44);
  spawnTimeout.receipt.steps[0]!.error = { code: "ETIMEDOUT" };
  const result = deriveSuiteAdmissionCalibration([timedOut, low, spawnTimeout, high], derivedAt);
  const counts = { green: 2, timedOut: 2, unusableGreen: 0, unusableTimedOut: 0 };
  assert.deepEqual(result.loadPerEffectiveCore, { line: 2, counts, reason: null });
  assert.deepEqual(result.psiSomeAvg10, { line: 12, counts, reason: null });
});

test("W1-T12302 criterion 2: overlapping or empty populations stay UNKNOWN", () => {
  const green = authorReceipt(1, "green", 2, 0);
  const equal = authorReceipt(2, "timedOut", 2, 17);
  const lower = authorReceipt(3, "timedOut", 1, 17);
  for (const timedOut of [equal, lower]) {
    const result = deriveSuiteAdmissionCalibration([green, timedOut], derivedAt);
    assert.equal(result.loadPerEffectiveCore.line, "UNKNOWN");
    assert.match(result.loadPerEffectiveCore.reason, /overlap/);
    assert.equal(result.psiSomeAvg10.line, 0);
  }
  for (const receipts of [[], [green], [equal]]) {
    const result = deriveSuiteAdmissionCalibration(receipts, derivedAt);
    assert.equal(result.loadPerEffectiveCore.line, "UNKNOWN");
    assert.equal(result.psiSomeAvg10.line, "UNKNOWN");
    assert.match(result.psiSomeAvg10.reason, /empty/);
  }

  const quotaUnknown = authorReceipt(4, "green", "UNKNOWN", 14, "UNKNOWN");
  const separated = authorReceipt(5, "timedOut", 6, 20);
  const mixed = deriveSuiteAdmissionCalibration([green, quotaUnknown, separated], derivedAt);
  assert.deepEqual(mixed.loadPerEffectiveCore, { line: "UNKNOWN", reason: "missing or unusable readings",
    counts: { green: 1, timedOut: 1, unusableGreen: 1, unusableTimedOut: 0 } });
  assert.equal(mixed.psiSomeAvg10.line, 14);

  const psiUnknown = authorReceipt(6, "timedOut", 7, "UNKNOWN");
  const missingPsi = deriveSuiteAdmissionCalibration([green, separated, psiUnknown], derivedAt);
  assert.equal(missingPsi.loadPerEffectiveCore.line, 2);
  assert.equal(missingPsi.psiSomeAvg10.line, "UNKNOWN");
  assert.equal(missingPsi.psiSomeAvg10.counts.unusableTimedOut, 1);
});

test("W1-T12302 criterion 3: non-run receipts are excluded and missing calibration stays UNKNOWN", (t) => {
  const green = authorReceipt(1, "green", 2, 12);
  const timedOut = authorReceipt(2, "timedOut", 6, 20);
  const reused = authorReceipt(3, "green", 9, 28);
  Object.assign(reused.receipt.steps[0]!, { reused: { runStartedAt: green.receipt.startedAt } });
  const onlySelected = authorReceipt(4, "green", 9, 40);
  onlySelected.receipt.steps = [];
  const startupTimeout = authorReceipt(5, "timedOut", 1, 2);
  startupTimeout.receipt.steps[0]!.judge.lastStarted = null;
  const censusTimeout = authorReceipt(6, "timedOut", 1, 2);
  censusTimeout.receipt.steps[0]!.name = "census-precheck";
  const red = authorReceipt(7, "timedOut", 1, 2);
  red.receipt.steps[0]!.error = null;

  const result = deriveSuiteAdmissionCalibration([green, timedOut, reused, onlySelected, startupTimeout, censusTimeout, red], derivedAt);
  assert.deepEqual(result.loadPerEffectiveCore, { line: 2, reason: null,
    counts: { green: 1, timedOut: 1, unusableGreen: 0, unusableTimedOut: 0 } });
  assert.equal(result.psiSomeAvg10.line, 12);
  assert.deepEqual(result.sourceReceipts.green.map(({ path }: { path: string }) => path), [green.path]);
  assert.deepEqual(result.sourceReceipts.timedOut.map(({ path }: { path: string }) => path), [timedOut.path]);

  const path = join(scratch(t), calibrationName);
  const assertUnknown = (reason: RegExp) => {
    const read = readSuiteAdmissionCalibration(path);
    assert.equal(read.loadPerEffectiveCore.line, "UNKNOWN");
    assert.equal(read.psiSomeAvg10.line, "UNKNOWN");
    assert.match(read.loadPerEffectiveCore.reason, reason);
  };
  assertUnknown(/ENOENT/);
  writeFileSync(path, "{");
  assertUnknown(/unreadable calibration/);
  writeFileSync(path, JSON.stringify({ ...result, schema: "rmd-suite-admission-calibration/v2" }));
  assertUnknown(/wrong calibration schema/);
  writeFileSync(path, JSON.stringify({ ...result, sourceReceipts: { green: [], timedOut: [] } }));
  assertUnknown(/wrong calibration schema/);
  const directory = join(scratch(t), "directory");
  mkdirSync(directory);
  assert.match(readSuiteAdmissionCalibration(directory).psiSomeAvg10.reason, /regular JSON file/);
  setProcessEnv(t, { NODE_TEST_CONTEXT: "child", RMD_TEST_SLOT_DIR: undefined });
  assert.equal(readSuiteAdmissionCalibration().loadPerEffectiveCore.line, "UNKNOWN");
});

test("W1-T12302 criterion 4: written calibration records round-trip through the reader", (t) => {
  const dir = scratch(t);
  const slots = join(dir, "slots");
  mkdirSync(slots);
  const receiptFiles = [authorReceipt(1, "green", 2, "UNKNOWN"), authorReceipt(2, "timedOut", 6, 20)]
    .map(({ path, receipt }) => ({ path: join(dir, path), receipt }));
  for (const { path, receipt } of receiptFiles) writeFileSync(path, JSON.stringify(receipt));
  const copy = join(dir, "preflight-author.json");
  writeFileSync(copy, JSON.stringify(receiptFiles[0]!.receipt));
  const paths = receiptFiles.map(({ path }) => path);
  const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/calibrate-suite-admission.mjs", ...paths, copy], {
    cwd: REPO_ROOT, env: { ...process.env, RMD_TEST_SLOT_DIR: slots, NODE_TEST_CONTEXT: undefined,
      NODE_V8_COVERAGE: "" }, encoding: "utf8",
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);

  const path = join(slots, calibrationName);
  const cliRecord = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  setProcessEnv(t, { RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOT_PARENT: undefined });
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  assert.equal(main(["--help"]), 0);
  assert.match(stdout.mock.calls[0]?.arguments[0], /RECEIPT\.json/);
  assert.equal(main([]), 1);
  assert.match(stderr.mock.calls[0]?.arguments[0], /at least one author receipt/);
  assert.equal(main([...paths, copy]), 0);

  const written = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(readSuiteAdmissionCalibration(), written);
  assert.deepEqual(cliRecord, { ...written, derivedAt: cliRecord.derivedAt });
  assert.equal(written.schema, "rmd-suite-admission-calibration/v1");
  assert.ok(Number.isFinite(Date.parse(written.derivedAt)));
  assert.equal(written.loadPerEffectiveCore.line, 2);
  assert.equal(written.psiSomeAvg10.line, "UNKNOWN");
  assert.deepEqual(written.loadPerEffectiveCore.counts, { green: 1, timedOut: 1, unusableGreen: 0, unusableTimedOut: 0 });
  assert.deepEqual(written.psiSomeAvg10.counts, { green: 0, timedOut: 1, unusableGreen: 1, unusableTimedOut: 0 });
  const source = ({ path, receipt }: typeof receiptFiles[number]) => ({ path, headSha: receipt.headSha, startedAt: receipt.startedAt });
  assert.deepEqual(written.sourceReceipts, { green: [source(receiptFiles[0]!)], timedOut: [source(receiptFiles[1]!)] });
  assert.equal(main([...paths, join(dir, "missing.json")]), 1);
  assert.deepEqual(readSuiteAdmissionCalibration(), written);
});
