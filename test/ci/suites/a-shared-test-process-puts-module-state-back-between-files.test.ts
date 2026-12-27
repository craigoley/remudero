/**
 * 2026-12-22: test files that share one process share each module's own state. A queue reading left in
 * review-precedence.ts by one file failed five tests of three other files on most main runs, because each file had to
 * remember the reset. The pool now calls every listed reset before a file's first test.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { poolProbeArgs } from "#scripts/pool-leak-search.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { spawnJudgedRun } from "#scripts/pure-test-pool.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { DEFAULT_MANIFEST_RELATIVE_PATH, loadManifest } from "#scripts/test-tier-manifest.mjs";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PRECEDENCE = JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/review-precedence.ts")).href);
const WAITING = `import { test } from "node:test"; import assert from "node:assert/strict";
import { greenHeadsWaitingForReview, recordChildAdmissionReading } from ${PRECEDENCE};\n`;

/** Runs `files` (name to source) as one real shard pool of this repository; returns its status and output. The names end
 *  in .mts: outside a package a .ts file loads as CommonJS, which gives it its own copy of the module. */
function pooled(files: Record<string, string>, then: string[] = []): { status: number; output: string } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}pool-resets-`));
  let output = "";
  try {
    const paths = Object.entries(files).map(([name, source]) => { const path = join(dir, name); writeFileSync(path, source); return path; });
    const status = spawnJudgedRun([...paths, ...then], {
      cwd: REPO_ROOT, pool: true, role: "pool", log: () => {}, args: poolProbeArgs(loadManifest(join(REPO_ROOT, DEFAULT_MANIFEST_RELATIVE_PATH))),
      spawn: (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        // This suite runs inside node's own runner, whose marker would make the child answer in that runner's format.
        const { NODE_TEST_CONTEXT: _nested, ...env } = options.env;
        const result = spawnSync(command, args, { ...options, env, stdio: "pipe", encoding: "utf8" });
        output = `${result.stdout}${result.stderr}`;
        return result;
      },
    }) as number;
    return { status, output };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const LEAVES = `${WAITING}test("leaves a reading", () => { recordChildAdmissionReading(1_000, [], []); assert.equal(greenHeadsWaitingForReview(1_000, 60_000), 0); });\n`;

test("W1-T17923 criterion 1: a file in a shared process does not read the state an earlier file left", () => {
  const reads = `${WAITING}test("starts clean", () => { assert.equal(greenHeadsWaitingForReview(1_000, 60_000), undefined); });\n`;
  const { status, output } = pooled({ "a.test.mts": LEAVES, "b.test.mts": reads });
  assert.equal(status, 0, output);
  assert.match(output, /# pass 2/);
});

const LEDGER = JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/ledger.ts")).href);
const ROLE = `import { test } from "node:test"; import assert from "node:assert/strict";
import { holdLedgerRotationBackstop, ledgerRotationRole } from ${LEDGER};\n`;

test("a file in a shared process rotates its ledger as usual after an earlier file left a server closing", () => {
  // The first file's server lets go of the role only while the second file runs, after that file took it for its own.
  const leaves = `${ROLE}test("leaves a server closing", () => { globalThis.releaseEarlier = holdLedgerRotationBackstop(); assert.equal(ledgerRotationRole(), "backstop-only"); });\n`;
  const reads = `${ROLE}test("starts with the default role, and an earlier server's late release leaves its own", () => {
  assert.equal(ledgerRotationRole(), "rotator"); const release = holdLedgerRotationBackstop(); globalThis.releaseEarlier();
  assert.equal(ledgerRotationRole(), "backstop-only"); release(); assert.equal(ledgerRotationRole(), "rotator"); });\n`;
  const { status, output } = pooled({ "a.test.mts": leaves, "b.test.mts": reads });
  assert.equal(status, 0, output);
  assert.match(output, /# pass 2/);
});

const SWEEP = JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/sweep.ts")).href);
const LENGTHS = `import { test } from "node:test"; import assert from "node:assert/strict"; import { setImmediate } from "node:timers/promises";
import { detachSweepAction, lightPassActionLengthsMs } from ${SWEEP};\n`;

test("a file in a shared process sees no light-pass action that an earlier file finished", () => {
  const leaves = `${LENGTHS}test("finishes an action", async () => { detachSweepAction(Promise.resolve(), { actionKind: "light-pass-action", taskId: "PR-1" });
  await setImmediate(); assert.equal(lightPassActionLengthsMs().length, 1); });\n`;
  const reads = `${LENGTHS}test("has measured none", () => { assert.deepEqual(lightPassActionLengthsMs(), []); });\n`;
  const { status, output } = pooled({ "a.test.mts": leaves, "b.test.mts": reads });
  assert.equal(status, 0, output);
  assert.match(output, /# pass 2/);
});

test("W1-T17923 criterion 2: state set by a file's first test is still there for its second", () => {
  const keeps = `${WAITING}test("starts clean, then sets it", () => { assert.equal(greenHeadsWaitingForReview(1_000, 60_000), undefined);
  recordChildAdmissionReading(1_000, [], []); });
test("still reads it", () => { assert.equal(greenHeadsWaitingForReview(1_000, 60_000), 0); });\n`;
  const { status, output } = pooled({ "a.test.mts": LEAVES, "b.test.mts": keeps });
  assert.equal(status, 0, output);
  assert.match(output, /# pass 3/);
});

test("W1-T17923 criterion 3: a pool of files that load without tsx runs as before, and every listed reset exists", () => {
  // Read in a child: which modules are listed is data, and this file may import only modules it names.
  const lists = `const { SHARED_STATE_RESETS } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "scripts/pool-state-resets.mjs")).href)});
const found = []; for (const [path, name] of SHARED_STATE_RESETS) {
  const reset = (await import(new URL(path, ${JSON.stringify(pathToFileURL(REPO_ROOT + "/").href)}).href))[name];
  found.push([path, name, typeof reset, reset?.length]); } console.log("RESETS " + JSON.stringify(found));`;
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", lists], { cwd: REPO_ROOT, env, encoding: "utf8" });
  const line = /^RESETS (.*)$/m.exec(child.stdout);
  assert.ok(line, child.stderr);
  const resets = JSON.parse(line[1]!) as Array<[string, string, string, number]>;
  assert.ok(resets.length > 0);
  for (const [path, name, type, parameters] of resets) {
    assert.equal(type, "function", `${path} exports ${name}`);
    assert.equal(parameters, 0, `${name} takes no argument`);
  }
  const argvOf = (args: string[], pool: boolean) => {
    let argv: string[] = [];
    spawnJudgedRun(["x.test.mjs"], { cwd: REPO_ROOT, pool, role: "pool", log: () => {}, args, spawn: (_command: string, given: string[]) => { argv = given; return { status: 1 }; } });
    return argv.filter((arg) => arg.includes("pool-state-resets.mjs")).length;
  };
  assert.equal(argvOf(["--test", "--import", "tsx"], true), 1, "control: a pool with tsx loads the resets");
  assert.equal(argvOf(["--test"], true), 0);
  assert.equal(argvOf(["--test", "--import", "tsx"], false), 0, "an isolated run needs no reset");
});

test("W1-T17923 criterion 4: the grant tests pass when the pool reaches them five minutes after it loads them", () => {
  // Every file of a pool loads first. This clock jumps at the first test, as time passes while earlier files run.
  const later = `import { beforeEach } from "node:test"; const Real = Date, shift = 300_000; beforeEach(() => {
    globalThis.Date = class extends Real { constructor(...a) { super(...(a.length > 0 ? a : [Real.now() + shift])); } static now() { return Real.now() + shift; } }; });`;
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  const result = spawnSync(process.execPath, ["--test", "--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(later)}`,
    "--test-reporter=tap", "--experimental-test-isolation=none", "test/capability-grant-scope.test.ts", "test/capability-grant-secrets.test.ts",
    "test/consequence-policy-classification.test.ts"], { cwd: REPO_ROOT, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout.split("\n").filter((line) => /not ok|error:/.test(line)).join("\n"));
  assert.match(result.stdout, /# pass [1-9]/, "control: the files ran");
});

test("W1-T17923 criterion 5: the blob-reuse suite passes after another file listed a tree with the usual fixture text", () => {
  const url = (path: string) => JSON.stringify(pathToFileURL(join(REPO_ROOT, path)).href);
  const lists = `import { test } from "node:test"; import { mkdirSync, writeFileSync } from "node:fs";
import { readAffectedSuitesInput } from ${url("src/lib/affected-suites.ts")}; import { gitRepo } from ${url("test/helpers/git-repo.ts")};
test("lists a tree", () => { const repo = gitRepo({ kind: "usual-text", seedCommit: false }); try {
  mkdirSync(repo.dir + "/src"); writeFileSync(repo.dir + "/src/a.ts", "export const a = 1;\\n"); repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "x"); readAffectedSuitesInput(repo.dir, []); } finally { repo.cleanup(); } });\n`;
  const { status, output } = pooled({ "a.test.mts": lists }, ["test/ci/suites/affected-suite-selection-reads-each-blob-once.test.ts"]);
  assert.equal(status, 0, output.split("\n").filter((line) => /not ok|error:|!==/.test(line)).join("\n"));
});
