import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  defaultAsyncProofSpawner,
  defaultProofSpawner,
  execWhitelistedProof,
  execWhitelistedProofAsync,
  judgeReview,
  judgeReviewAsync,
  setProofSandboxForTests,
  type ReviewEvidence,
} from "#src/lib/review.js";

const checkout = mkdtempSync(join(tmpdir(), "rmd-per-test-timeout-"));
mkdirSync(join(checkout, "test"));
setProofSandboxForTests({ mode: "unsandboxed", reason: "owned node:test fixtures" });
after(() => {
  setProofSandboxForTests();
  rmSync(checkout, { recursive: true, force: true });
});

const slowTest = 'test("bounded proof", { timeout: 5 }, () => delay(60));';

function fixture(name: string, body: string): string {
  const file = `test/${name}.test.ts`;
  writeFileSync(join(checkout, file),
    `import { before, describe, test } from "node:test";\nimport { setTimeout as delay } from "node:timers/promises";\n${body}\n`);
  return file;
}

// The fixtures need neither the checkout's TypeScript loader nor its temp hygiene import.
function fixtureArgs(args: readonly string[]): string[] {
  return args.filter((arg, i) => arg !== "--import" && args[i - 1] !== "--import");
}

async function judge(proof: string, asynchronous: boolean, priorStart?: number) {
  const criteria = [{ claim: "the proof completes", proof }];
  const evidence: ReviewEvidence = {
    diff: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n",
    report: "the proof completes",
    headCheckoutDir: checkout,
    sampleLoad: () => ({ load1: 10 }),
    priorInconclusiveStartLoads: priorStart === undefined ? undefined : new Map([[proof, priorStart]]),
  };
  if (asynchronous) {
    evidence.asyncExecProof = (whitelisted, cwd) => execWhitelistedProofAsync(whitelisted, cwd, undefined,
      (command, args, runCwd, timeoutMs, timedChild) =>
        defaultAsyncProofSpawner(command, fixtureArgs(args), runCwd, timeoutMs, timedChild));
    return judgeReviewAsync(criteria, evidence);
  }
  evidence.execProof = (whitelisted, cwd) => execWhitelistedProof(whitelisted, cwd, undefined,
    (command, args, runCwd, timeoutMs) => defaultProofSpawner(command, fixtureArgs(args), runCwd, timeoutMs));
  return judgeReview(criteria, evidence);
}

test("W1-T15215 criterion 1: per-test cancellations use the timeout load rung in both proof forms", async t => {
  const file = fixture("slow", `describe("bounded proof suite", () => {
    test("bounded proof todo", { todo: true, timeout: 6 }, () => delay(60));
    test("bounded proof todo assertion", { todo: true }, () => { throw new Error("expected failure"); });
    ${slowTest}
    test("bounded proof again", { timeout: 5 }, () => delay(60));
  });`);
  t.after(() => rmSync(join(checkout, file)));
  for (const asynchronous of [false, true]) {
    for (const target of [file, "bounded proof"]) {
      const retryStart = target === file ? 10 : 11;
      for (const [priorStart, expected] of [
        [undefined, "inconclusive_load"], [retryStart, "exec_error"],
      ] as const) {
        const result = await judge(`unit test: ${target}`, asynchronous, priorStart);
        const [criterion] = result.criteria;
        assert.equal(criterion.proof_exec, expected, criterion.reason);
        assert.equal(criterion.met, false);
        assert.match(criterion.reason, /test timed out after 5ms.*bounded proof/);
        if (expected === "exec_error") assert.match(criterion.reason, /could not complete twice/);
        else assert.equal(result.state, "pending");
      }
    }
  }
});

test("W1-T15215 criterion 2: assertions and other cancellation causes keep their failure output", async () => {
  const cases = [
    ["assertion", `${slowTest}\ntest("bounded proof assertion", () => { throw new Error("assertion failed"); });`,
      /# fail 1/, /assertion failed/],
    ["hook", `describe("hook suite", () => {
      before(() => { throw new Error("hook failed"); });
      test("bounded proof blocked", () => {});
    });\n${slowTest}`, /# fail 0\n# cancelled 2/, /hook failed/],
    ["abort", `${slowTest}\ntest("bounded proof aborted", {
      signal: AbortSignal.abort(new Error("test timed out after 5ms"))
    }, () => {});`, /# fail 0\n# cancelled 2/, /testAborted/],
  ] as const;
  for (const [name, body, tally, cause] of cases) {
    const file = fixture(name, body);
    for (const target of [file, "bounded proof"]) {
      const { criteria: [criterion] } = await judge(`unit test: ${target}`, false);
      assert.equal(criterion.proof_exec, "executed_fail", criterion.reason);
      assert.match(criterion.proofFailureOutput ?? "", tally);
      assert.match(criterion.proofFailureOutput ?? "", cause);
    }
    rmSync(join(checkout, file));
  }
});
