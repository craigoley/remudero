// W1-T18683: a product's Vitest test that ran past its own time limit was graded as a failed test, where a node:test one has
// been a timeout since W1-T15215. Seven finished builds in seven days got no pull request that way.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { judgeReview, judgeReviewAsync, execWhitelistedProof, execWhitelistedProofAsync, defaultAsyncProofSpawner,
  defaultProofSpawner, pinnedVitestCli, setProofSandboxForTests, type ReviewEvidence } from "#src/lib/review.js";

const TARGET = { owner: "craigoley", repo: "wreckterra" };
const checkout = mkdtempSync(join(tmpdir(), "rmd-vitest-timeout-"));
const output = join(checkout, "tap.txt");
const cli = pinnedVitestCli(checkout);
mkdirSync(dirname(cli), { recursive: true });
mkdirSync(join(checkout, "tests/unit"), { recursive: true });
writeFileSync(join(checkout, "tests/unit/slow.test.ts"), 'it("the slow test", () => {});\n');
// Prints what a real Vitest printed for the case, with Vitest's own exit code for a failed run.
writeFileSync(cli, `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync(${JSON.stringify(output)}, "utf8"));
process.exitCode = 1;
`);
setProofSandboxForTests({ mode: "unsandboxed", reason: "a stand-in runner that only prints a file" });
after(() => {
  setProofSandboxForTests();
  rmSync(checkout, { recursive: true, force: true });
});

// Copied from Vitest 5.1.2's own TAP output, 2026-12-24.
const error = (name: string, message: string, pad: string): string =>
  `${pad}---\n${pad}error:\n${pad}    name: "${name}"\n${pad}    message: "${message}"\n${pad}at: "/repo/tests/unit/slow.test.ts:3:1"\n`;
const timeout = (pad: string): string => error("TestTimeoutError",
  'Test timed out in 100ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with \\"testTimeout\\".', pad);
const assertion = (pad: string): string => error("AssertionError", "expected 1 to be 2 // Object.is equality", pad);
const failed = (n: number, title: string, errors: string, pad: string): string =>
  `${pad}not ok ${n} - ${title} # time=102.03ms\n${errors}${pad}    ...\n`;
const file = (body: string, count: number): string =>
  `TAP version 13\n1..1\nnot ok 1 - tests/unit/slow.test.ts # time=415.92ms {\n    1..${count}\n${body}}\n`;
const suite = (n: number, title: string, body: string, count: number): string =>
  `    not ok ${n} - ${title} # time=414.62ms {\n        1..${count}\n${body}    }\n`;
const slow = failed(1, "the slow test", timeout("        "), "    ");
const slowInSuite = suite(1, "a suite",
  `        ok 1 - another test # SKIP\n${failed(2, "the slow test", timeout("            "), "        ")}`, 2);

const TIMED_OUT = { "a top-level test": file(slow, 1), "a test in a suite": file(slowInSuite, 1) };
const FAILED = {
  "an assertion": file(failed(1, "the slow test", assertion("        "), "    "), 1),
  "an assertion and the time limit in one test": file(failed(1, "the slow test", assertion("        ") + timeout("        "), "    "), 1),
  "an assertion beside another test's time limit": file(slow + failed(2, "the slow test, part two", assertion("        "), "    "), 2),
  "an ordinary error that only quotes a time limit": file(failed(1, "the slow test", error("Error", "Test timed out in 5ms.", "        "), "    "), 1),
  "a suite that broke beside a time limit": file(slowInSuite + suite(2, "a broken suite", "        ok 1 - its test # SKIP\n", 1), 2),
};

async function judge(tap: string, asynchronous: boolean, priorStart?: number) {
  writeFileSync(output, tap);
  const proof = "unit test: the slow test";
  const criteria = [{ claim: "the slow test passes", proof }];
  const evidence: ReviewEvidence = {
    diff: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n",
    report: "the slow test passes",
    headCheckoutDir: checkout,
    target: TARGET,
    sampleLoad: () => ({ load1: 10 }),
    priorInconclusiveStartLoads: priorStart === undefined ? undefined : new Map([[proof, priorStart]]),
  };
  if (asynchronous) {
    evidence.asyncExecProof = (whitelisted, cwd) => execWhitelistedProofAsync(whitelisted, cwd, undefined, defaultAsyncProofSpawner);
    return judgeReviewAsync(criteria, evidence);
  }
  evidence.execProof = (whitelisted, cwd) => execWhitelistedProof(whitelisted, cwd, undefined, defaultProofSpawner);
  return judgeReview(criteria, evidence);
}

test("W1-T18683 criterion 1: a product test that hits its own time limit reaches no verdict, and is refused when it does so twice", async () => {
  for (const [shape, tap] of Object.entries(TIMED_OUT)) {
    for (const asynchronous of [false, true]) {
      const first = await judge(tap, asynchronous);
      assert.equal(first.criteria[0].proof_exec, "inconclusive_load", `${shape}: ${first.criteria[0].reason}`);
      assert.equal(first.criteria[0].met, false);
      assert.equal(first.state, "pending");
      assert.match(first.criteria[0].reason, /Test timed out in 100ms \(the slow test\)/);

      const second = await judge(tap, asynchronous, 10);
      assert.equal(second.criteria[0].proof_exec, "exec_error", shape);
      assert.equal(second.criteria[0].met, false);
      assert.notEqual(second.state, "success");
      assert.match(second.criteria[0].reason, /could not complete twice/);
    }
  }
});

test("W1-T18683 criterion 2: invariant: a product run with any other failure is graded a failure", async () => {
  for (const [shape, tap] of Object.entries(FAILED)) {
    for (const asynchronous of [false, true]) {
      const { criteria } = await judge(tap, asynchronous);
      assert.equal(criteria[0].proof_exec, "executed_fail", `${shape}: ${criteria[0].reason}`);
      assert.equal(criteria[0].met, false);
    }
  }
});

test("W1-T18683 criterion 3: invariant: a product run cut off before its end is never graded by the time limit it had printed", async () => {
  const cut = file(slow, 1).replace("1..1\nnot ok 1 - tests", "1..2\nnot ok 1 - tests");
  const { criteria } = await judge(cut, false);
  assert.notEqual(criteria[0].proof_exec, "executed_pass");
  assert.doesNotMatch(criteria[0].reason, /Test timed out in/);
});
