/**
 * W1-T15626: a `unit test:` proof that a timeout, a signal or a spawn error ended says HOW in its reason — the error
 * code (ETIMEDOUT for its time limit), the signal, its elapsed ms against the limit, and the last 500 bytes of its
 * stderr. On #21417 every run read only "could not complete (Command failed: bwrap …)", while the ledger showed each
 * had run the full 180 s. The outcome mapping (proof_exec, proof_skip, met) is unchanged.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  defaultProofTimeoutMs, execWhitelistedProof, execWhitelistedProofAsync, judgeReview, judgeReviewAsync, registerReviewerCheckout,
  PROOF_RUN_END_STDERR_BYTES, type AsyncProofSpawner, type CriterionVerdict,
} from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const target = { owner: "craigoley", repo: "remudero" };
const criterion = { claim: "the fixture passes", proof: "unit test: test/fixture.test.ts" };
const LIMIT_MS = 180_000;
/** 600 bytes: the first 100 must be cut, the marker at the end must survive. */
const STDERR = `${"H".repeat(100)}${"m".repeat(PROOF_RUN_END_STDERR_BYTES - 20)}serve-container: waiting\n`;

type RunEnd = { error: Record<string, unknown>; elapsedMs: number };

function checkout(t: TestContext): { tree: string; ledger: string } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15626-`));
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

const timedOut: RunEnd = { error: { code: "ETIMEDOUT", stderr: STDERR }, elapsedMs: 180_030 };
/** What async execFile throws at its `timeout`: no code, `killed`, the kill signal. */
const killedAtLimit: RunEnd = { error: { code: null, killed: true, signal: "SIGKILL", stderr: Buffer.from(STDERR) }, elapsedMs: 180_357 };
const signalled: RunEnd = { error: { code: null, killed: false, signal: "SIGSEGV", stderr: "Segmentation fault\n" }, elapsedMs: 4_100 };
const spawnFailed: RunEnd = { error: { code: "ENOENT", errno: -2, syscall: "spawn bwrap" }, elapsedMs: 3 };

test("W1-T15626: a timed-out proof's reason names ETIMEDOUT, elapsed ms against the limit and the stderr tail", async (t) => {
  for (const end of [timedOut, killedAtLimit]) {
    const { reason } = await judgeAsync(t, end);
    assert.match(reason, /could not complete \(Command failed: bwrap --die-with-parent node --test test\/fixture\.test\.ts; /);
    assert.doesNotMatch(reason, /second line/, "only the first message line");
    assert.match(reason, /ended by ETIMEDOUT \(its time limit\)/);
    assert.match(reason, new RegExp(`ran ${end.elapsedMs} ms of the ${LIMIT_MS} ms limit`));
    const tail = STDERR.trimEnd().slice(-PROOF_RUN_END_STDERR_BYTES);
    assert.ok(reason.includes(`stderr tail: …${tail}`), reason);
    assert.doesNotMatch(reason, /H/, "the bytes before the last 500 are cut");
  }
  // The synchronous executor's timeout: elapsed comes from the proof's recorded duration, the limit from policy.
  const { tree, ledger } = checkout(t);
  const verdict = judgeReview([criterion], {
    diff: "", report: "", headCheckoutDir: tree, target, proofLedgerPath: ledger, sampleLoad: () => ({ load1: 20 }),
    execProof: (proof, cwd) => execWhitelistedProof(proof, cwd, LIMIT_MS, () => {
      proof.executionDurationMs = 180_011;
      throw Object.assign(new Error("spawnSync bwrap ETIMEDOUT"), { code: "ETIMEDOUT", signal: "SIGTERM", stderr: "late\n" });
    }, { preparedArgs: ["--test", "--test-reporter=tap", "test/fixture.test.ts"] }),
  });
  const { reason } = verdict.criteria[0]!;
  assert.match(reason, new RegExp(`ended by ETIMEDOUT \\(its time limit\\), signal SIGTERM; ran 180011 ms of the ${defaultProofTimeoutMs()} ms limit; stderr tail: late`));
});

test("W1-T15626: a signal-ended proof names the signal and a spawn error names its code", async (t) => {
  const signal = await judgeAsync(t, signalled);
  assert.match(signal.reason, new RegExp(`ended by signal SIGSEGV; ran 4100 ms of the ${LIMIT_MS} ms limit; stderr tail: Segmentation fault`));
  assert.doesNotMatch(signal.reason, /ETIMEDOUT/, "a run killed before its limit did not time out");
  const spawn = await judgeAsync(t, spawnFailed);
  assert.match(spawn.reason, new RegExp(`ended by error code ENOENT; ran 3 ms of the ${LIMIT_MS} ms limit; stderr tail: \\(empty\\)`));
  // A second attempt at or below the prior start load fails with the same cause text (W1-T13945 rung 3).
  const twice = await judgeAsync(t, signalled, 30);
  assert.match(twice.reason, /could not complete twice \(Command failed: bwrap [^)]*; ended by signal SIGSEGV; ran 4100 ms/);
});

test("W1-T15626: the outcome mapping is unchanged for timeout, signal and spawn-error runs", async (t) => {
  for (const end of [timedOut, killedAtLimit, signalled, spawnFailed]) {
    const first = await judgeAsync(t, end);
    assert.deepEqual([first.proof_exec, first.proof_skip, first.met], ["inconclusive_load", undefined, false], JSON.stringify(end.error));
    const twice = await judgeAsync(t, end, 30);
    assert.deepEqual([twice.proof_exec, twice.proof_skip, twice.met], ["exec_error", "exec-error", false], JSON.stringify(end.error));
    const lower = await judgeAsync(t, end, 10);
    assert.deepEqual([lower.proof_exec, lower.proof_skip, lower.met], ["inconclusive_load", undefined, false], JSON.stringify(end.error));
  }
});
