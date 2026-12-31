import assert from "node:assert/strict";
import { test } from "node:test";
import { renderPreopenGatePrompt, runPreopenGate } from "#src/lib/preopen-gate.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T19956: a failure the remedy does not heal still goes back to the worker", async () => {
  const detail = "exit 3: census-precheck: grows clock-signature";
  const result = await runPreopenGate(REPO_ROOT, {
    runGate: async () => ({ exitCode: 1, summary: { failedSteps: ["jscpd"] } }),
    scanProcfsWrites: () => [],
    runPushGate: async () => ({ kind: "refused", detail }),
  });

  assert.equal(result.kind, "fail");
  if (result.kind !== "fail") assert.fail("the gate must return both failures to the worker");
  assert.deepEqual(result.failedSteps, ["jscpd", `push-gate: ${detail}`]);
  assert.equal(result.pushGate?.outcome, "refused");
  const prompt = renderPreopenGatePrompt(result.failedSteps, true);
  assert.ok(prompt.includes("jscpd"));
  assert.ok(prompt.includes(detail));
});

test("W1-T19956: a passing push gate preserves an independent fast-check failure", async () => {
  const result = await runPreopenGate(REPO_ROOT, {
    runGate: async () => ({ exitCode: 1, summary: { failedSteps: ["jscpd"] } }),
    scanProcfsWrites: () => [],
    runPushGate: async () => ({ kind: "pass", reused: false }),
  });

  assert.equal(result.kind, "fail");
  if (result.kind !== "fail") assert.fail("the push gate cannot clear an independent failure");
  assert.deepEqual(result.failedSteps, ["jscpd"]);
  assert.equal(result.pushGate?.outcome, "pass");
});
