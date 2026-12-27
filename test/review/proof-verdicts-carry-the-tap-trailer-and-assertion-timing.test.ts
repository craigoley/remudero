import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultProofTimeoutMs, execWhitelistedProof, judgeCriterion, proofRunEndCause,
  type ProofExecContext } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { inlineJudgedTally } from "#test/helpers/judged-pool-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const file = "test/fixture.test.ts";
const criterion = { claim: "the fixture passes", proof: `unit test: ${file}` };
const args = ["--test", "--test-reporter=tap", file];
const tap = "TAP version 13\n" +
  "ok 1 - first\n  ---\n  duration_ms: 41.2\n  type: 'test'\n  ...\n" +
  "    ok 2 - last completed\n      ---\n      duration_ms: 38.7\n      type: 'test'\n      ...\n";
const trailers = ["# tests 2", "# pass 2", "# fail 0", "# duration_ms 900"];

function judge(stdout: string | Buffer, status: number, extra: Record<string, unknown> = {},
  context: Partial<ProofExecContext> = {}) {
  return judgeCriterion(criterion, new Set(), undefined, {
    cwd: REPO_ROOT, sampleLoad: () => ({ load1: 20, cpuPsiSomeAvg10Pct: 0 }), ...context,
    exec: (proof, cwd) => execWhitelistedProof(proof, cwd, defaultProofTimeoutMs(), (_command, argv, tree) => {
      proof.executionDurationMs = 180030;
      if (status !== 0) throw Object.assign(new Error("Command failed: node --test"), { status, stdout, ...extra });
      return stdout.toString() + inlineJudgedTally(argv, tree);
    }, { preparedArgs: args }),
  });
}

test("W1-T17365 criterion 1: an incomplete-run skip names the TAP trailer lines it lacked and its last subtest's duration_ms", () => {
  for (let mask = 0; mask < 8; mask++) {
    const carried = trailers.slice(0, 3).filter((_, i) => mask & (1 << i));
    const lacked = trailers.filter((_, i) => !(mask & (1 << i)));
    const result = judge(Buffer.from(tap + carried.join("\n") + "\n"), 1);
    assert.equal(result.proof_skip, "incomplete-run");
    assert.equal(result.proof_exec, "inconclusive_load");
    assert.ok(result.reason.includes(`TAP trailer carried: ${carried.map(s => s.split(" ").slice(0, 2).join(" ")).join(", ") || "none"}`), result.reason);
    assert.ok(result.reason.includes(`lacked: ${lacked.map(s => s.split(" ").slice(0, 2).join(" ")).join(", ")}`), result.reason);
    assert.match(result.reason, /last completed subtest duration_ms: 38\.7/);
    assert.doesNotMatch(result.reason, /TAP version 13|type: 'test'|duration_ms: 41\.2/);
  }
  for (const ending of ["ok 3 - no diagnostic\n", "ok 3 - diagnostic cut off\n  ---\n",
    "ok 3 - no timing\n  ---\n  type: 'test'\n  ...\n"]) {
    assert.match(judge(tap + ending, 1).reason, /last completed subtest duration_ms: unrecorded/);
  }
});

test("W1-T17365 criterion 2: a time-limited proof reason carries the last completed subtest's duration_ms", () => {
  for (const stdout of [tap, Buffer.from(tap.replaceAll("\n", "\r\n"))]) {
    const result = judge(stdout, 1, { code: "ETIMEDOUT", signal: "SIGTERM" });
    assert.match(result.reason, /ended by ETIMEDOUT \(its time limit\)/);
    assert.ok(result.reason.includes(`ran 180030 ms of the ${defaultProofTimeoutMs()} ms limit`));
    assert.match(result.reason, /last completed subtest duration_ms: 38\.7/);
    assert.ok(result.reason.includes("TAP progress: 2 completed subtests; last: last completed"));
  }
  const cause = proofRunEndCause({ code: null, killed: true, signal: "SIGKILL", stdout: tap,
    proofRunEnd: { elapsedMs: 5030, limitMs: 5000 } }, {}, 180000);
  assert.match(cause, /ran 5030 ms of the 5000 ms limit/);
  assert.match(cause, /last completed subtest duration_ms: 38\.7/);
  const missing = proofRunEndCause({ code: "ETIMEDOUT", stdout: tap + "ok 3 - no timing\n" }, {}, 180000);
  assert.doesNotMatch(missing, /duration_ms: 38\.7/, "never borrow a previous test's duration");
});

test("W1-T17365 criterion 3: a completed stream keeps its verdict with no incomplete-run skip", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17365-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = join(root, "fixture.test.mjs");
  for (const fail of [false, true]) {
    writeFileSync(fixture, `import { test } from 'node:test';\ntest('real completed subtest', () => { ${fail ? "throw new Error('assertion failed');" : ""} });\n`);
    let stdout: string;
    let status = 0;
    try {
      stdout = execFileSync(process.execPath, ["--test", "--test-reporter=tap", fixture], {
        encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "" },
      });
    } catch (error) {
      const child = error as { status: number; stdout: string };
      status = child.status;
      stdout = child.stdout;
    }
    assert.equal(status, fail ? 1 : 0);
    assert.match(stdout, /^# duration_ms [0-9.]+$/m);
    const result = judge(stdout, status);
    assert.equal(result.proof_exec, fail ? "executed_fail" : "executed_pass");
    assert.equal(result.met, !fail);
    assert.equal(result.proof_skip, undefined);
    assert.doesNotMatch(result.reason, /incomplete-run|TAP trailer/);
    if (!fail) {
      const duration = /^  duration_ms: ([0-9.]+)$/m.exec(stdout);
      assert.ok(duration, "the real Node subtest wrote its YAML timing");
      const truncated = judge(stdout.slice(0, stdout.indexOf("\n1..")), 1);
      assert.equal(truncated.proof_skip, "incomplete-run");
      assert.ok(truncated.reason.includes(`last completed subtest duration_ms: ${duration[1]}`));
    }
  }
});

test("W1-T17365 criterion 4: a time-limited run still ends as exec_error, not a verdict", () => {
  for (const stdout of [tap, tap + trailers.join("\n") + "\n", tap + "not ok 3 - failed before kill\n"]) {
    const result = judge(stdout, 1, { code: "ETIMEDOUT" }, { priorInconclusiveStartLoad1: 30 });
    assert.equal(result.proof_exec, "exec_error");
    assert.equal(result.proof_skip, "exec-error");
    assert.equal(result.met, false);
    assert.match(result.reason, /last completed subtest duration_ms: 38\.7/);
  }
});
