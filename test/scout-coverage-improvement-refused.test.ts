import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchMergedCoverageArtifact } from "#src/lib/coverage-improvement.js";
import { storedZip } from "#test/helpers/hosted-gate-world.js";

const prs = [
  { number: 3, merged_at: "2026-11-17T03:00:00Z", head: { sha: "sha3" } },
  { number: 2, merged_at: "2026-11-17T02:00:00Z", head: { sha: "sha2" } },
];

function fakeGh(artifactsByRun: Record<number, unknown[]>) {
  return (args: string[]): unknown => {
    const url = args[1]!;
    if (url.includes("/pulls?")) return prs;
    if (url.includes("/actions/runs?head_sha=sha3")) return { workflow_runs: [{ id: 30, status: "completed", conclusion: "success" }] };
    if (url.includes("/actions/runs?head_sha=sha2")) return { workflow_runs: [{ id: 20, status: "completed", conclusion: "success" }] };
    if (url.includes("/jobs")) return { jobs: [{ name: "coverage-ratchet", status: "completed", conclusion: "success" }] };
    const m = /runs\/(\d+)\/artifacts/.exec(url);
    if (m) return { artifacts: artifactsByRun[Number(m[1])] ?? [] };
    throw new Error(`unexpected ${url}`);
  };
}

const lcov = "SF:a.ts\nDA:1,1\nend_of_record\n";

test("W1-T9521: coverage_improvement.refused no longer recurs", () => {
  const rows: Array<Record<string, unknown>> = [];
  const result = fetchMergedCoverageArtifact({
    owner: "o",
    repo: "r",
    ghJson: fakeGh({ 30: [{ id: 1, name: "coverage-merged", expired: true }], 20: [{ id: 7, name: "coverage-merged", expired: false }] }),
    ghBuffer: () => Buffer.from("zip"),
    extractLcovFromZip: () => lcov,
    ledgerPath: "x",
    writeLedgerLine: (_p, line) => rows.push(line as unknown as Record<string, unknown>),
  });
  assert.equal(result.status, "read");
  if (result.status === "read") {
    assert.equal(result.prNumber, 2);
    assert.equal(result.artifactId, 7);
  }
  assert.equal(rows.filter((r) => r.step === "coverage_improvement.refused").length, 0);
});

test("W1-T9521: still refuses by name when no merged run carries the artifact", () => {
  const result = fetchMergedCoverageArtifact({ owner: "o", repo: "r", ghJson: fakeGh({}) });
  assert.equal(result.status, "refused");
  if (result.status === "refused") {
    assert.equal(result.reason, "no_coverage_merged_artifact");
    assert.equal(result.workflowRunId, 30);
  }
});

const skippedZip = storedZip({ skipped: "skipped\n", "provenance.json": "{}" });
const reportZip = storedZip({ "lcov.info": lcov });

/** Merged PRs newest first; PR n has run n*10 whose `coverage-merged` artifact is n*100. */
function read(zips: Record<number, Buffer | Error>) {
  const numbers = Object.keys(zips).map(Number).sort((a, b) => b - a);
  const rows: Array<Record<string, unknown>> = [];
  const result = fetchMergedCoverageArtifact({
    owner: "o",
    repo: "r",
    ghJson: (args) => {
      const url = args[1]!;
      if (url.includes("/pulls?")) {
        return numbers.map((n) => ({ number: n, merged_at: `2026-12-24T0${n}:00:00Z`, head: { sha: `sha${n}` } }));
      }
      const sha = /head_sha=sha(\d+)/.exec(url);
      if (sha) return { workflow_runs: [{ id: Number(sha[1]) * 10, status: "completed", conclusion: "success" }] };
      if (url.includes("/jobs")) return { jobs: [{ name: "coverage-ratchet", status: "completed", conclusion: "success" }] };
      const run = Number(/runs\/(\d+)\/artifacts/.exec(url)![1]);
      return { artifacts: [{ id: run * 10, name: "coverage-merged", expired: false }] };
    },
    ghBuffer: (args) => {
      const zip = zips[Number(/artifacts\/(\d+)\/zip/.exec(args[1]!)![1]) / 100]!;
      if (zip instanceof Error) throw zip;
      return zip;
    },
    ledgerPath: "x",
    writeLedgerLine: (_path, line) => rows.push(line as unknown as Record<string, unknown>),
  });
  return { result, refused: rows.filter((r) => r.step === "coverage_improvement.refused") };
}

test("W1-T18834: coverage_improvement.refused no longer recurs", () => {
  const { result, refused } = read({ 3: skippedZip, 2: skippedZip, 1: reportZip });
  assert.equal(result.status, "read");
  assert.equal(result.status === "read" && result.prNumber, 1);
  assert.equal(result.status === "read" && result.lcovText, lcov);
  assert.equal(refused.length, 0);
});

test("W1-T18834: the symptom is still recorded when its failure occurs", () => {
  const allSkipped = read({ 2: skippedZip, 1: skippedZip });
  assert.equal(allSkipped.refused.length, 1);
  assert.equal(allSkipped.refused[0]!.reason, "download_not_lcov");
  assert.equal(allSkipped.refused[0]!.prNumber, 2);

  // An artifact with neither a report nor the marker is a real fault, not one to step over.
  const broken = read({ 2: storedZip({ "lcov.info": "truncated" }), 1: reportZip });
  assert.equal(broken.refused.length, 1);
  assert.equal(broken.refused[0]!.reason, "download_not_lcov");
  assert.equal(broken.refused[0]!.prNumber, 2);

  const unreadable = read({ 2: skippedZip, 1: new Error("HTTP 503") });
  assert.equal(unreadable.refused.length, 1);
  assert.equal(unreadable.refused[0]!.reason, "artifact_unreadable");
  assert.equal(unreadable.refused[0]!.artifactId, 100);
});
