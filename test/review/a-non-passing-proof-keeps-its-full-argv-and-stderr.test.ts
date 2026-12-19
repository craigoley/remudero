import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { judgeReview, judgeReviewAsync, parseWhitelistedProof, proofFailureExcerpt, ProofSandboxUnavailableError, type ReviewEvidence,
  type SandboxStartFailure } from "#src/lib/review.js";

const PROOF_FILE = "test/keeps-output.test.ts";
const criteria = [{ claim: "the behaviour holds", proof: `unit test: ${PROOF_FILE}` }];
const checkout = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}keeps-output-`));
mkdirSync(join(checkout, "test"), { recursive: true });
writeFileSync(join(checkout, PROOF_FILE), "import { test } from 'node:test'; test('x', () => {});\n");
after(() => rmSync(checkout, { recursive: true, force: true }));
const DIFF = `diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n`;
const evidence = (extra: Partial<ReviewEvidence>): ReviewEvidence =>
  ({ diff: DIFF, report: "the behaviour holds", headCheckoutDir: checkout, sampleLoad: () => ({ load1: 30 }), ...extra } as ReviewEvidence);

test("W1-T14952 criterion 1: a non-passing proof keeps its full argv and stderr tail", () => {
  const long = "x".repeat(900);
  const out = proofFailureExcerpt("node", ["--test", long], 1, "", "boom: the stderr tail\n");
  assert.ok(out.includes(`--test ${long}`), "the whole argv survives");
  assert.ok(!out.includes("…"));
  assert.match(out, /boom: the stderr tail/);
});

test("W1-T14952 criterion 2: an inconclusive_load proof records its failure output", () => {
  const [c] = judgeReview(criteria, evidence({
    execProof: (proof) => {
      proof.failureOutput = proofFailureExcerpt(proof.command, proof.args, -1, "", "timed out: stderr kept\n");
      throw Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" });
    },
  })).criteria;
  assert.equal(c!.proof_exec, "inconclusive_load");
  assert.match(c!.proofFailureOutput ?? "", /timed out: stderr kept/);
  assert.ok(parseWhitelistedProof(criteria[0]!.proof));
});

test("W1-T14952 criterion 2: an inconclusive_load proof records its failure output on the async review path", async () => {
  // The production review runs judgeReviewAsync: its observation memo and fold replay must carry the output a
  // timed-out run left, not only the synchronous judge.
  const v = await judgeReviewAsync(criteria, evidence({
    asyncExecProof: async (proof) => {
      proof.failureOutput = proofFailureExcerpt(proof.command, proof.args, -1, "", "async timeout: stderr kept\n");
      throw Object.assign(new Error("execFile node ETIMEDOUT"), { code: "ETIMEDOUT" });
    },
  }));
  const [c] = v.criteria;
  assert.equal(c!.proof_exec, "inconclusive_load");
  assert.match(c!.proofFailureOutput ?? "", /async timeout: stderr kept/);
});

test("W1-T14952 criterion 3: a sandbox that cannot start records bwrap's own stderr", () => {
  const failure: SandboxStartFailure = { stderr: "bwrap: No space left on device\n", exitCode: 1, signal: null, bindSources: [] };
  const [c] = judgeReview(criteria, evidence({ execProof: () => { throw new ProofSandboxUnavailableError("x", failure); } })).criteria;
  assert.equal(c!.proof_exec, "sandbox_start_failed");
  assert.match(c!.proofFailureOutput ?? "", /bwrap: No space left on device/);
});
