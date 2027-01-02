import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

function readCoverageWithProductionGh() {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t20739-"));
  const originalPath = process.env.PATH;
  const jobsCountPath = join(dir, "jobs-count");
  const zipPath = join(dir, "coverage.zip");
  const ghPath = join(dir, String.fromCharCode(103, 104));
  writeFileSync(zipPath, storedZip({ "lcov.info": lcovText }));
  writeFileSync(ghPath, `#!/bin/sh
case "$*" in
  *"repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100"*) printf '%s\\n' '[{"number":13,"merged_at":"2026-12-27T12:00:00Z","head":{"sha":"abc"}}]' ;;
  *"repos/o/r/actions/runs?head_sha=abc&status=completed&per_page=100"*) printf '%s\\n' '{"workflow_runs":[{"id":203,"status":"completed","conclusion":"success"}]}' ;;
  *"repos/o/r/actions/runs/203/jobs?per_page=100"*)
    count=0
    if [ -f ${JSON.stringify(jobsCountPath)} ]; then count=$(cat ${JSON.stringify(jobsCountPath)}); fi
    count=$((count + 1))
    printf '%s\\n' "$count" > ${JSON.stringify(jobsCountPath)}
    if [ "$count" -eq 1 ]; then printf '%s\\n' 'gh: Server Error (HTTP 502)' >&2; exit 1; fi
    printf '%s\\n' '{"jobs":[{"name":"coverage-ratchet","status":"completed","conclusion":"success"}]}' ;;
  *"repos/o/r/actions/runs/203/artifacts?per_page=100"*) printf '%s\\n' '{"artifacts":[{"id":103,"name":"coverage-merged"}]}' ;;
  *"repos/o/r/actions/artifacts/103/zip"*) cat ${JSON.stringify(zipPath)} ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${dir}:${originalPath ?? ""}`;
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const result = fetchMergedCoverageArtifact({
      owner: "o",
      repo: "r",
      ledgerPath,
      ledgerRunId: "coverage-production-transport-test",
    });
    const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const jobsCalls = Number(readFileSync(jobsCountPath, "utf8").trim());
    return { result, rows, jobsCalls };
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

type ReadName = "pulls" | "runs" | "jobs" | "artifacts" | "zip";

const recovered = { status: "read", lcovText, workflowRunId: 203, headSha: "abc", artifactId: 103, prNumber: 13 };

// The `failing` read throws what `ghExec` throws, `stderr` attached, for its first `times` calls.
// The zip read carries a Buffer there, as the transport's encoding-less call does.
function readCoverageWithFailure(failing: ReadName, stderr: string, times = 1) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t20779-"));
  let attempts = 0;
  const answer = <T>(name: ReadName, args: string[], body: T): T => {
    if (name !== failing || ++attempts > times) return body;
    const line = `${stderr}\n`;
    throw Object.assign(new Error(`Command failed: gh ${args.join(" ")}\n${line}`), { stderr: name === "zip" ? Buffer.from(line) : line });
  };
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const result = fetchMergedCoverageArtifact({
      owner: "o",
      repo: "r",
      ledgerPath,
      ghJson: (args) => {
        const path = args[1]!;
        if (path.includes("/pulls?")) return answer("pulls", args, [{ number: 13, merged_at: "2026-12-27T12:00:00Z", head: { sha: "abc" } }]);
        if (path.includes("/jobs?")) return answer("jobs", args, { jobs: [{ name: "coverage-ratchet", status: "completed", conclusion: "success" }] });
        if (path.includes("/artifacts?")) return answer("artifacts", args, { artifacts: [{ id: 103, name: "coverage-merged" }] });
        return answer("runs", args, { workflow_runs: [{ id: 203, status: "completed", conclusion: "success" }] });
      },
      ghBuffer: (args) => answer("zip", args, storedZip({ "lcov.info": lcovText })),
    });
    const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return { result, rows, attempts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T20649: coverage_improvement.refused no longer recurs", { concurrency: false }, async () => {
  const { result, rows, attempts } = await readCoverageWithJobsFailure("gh: Server Error (HTTP 502)", true);
  assert.deepEqual(result, { status: "read", lcovText, workflowRunId: 203, headSha: "abc", artifactId: 103, prNumber: 13 });
  assert.equal(attempts, 2);
  assert.deepEqual(rows.map((row) => row.step), ["coverage_improvement.read"]);
});

test("W1-T20649: the symptom is still recorded when its failure occurs", { concurrency: false }, async () => {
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

test("coverage jobs lookup refuses a forbidden request on the first attempt", { concurrency: false }, async () => {
  const { result, rows, attempts } = await readCoverageWithJobsFailure("gh: Forbidden (HTTP 403)");
  assert.equal(attempts, 1);
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "github_unreadable");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].step, "coverage_improvement.refused");
});

test("W1-T20813 criterion 1: a transient jobs 502 recovers through the production gh transport", { concurrency: false }, () => {
  const { result, jobsCalls } = readCoverageWithProductionGh();
  assert.deepEqual(result, recovered);
  assert.equal(jobsCalls, 2);
});

test("W1-T20813 criterion 2: a recovered production read records only the read row", { concurrency: false }, () => {
  const { rows } = readCoverageWithProductionGh();
  assert.deepEqual(rows.map((row) => row.step), ["coverage_improvement.read"]);
});

test("W1-T20779 criterion 1: a transient 503 on the workflow-runs read recovers on one retry", () => {
  const { result, attempts } = readCoverageWithFailure("runs", "gh: Server Error (HTTP 503)");
  assert.deepEqual(result, recovered);
  assert.equal(attempts, 2);
});

test("W1-T20779 criterion 2: a transient 504 on the artifact-list read recovers on one retry", () => {
  const { result, attempts } = readCoverageWithFailure("artifacts", "gh: Server Error (HTTP 504)");
  assert.deepEqual(result, recovered);
  assert.equal(attempts, 2);
});

test("W1-T20779 criterion 3: a transient 502 on the artifact download recovers on one retry", () => {
  const { result, attempts } = readCoverageWithFailure("zip", "gh: Server Error (HTTP 502)");
  assert.deepEqual(result, recovered);
  assert.equal(attempts, 2);
});

test("W1-T20779 criterion 4: a persisting 503 on the jobs read is attempted exactly twice", () => {
  const { result, attempts } = readCoverageWithFailure("jobs", "gh: Server Error (HTTP 503)", 99);
  assert.equal(attempts, 2);
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "github_unreadable");
});

test("W1-T20779 criterion 5: a 403 on the workflow-runs read is attempted once and refuses", () => {
  for (const read of ["pulls", "runs", "jobs", "artifacts", "zip"] as const) {
    const { result, attempts } = readCoverageWithFailure(read, "gh: Forbidden (HTTP 403)", 99);
    assert.equal(attempts, 1, read);
    assert.equal(result.status, "refused", read);
  }
  // Control: the same read is repeated for a gateway status, so the single 403 attempt is a choice.
  assert.equal(readCoverageWithFailure("runs", "gh: Server Error (HTTP 503)", 99).attempts, 2);
});

test("W1-T20779 criterion 6: a 504 that persists past its retry writes one refusal row carrying its detail", () => {
  const { result, rows, attempts } = readCoverageWithFailure("artifacts", "gh: Server Error (HTTP 504)", 99);
  assert.equal(attempts, 2);
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "artifact_unreadable");
  assert.match(result.detail, /runs\/203\/artifacts.*\ngh: Server Error \(HTTP 504\)/);
  assert.deepEqual(rows.map((row) => [row.step, row.reason, row.detail]), [["coverage_improvement.refused", result.reason, result.detail]]);
});

test("W1-T20779 criterion 7: a jobs read recovered by its retry writes only the read row", () => {
  const { rows, attempts } = readCoverageWithFailure("jobs", "gh: Server Error (HTTP 503)");
  assert.equal(attempts, 2);
  assert.deepEqual(rows.map((row) => row.step), ["coverage_improvement.read"]);
});

test("a transient gateway failure on the merged PR list recovers on one retry", () => {
  const { result, attempts } = readCoverageWithFailure("pulls", "gh: Server Error (HTTP 503)");
  assert.deepEqual(result, recovered);
  assert.equal(attempts, 2);
});
