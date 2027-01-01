import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fetchMergedCoverageArtifact } from "#src/lib/coverage-improvement.js";
import { ghExec } from "#src/lib/github-transport.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { storedZip } from "#test/helpers/hosted-gate-world.js";

const lcovText = "SF:a.ts\nDA:1,1\nend_of_record\n";
const jobsEndpoint = "repos/o/r/actions/runs/203/jobs?per_page=100";

// W1-T9521 retries merged PRs when a successful run has no live coverage artifact; W1-T18834
// does the same for an artifact containing only the `skipped` marker. Both remedies begin after
// the jobs lookup succeeds. The measured refusals stopped earlier at this endpoint with HTTP
// 502, so neither prior fix could reach its artifact-selection logic. These cases exercise that
// open failure: a transient 502 recovers, while a persistent one still records the refusal.
function readCoverageWithJobsFailure(stderr: string, recover = false) {
  return withGhShim([
    {
      when: "repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100",
      stdout: JSON.stringify([{ number: 13, merged_at: "2026-12-27T12:00:00Z", head: { sha: "abc" } }]),
    },
    {
      when: "repos/o/r/actions/runs?head_sha=abc&status=completed&per_page=100",
      stdout: JSON.stringify({ workflow_runs: [{ id: 203, status: "completed", conclusion: "success" }] }),
    },
    { when: jobsEndpoint, stderr, exit: 1 },
    {
      when: "repos/o/r/actions/runs/203/artifacts?per_page=100",
      stdout: JSON.stringify({ artifacts: [{ id: 103, name: "coverage-merged" }] }),
    },
  ], (shim) => {
    const ledgerPath = join(shim.dir, "ledger.ndjson");
    const zipPath = join(shim.dir, "coverage.zip");
    writeFileSync(zipPath, storedZip({ "lcov.info": lcovText }));
    shim.addRoute({ when: "repos/o/r/actions/artifacts/103/zip", stdoutFile: zipPath });
    const result = fetchMergedCoverageArtifact({
      owner: "o",
      repo: "r",
      ledgerPath,
      ledgerRunId: "coverage-jobs-test",
      ghJson: recover ? (args) => {
        try {
          return JSON.parse(ghExec(args, { encoding: "utf8" }));
        } catch (error) {
          if (args[1] === jobsEndpoint) {
            shim.addRoute({
              when: jobsEndpoint,
              stdout: JSON.stringify({ jobs: [{ name: "coverage-ratchet", status: "completed", conclusion: "success" }] }),
            });
          }
          throw error;
        }
      } : undefined,
    });
    const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return { result, rows, attempts: shim.calls().filter((call) => call === `api ${jobsEndpoint}`).length };
  });
}

test("W1-T20649: coverage_improvement.refused no longer recurs", async () => {
  const { result, rows, attempts } = await readCoverageWithJobsFailure("gh: Server Error (HTTP 502)", true);
  assert.deepEqual(result, { status: "read", lcovText, workflowRunId: 203, headSha: "abc", artifactId: 103, prNumber: 13 });
  assert.equal(attempts, 2);
  assert.deepEqual(rows.map((row) => row.step), ["coverage_improvement.read"]);
});

test("W1-T20649: the symptom is still recorded when its failure occurs", async () => {
  const { result, rows, attempts } = await readCoverageWithJobsFailure("gh: Server Error (HTTP 502)");
  assert.equal(attempts, 2);
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "github_unreadable");
  assert.match(result.detail, /runs\/203\/jobs.*\ngh: Server Error \(HTTP 502\)/);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].step, "coverage_improvement.refused");
  assert.equal(rows[0].reason, result.reason);
  assert.equal(rows[0].detail, result.detail);
  assert.equal(rows[0].run_id, "coverage-jobs-test");
});

test("coverage jobs lookup refuses a forbidden request on the first attempt", async () => {
  const { result, rows, attempts } = await readCoverageWithJobsFailure("gh: Forbidden (HTTP 403)");
  assert.equal(attempts, 1);
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "github_unreadable");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].step, "coverage_improvement.refused");
});
