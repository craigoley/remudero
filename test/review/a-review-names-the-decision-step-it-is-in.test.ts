import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePromisedReviewDecision, REVIEW_DECISION_STEP } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const input = { headSha: "a".repeat(40), diff: "+++ b/src/example.ts\n+changed\n", report: "a change", implementationReport: "",
  acceptance: [{ claim: "a change", proof: "grep: changed in src/example.ts" }] };
const prepare = (ledgerPath: string, onStep?: (name: string) => void) => preparePromisedReviewDecision({
  input, task: { id: "W1-T7729" }, ledgerPath, prUrl: "https://github.com/o/r/pull/7",
  prCreatedAt: "2026-12-01T00:00:00.000Z", ...(onStep ? { onStep } : {}),
});

test("W1-T16875: a review's decision preparation names each awaited read as it starts, in order", async t => {
  const state = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}decision-step-`)); t.after(() => rmSync(state, { recursive: true, force: true }));
  const ledgerPath = join(state, "ledger.ndjson"); writeFileSync(ledgerPath, "");
  const steps: string[] = [];
  await prepare(ledgerPath, name => steps.push(name));
  assert.deepEqual(steps, ["follow-up-observe", "follow-up-recover", "prior-verdict-read"]);
  assert.equal(REVIEW_DECISION_STEP, "review.decision_step");
});

test("W1-T16875: no prior-verdict step is named when there is no ledger to read, and no listener changes nothing", async t => {
  const state = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}decision-step-`)); t.after(() => rmSync(state, { recursive: true, force: true }));
  const steps: string[] = [];
  const withListener = await prepare(join(state, "absent.ndjson"), name => steps.push(name));
  assert.deepEqual(steps, ["follow-up-observe", "follow-up-recover"]);
  const without = await prepare(join(state, "absent.ndjson"));
  assert.equal(without.decisionDigest, withListener.decisionDigest, "the listener is evidence only: the decision digest is unchanged");
});
