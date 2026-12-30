import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error Executable gate has no declaration file.
import { main, scanFile } from "#scripts/mkdtemp-callsite-check.mjs";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { runSweep, drainDetachedSweepActions, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import * as tmp from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FILE = "test/daemon/a-light-pass-that-never-settles-leaves-the-tick-beating.test.ts";
const RELATIVE_TMP = ["..", "..", "src", "lib", "tmp.js"].join("/");
const OTHER_TMP = [".", "tmp.js"].join("/");
const CALL = 'mkdtempSync(join(tmpdir(), `${tmp.RMD_TMP_PREFIX}light-pass-hang-`));';

function check(text: string) {
  const rows = scanFile(text, FILE, REPO_ROOT);
  const refused = rows.filter((row: { classification: string }) =>
    row.classification === "bare-literal" || row.classification === "unresolvable");
  const messages: string[] = [];
  const status = main({ scan: () => ({
    refused: refused.map((row: object) => ({ file: FILE, ...row })), scanned: 1, allowedCount: 0,
  }), out: (s: string) => messages.push(s), err: (s: string) => messages.push(s) });
  return { rows, status, output: messages.join("\n") };
}

async function fixRounds(status: number, output: string) {
  const rows: Record<string, unknown>[] = [];
  const fixes: string[] = [];
  const pr: OpenPrView = {
    prNumber: 22258, prUrl: "https://github.com/example/remudero/pull/22258", taskId: "W1-T16908",
    headRefName: "run-W1-T16908-1797278400000", headSha: "a".repeat(40), reviewState: "pending",
    checksState: status === 0 ? "green" : "red", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date().toISOString(),
    redRequiredChecks: status === 0 ? [] : ["unwired-gate"],
    ciFailures: status === 0 ? [] : [{ name: "unwired-gate", conclusion: "FAILURE", logTail: output }],
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t20019/ledger.ndjson", runId: "w1-t20019", readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); }, arm: () => {}, close: () => assert.fail("cannot close"),
    escalate: () => assert.fail("cannot escalate"), dispatchFix: (_pr, evidence) => { fixes.push(evidence.ciFailures?.[0]?.name ?? "missing failure evidence"); },
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
  };
  await withLiveWritesAllowed(async () => {
    await runSweep([pr], deps);
    await drainDetachedSweepActions();
  });
  return fixes;
}

test("W1-T20019: check:unwired-gate is prevented, not retried", async () => {
  // #22258's merge 1f16c2c226 records the refusal and its direct-import repair.
  assert.match(`${tmp.RMD_TMP_PREFIX}light-pass-hang-`, /^rmd-/);
  const forms = [
    'import * as tmp from "#src/lib/tmp.js";',
    `import * as tmp from "${RELATIVE_TMP}";`,
    'const tmp = await import("#src/lib/tmp.js");',
    'const [daemon, plan, tmp] = await Promise.all([import("#src/lib/daemon.js"), import("#src/lib/plan.js"), import("#src/lib/tmp.js")]);',
  ];
  for (const producer of forms) {
    const result = check(`${producer}\n// Unicode offset control: é\n${CALL}`);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].classification, "sanctioned-const", producer);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(await fixRounds(result.status, result.output), [], "the prevented refusal dispatches no retry");
  }
});

test("W1-T20019: a failure the remedy does not heal still gets its fix round", async () => {
  const red = check('const tmp = { RMD_TMP_PREFIX: "leaking-" };\n' + CALL);
  assert.equal(red.rows[0].classification, "bare-literal");
  assert.equal(red.status, 1, red.output);
  assert.match(red.output, /will not be reaped/);
  assert.deepEqual(await fixRounds(red.status, red.output), ["unwired-gate"]);
});

test("namespace prefix verification refuses unrelated, shadowed and modified bindings", () => {
  const cases = [
    'import * as tmp from "#src/lib/other.js";\n' + CALL,
    `import * as tmp from "${OTHER_TMP}";\n` + CALL,
    'import type * as tmp from "#src/lib/tmp.js";\n' + CALL,
    'import * as tmp from "#src/lib/tmp.js";\nfunction f(tmp) {' + CALL + '}',
    'import * as tmp from "#src/lib/tmp.js";\n{ const tmp = {RMD_TMP_PREFIX:"bad-"};' + CALL + '}',
    'let tmp = await import("#src/lib/tmp.js"); tmp = {RMD_TMP_PREFIX:"bad-"};' + CALL,
    'const tmp = await import("#src/lib/other.js");' + CALL,
    'const bad = {RMD_TMP_PREFIX:"bad-"}; const [other, tmp] = await Promise.all([...[bad, bad], import("#src/lib/tmp.js")]);' + CALL,
    'const Promise = {all: () => [{RMD_TMP_PREFIX:"bad-"}]}; const [tmp] = await Promise.all([import("#src/lib/tmp.js")]);' + CALL,
    'import * as tmp from "#src/lib/tmp.js";' + CALL.replace('${tmp.', ' ${tmp.'),
    'import * as tmp from "#src/lib/tmp.js";' + CALL.replace('tmp.RMD_TMP_PREFIX', 'tmp.other'),
    'import * as tmp from "#src/lib/tmp.js";' + CALL + '\nfunction incomplete(',
  ];
  for (const source of cases) assert.equal(check(source).status, 1, source);
  const mixed = check('import * as tmp from "#src/lib/tmp.js";' + CALL + '\nfunction f(tmp) {' + CALL + '}');
  assert.deepEqual(mixed.rows.map((row: { classification: string }) => row.classification),
    ["sanctioned-const", "bare-literal"]);
});
