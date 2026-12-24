import assert from "node:assert/strict";
import { test } from "node:test";
import { withCodeqlAlertEvidence, type OpenPrView } from "#src/lib/sweep.js";
import { fetchCiFailuresAsync } from "#src/lib/tick-read-worker.js";

const HEAD = "a".repeat(40);
const SECURITY_MERGE_POLICY_CONTEXT = "security-merge-policy";
const UNREAD = "; its alerts were not read: no open high-severity alert was read for this head " +
  "(none is open, the read was not due, or it failed)";

async function policyEvidence(description?: string, state = "ERROR", securityMergePolicy?: OpenPrView["securityMergePolicy"]) {
  const rollup = [{ context: SECURITY_MERGE_POLICY_CONTEXT, state, description }];
  const failures = await fetchCiFailuresAsync("craigoley", "remudero", rollup);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.logTail, "");
  const entries = withCodeqlAlertEvidence({ headSha: HEAD, securityMergePolicy }, failures);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.name, SECURITY_MERGE_POLICY_CONTEXT);
  return { entry: entries[0]!, securityMergePolicy };
}

test("a security-merge-policy red whose refusal does not parse keeps its own description in the fix round entry", async () => {
  const description = "  Policy refused: evidence for this head could not be verified.  ";
  for (const state of ["ERROR", "FAILURE"]) {
    const { entry, securityMergePolicy } = await policyEvidence(description, state);
    assert.equal(securityMergePolicy, undefined);
    assert.equal(entry.statusDescription, description);
    assert.equal(entry.conclusion, state);
    assert.equal(entry.logTail,
      `security-merge-policy failed at this head (${description} (${state.toLowerCase()}))${UNREAD}`);
  }
});

test("a security-merge-policy description longer than 400 characters is capped in the fix round entry", async () => {
  for (const length of [399, 400, 401, 550]) {
    const description = "Policy refused: " + "X".repeat(length - "Policy refused: ".length);
    const { entry, securityMergePolicy } = await policyEvidence(description);
    assert.equal(securityMergePolicy, undefined);
    assert.equal(entry.logTail,
      `security-merge-policy failed at this head (${description.slice(0, 400)} (error))${UNREAD}`);
  }
});

test("a parsed security-merge-policy refusal keeps its state and reason wording", async () => {
  for (const [state, refusal] of [
    ["FAILURE", { state: "blocked", reason: "new-high-or-critical-security-alert" }],
    ["ERROR", { state: "unknown", reason: "trusted-exact-head-codeql-result-missing" }],
  ] as const) {
    const description = `${refusal.state}: ${refusal.reason}`;
    const { entry, securityMergePolicy } = await policyEvidence(description, state, refusal);
    assert.ok(securityMergePolicy);
    assert.equal(entry.logTail, `security-merge-policy failed at this head (${description})${UNREAD}`);
  }
});

test("a security-merge-policy status without a non-blank description keeps verdict unread", async () => {
  for (const description of [undefined, "", "   "]) {
    const { entry } = await policyEvidence(description);
    assert.equal(entry.logTail, `security-merge-policy failed at this head (verdict unread)${UNREAD}`);
  }
});

test("other failing checks and existing policy log text keep their evidence", () => {
  const policy = { name: SECURITY_MERGE_POLICY_CONTEXT, conclusion: "ERROR", statusDescription: "Policy refused", logTail: "existing evidence" };
  const codeql = { name: "CodeQL", conclusion: "FAILURE", statusDescription: "Other verdict", logTail: "" };
  const other = { name: "ci-gate", logTail: "assertion failed" };
  assert.deepEqual(withCodeqlAlertEvidence({ headSha: HEAD }, [policy, codeql, other]), [
    policy,
    { ...codeql, logTail: `CodeQL failed at this head${UNREAD}` },
    other,
  ]);
});
