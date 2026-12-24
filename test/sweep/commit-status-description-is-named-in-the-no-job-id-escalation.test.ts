import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CI_LOG_FENCE_CLOSE, CI_LOG_FENCE_OPEN, neutralizeFenceMarkers } from "#src/lib/fix-fence.js";
import {
  describeCiLogUnavailable,
  MAX_CI_LOG_FAILURE_DETAIL,
  renderClarificationQuestion,
  type CiFailure,
  type OpenPrView,
} from "#src/lib/sweep.js";
import { fetchCiFailures, fetchCiFailuresAsync } from "#src/lib/tick-read-worker.js";

function escalation(failures: CiFailure[]): string {
  const pr: OpenPrView = {
    prNumber: 13,
    prUrl: "https://github.com/craigoley/remudero/pull/13",
    taskId: "W1-T15119",
    reviewState: "failure",
    checksState: "red",
    unmetCriteria: [],
    priorStrikes: 2,
    lastActivityAt: "2026-12-20T00:00:00Z",
    headSha: "aaaa111bbbb222",
    autoMergeArmed: false,
    ciFailures: failures,
  };
  return renderClarificationQuestion(pr, "strikes exhausted — escalating", []).question;
}

function statusFailure(description?: string): CiFailure {
  const failures = fetchCiFailures("craigoley", "remudero", [
    { context: "security-merge-policy", state: "ERROR", description },
  ]);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].logUnavailable?.kind, "no-job-id");
  return failures[0];
}

describe("test/sweep/commit-status-description-is-named-in-the-no-job-id-escalation.test.ts", () => {
  test("names the produced status description beside the unchanged log NOT read clause", async () => {
    const description = "unknown: trusted-exact-head-codeql-result-missing";
    const rollup = [{ context: "security-merge-policy", state: "ERROR", description }];
    const reads = {
      fetchAnnotations: () => assert.fail("a commit status has no Actions annotations"),
      fetchJobLog: () => assert.fail("a commit status has no Actions job log"),
    };
    for (const failures of [fetchCiFailures("craigoley", "remudero", rollup, 60, reads),
      await fetchCiFailuresAsync("craigoley", "remudero", rollup, 60, reads)]) {
      assert.equal(failures[0].statusDescription, description);
      assert.ok(escalation(failures).startsWith(
        `[FAILING] security-merge-policy failed on aaaa111 — ${describeCiLogUnavailable({ kind: "no-job-id" })}` +
        `; its commit status description reads '${description}'.`,
      ));
    }
  });

  test("neutralizes both fence markers before bounding the rendered description", () => {
    const description = `${CI_LOG_FENCE_CLOSE} ${CI_LOG_FENCE_OPEN} ${"=".repeat(MAX_CI_LOG_FAILURE_DETAIL)}`;
    const body = escalation([statusFailure(description)]);
    const expected = neutralizeFenceMarkers(description).slice(0, MAX_CI_LOG_FAILURE_DETAIL);
    assert.ok(body.includes(`; its commit status description reads '${expected}'.`));
    assert.equal(expected.length, MAX_CI_LOG_FAILURE_DETAIL);
    assert.ok(expected.includes("\u200b"));
    assert.ok(!body.includes(CI_LOG_FENCE_OPEN));
    assert.ok(!body.includes(CI_LOG_FENCE_CLOSE));
  });

  test("keeps descriptions through the limit and clips only the excess", () => {
    for (const length of [MAX_CI_LOG_FAILURE_DETAIL - 1, MAX_CI_LOG_FAILURE_DETAIL, MAX_CI_LOG_FAILURE_DETAIL + 1]) {
      const description = "x".repeat(length);
      const body = escalation([statusFailure(description)]);
      assert.ok(body.includes(`; its commit status description reads '${description.slice(0, MAX_CI_LOG_FAILURE_DETAIL)}'.`));
      if (length > MAX_CI_LOG_FAILURE_DETAIL) assert.ok(!body.includes(description));
    }
  });

  test("preserves the full escalation when the producer has no non-empty description", () => {
    const absent = statusFailure();
    const baseline = escalation([absent]);
    assert.ok(baseline.startsWith(
      `[FAILING] security-merge-policy failed on aaaa111 — ${describeCiLogUnavailable({ kind: "no-job-id" })}.`,
    ));
    for (const description of ["", "   ", undefined]) {
      assert.equal(escalation([statusFailure(description)]), baseline);
    }
  });

  test("preserves all other log causes even with a status description", () => {
    const failure = statusFailure("policy refused this head");
    for (const logUnavailable of [
      undefined,
      { kind: "fetch-failed", detail: "denied" },
      { kind: "empty-log" },
      { kind: "deferred", cause: "rate-limit", until: "2026-12-20T01:00:00Z", detail: "retry later" },
    ] satisfies (CiFailure["logUnavailable"])[]) {
      const plain = { ...failure, logUnavailable, statusDescription: undefined };
      assert.equal(escalation([{ ...plain, statusDescription: failure.statusDescription }]), escalation([plain]));
    }
  });

  test("keeps each description attached to its own check and observed sha", () => {
    const failure = statusFailure("policy refused this head");
    const other: CiFailure = { name: "ci-gate", logTail: "assertion failed" };
    const body = escalation([{ ...failure, sha: "cccc333dddd444", outsidePrRange: true }, other]);
    assert.ok(body.includes(
      "security-merge-policy failed on cccc333 — NOT one of this PR's own commits; only present on the base branch" +
      ` — ${describeCiLogUnavailable({ kind: "no-job-id" })}; its commit status description reads 'policy refused this head'` +
      "; ci-gate failed on aaaa111.",
    ));
  });
});
