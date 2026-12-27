import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execWhitelistedProofAsync, judgeReviewAsync, registerReviewerCheckout, proofRunEndCause,
  type AsyncProofSpawner, type CriterionVerdict } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const target = { owner: "craigoley", repo: "remudero" };
const criterion = { claim: "the fixture passes", proof: "unit test: test/fixture.test.ts" };
const LIMIT_MS = 180_000;
type RunEnd = { error: Record<string, unknown>; elapsedMs: number };

function checkout(t: TestContext): { tree: string; ledger: string } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17145-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, "checkout");
  mkdirSync(join(tree, "test"), { recursive: true });
  writeFileSync(join(tree, "test", "fixture.test.ts"), "");
  registerReviewerCheckout(tree);
  return { tree, ledger: join(root, "ledger.ndjson") };
}

/** Judge one criterion whose child throws `end.error` after `end.elapsedMs`, through the real async executor and its
 *  timed child, with a mocked clock. `priorStart` is a prior inconclusive attempt's start load1 (rung 3). */
async function judgeAsync(t: TestContext, end: RunEnd, priorStart?: number): Promise<CriterionVerdict> {
  const { tree, ledger } = checkout(t);
  let now = 0;
  const clock = t.mock.method(performance, "now", () => now);
  const spawn: AsyncProofSpawner = async (_command, _args, _cwd, fixed, runChild) => {
    const child = async (timeoutMs: number): Promise<string> => {
      void timeoutMs;
      now += end.elapsedMs;
      throw Object.assign(new Error("Command failed: bwrap --die-with-parent node --test test/fixture.test.ts\nsecond line"),
        end.error);
    };
    return runChild ? runChild(child) : child(fixed);
  };
  try {
    const verdict = await judgeReviewAsync([criterion], {
      diff: "", report: "", headCheckoutDir: tree, target, proofLedgerPath: ledger, proofDeadlineMs: 3_600_000,
      // No CPU pressure: a stopped proof gets no second, longer run (W1-T18435), so the reason names this one.
      sampleLoad: () => ({ load1: 20, cpuPsiSomeAvg10Pct: 0 }),
      asyncExecProof: (proof, cwd) => execWhitelistedProofAsync(proof, cwd, LIMIT_MS, spawn),
      ...(priorStart === undefined ? {} : { priorInconclusiveStartLoads: new Map([[criterion.proof, priorStart]]) }),
    });
    return verdict.criteria[0]!;
  } finally {
    clock.mock.restore();
  }
}


const stdout = "TAP version 13\n    ok 1 - first\nnot ok 2 - failed\n  ok 3 - last completed\n# Subtest: still running\n";
const error = { code: "ETIMEDOUT", signal: "SIGKILL", stdout, stderr: "late\n" };
const cause = (extra: Record<string, unknown>) => proofRunEndCause(
  { message: "Command failed\nsecond line", ...error, ...extra }, { executionDurationMs: 180030 }, LIMIT_MS);

test("W1-T17145 criterion 1: a timed-out run's reason names the completed TAP subtest count and the last one's title", () => {
  for (const output of [stdout, Buffer.from(stdout)]) {
    assert.ok(cause({ stdout: output }).endsWith("; TAP progress: 2 completed subtests; last: last completed"));
  }
  const title = "é".repeat(150);
  const last = cause({ stdout: `ok 1 - ${title}\n` }).split("; last: ")[1]!;
  assert.equal(Buffer.byteLength(last), 200);
  assert.equal(last, "é".repeat(100));
  assert.ok(cause({ stdout: "ok 1 - token=secret-value\n" }).endsWith("last: token=<redacted>"));
  const uneven = cause({ stdout: `ok 1 - ${"a".repeat(199)}é\n` }).split("; last: ")[1]!;
  assert.equal(uneven, "a".repeat(199));
});

test("W1-T17145 criterion 2: a timed-out run with no TAP subtest line in its stdout says progress is unrecorded", () => {
  for (const output of [undefined, "", Buffer.from("# Subtest: unfinished\nnot ok 1 - failed\n"), "log: ok 1 - unrelated"]) {
    assert.ok(cause({ stdout: output }).endsWith("; TAP progress: unrecorded"));
  }
});

test("W1-T17145 criterion 3: a timed-out run with stdout keeps its outcome mapping and names progress in its reason", async (t) => {
  for (const prior of [undefined, 30]) {
    const result = await judgeAsync(t, { error, elapsedMs: 180030 }, prior);
    assert.deepEqual([result.proof_exec, result.proof_skip, result.met],
      prior === undefined ? ["inconclusive_load", undefined, false] : ["exec_error", "exec-error", false]);
    assert.ok(result.reason.includes("TAP progress: 2 completed subtests; last: last completed"));
  }
});

test("W1-T17145 criterion 4: the progress clause is appended after the stderr tail and the prior clauses keep their order", () => {
  assert.equal(cause({}), "Command failed; ended by ETIMEDOUT (its time limit), signal SIGKILL; ran 180030 ms of the 180000 ms limit; stderr tail: late; TAP progress: 2 completed subtests; last: last completed");
});
