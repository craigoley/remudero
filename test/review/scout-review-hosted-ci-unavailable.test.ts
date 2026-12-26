import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reviewHostedCiFileEvidence } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T18311: the symptom is still recorded when its failure occurs", async t => {
  const headSha = "unavailable-head";
  const check = { id: 12, name: "coverage-shard (2/8)", status: "completed", conclusion: "success",
    details_url: "https://github.com/craigoley/remudero/actions/runs/4/job/7" };
  for (const failure of ["check listing", "job log download"]) await t.test(failure, async t => {
    const ledgerPath = join(ownedFixtureDir(t, "review-hosted-ci-unavailable").dir, "ledger.ndjson");
    const failedEndpoint = failure === "check listing" ? `/commits/${headSha}/check-runs?` : "actions/jobs/7/logs";
    await withGhShim([
      { when: failedEndpoint, exit: 1, stderr: "HTTP 503: Service Unavailable" },
      { when: `/commits/${headSha}/check-runs?`, stdout: JSON.stringify({ check_runs: [check] }) },
      { when: `/commits/${headSha}/status`, stdout: '{"statuses":[]}' },
      { when: "actions/jobs/7", stdout: JSON.stringify({ head_sha: headSha, name: check.name, conclusion: check.conclusion }) },
    ], async shim => {
      const evidence = await reviewHostedCiFileEvidence({
        owner: "craigoley", repo: "remudero", headSha,
        criteria: [{ claim: "hosted proof", proof: "unit test: test/passed.test.ts" }],
        log: (step, extra) => appendLedger(ledgerPath, {
          run_id: "hosted-ci-unavailable", task_id: "W1-T18311", step, ...extra,
        }),
      });
      assert.equal(evidence, undefined);
      assert.ok(shim.calls().some(call => call.includes(failedEndpoint)));
      const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].task_id, "W1-T18311");
      assert.equal(rows[0].step, "review.hosted_ci.unavailable");
      assert.equal(rows[0].head_sha, headSha);
      assert.match(rows[0].reason, /HTTP 503: Service Unavailable/);
    });
  });
});

test("W1-T12443: review.hosted_ci.unavailable no longer recurs", async t => {
  const headSha = "judged-head";
  const passedFile = "test/passed.test.ts";
  const failedFile = "test/failed.test.ts";
  const name = "coverage-shard (2/8)";
  const logFile = join(ownedFixtureDir(t, "review-hosted-ci-log").dir, "job.log");
  const timestamp = "2026-11-23T00:00:00.000Z ";
  const completed = JSON.stringify({ phase: "completed", file: passedFile });
  writeFileSync(logFile, `${timestamp}RMD-TEST-FILE-DIAGNOSTIC ${completed}\n`);
  // Model a verbose job whose proof evidence straddles the old 64 MiB limit.
  const chunk = `${timestamp}${"x".repeat(999)}\n`.repeat(1024);
  for (let i = 0; i < 65; i++) appendFileSync(logFile, chunk);
  appendFileSync(logFile, `${timestamp}✖ failing tests:\n${timestamp}test at ${failedFile}:3:1`);

  const check = { id: 12, name, status: "completed", conclusion: "success",
    details_url: "https://github.com/craigoley/remudero/actions/runs/4/job/7" };
  const rows: Record<string, unknown>[] = [];
  await withGhShim([
    { when: `/commits/${headSha}/check-runs?`, stdout: JSON.stringify({ check_runs: [check] }) },
    { when: `/commits/${headSha}/status`, stdout: '{"statuses":[]}' },
    { when: "actions/jobs/7/logs", stdoutFile: logFile },
    { when: "actions/jobs/7", stdout: JSON.stringify({ head_sha: headSha, name, conclusion: "success" }) },
  ], async () => {
    const evidence = await reviewHostedCiFileEvidence({
      owner: "craigoley", repo: "remudero", headSha,
      criteria: [passedFile, failedFile].map(file => ({ claim: file, proof: `unit test: ${file}` })),
      log: (step, extra) => rows.push({ step, ...extra }),
    });
    assert.deepEqual(evidence, new Map([[passedFile, "passed"], [failedFile, "failed"]]), JSON.stringify(rows));
    assert.deepEqual(rows, []);
  });
});
