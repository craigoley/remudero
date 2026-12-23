import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { CI_DEPENDENCY_EVIDENCE_SCHEMA, readCiDependencyEvidence } from "#scripts/lib/ci-dependency-evidence.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Step = { id?: string; name?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown> };
type Job = { needs?: string | string[]; if?: string; outputs?: Record<string, string>; env?: Record<string, string>;
  permissions?: Record<string, string>; steps?: Step[] };
const jobs = (parse(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs;
const needsOf = (id: string): string[] => [jobs[id]!.needs ?? []].flat();

/** Every job that must end before `id` can start. */
function upstream(id: string): Set<string> {
  const seen = new Set<string>();
  const queue = needsOf(id);
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (!seen.has(next)) { seen.add(next); queue.push(...needsOf(next)); }
  }
  return seen;
}

test("W1-T18369: the test shards wait only for the short job that observes their dependencies", () => {
  assert.deepEqual([...upstream("ci")], ["squash-trailer-gate"]);
  assert.ok(!upstream("ci").has("commitlint"), "the light gates take ten minutes; no test shard waits for them");
  assert.ok(upstream("ci-required").has("commitlint"), "positive control: the walk does see a wait on the light gates");
});

test("W1-T18369: the merge still waits for the light gates and for every test shard", () => {
  assert.deepEqual(needsOf("ci-required"), ["ci", "commitlint"]);
  assert.equal(jobs["ci-required"]!.if, "${{ always() }}");
  for (const id of ["ci-required", "commitlint", "squash-trailer-gate"]) {
    assert.ok(upstream("ci-gate").has(id), `the merge gate must wait for ${id}`);
  }
});

test("W1-T18369: the short job observes with protected-base code before it installs the candidate", () => {
  const job = jobs["squash-trailer-gate"]!, steps = job.steps!;
  const at = (match: (step: Step) => boolean) => steps.findIndex(match);
  const observe = at(step => step.id === "dependency-evidence");
  const share = at(step => (step.uses ?? "").startsWith("actions/upload-artifact@"));
  const install = at(step => step.run === "npm ci");
  assert.ok(observe >= 0 && observe < share && share < install, `observe ${observe}, share ${share}, install ${install}`);
  assert.equal(steps[observe]!.if, undefined, "a merge group needs the observation as well");
  assert.equal(job.if, "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
  assert.equal(job.permissions!["pull-requests"], "read");
  for (const step of steps.slice(install)) assert.equal(step.if, "github.event_name == 'pull_request'", step.name);
  const lightGates = jobs.commitlint!.steps!.find(step => step.id === "dependency-evidence")!;
  assert.equal(steps[observe]!.run, lightGates.run, "one producer script, run by both jobs");
  assert.match(lightGates.run!, /producerJob: process\.env\.GITHUB_JOB/);
});

test("W1-T18369: the shards read the observation of the job they wait for, and only that job shares it", () => {
  const env = jobs.ci!.env!;
  assert.equal(env.RMD_CI_DEPENDENCY_PRODUCER_JOB, "squash-trailer-gate");
  assert.equal(env.RMD_CI_DEPENDENCY_DIGEST, "${{ needs.squash-trailer-gate.outputs.dependency_digest }}");
  assert.equal(env.RMD_CI_DEPENDENCY_PRODUCER_SHA, "${{ needs.squash-trailer-gate.outputs.dependency_producer_sha }}");
  assert.deepEqual(jobs["squash-trailer-gate"]!.outputs, {
    dependency_digest: "${{ steps.dependency-evidence.outputs.digest }}",
    dependency_producer_sha: "${{ steps.dependency-evidence.outputs.producer_sha }}",
  });
  const sharers = Object.entries(jobs).filter(([, job]) => (job.steps ?? []).some(step =>
    (step.uses ?? "").startsWith("actions/upload-artifact@") && String(step.with?.name).startsWith("ci-dependency-evidence-")));
  assert.deepEqual(sharers.map(([id]) => id), ["squash-trailer-gate"], "two uploads of one artifact name would fail the run");
});

test("W1-T18369: an observation is accepted only from the producer job its reader names", t => {
  const root = ownedFixtureDir(t, "early-shard-evidence").dir;
  const runnerTemp = join(root, "runner"), checkout = join(root, "checkout");
  mkdirSync(runnerTemp); mkdirSync(checkout);
  const read = (written: string, expected: string) => {
    const path = join(runnerTemp, `${written}-${expected}.json`);
    const identity = { repository: "fixture-owner/remudero", head: "a".repeat(40), base: "b".repeat(40),
      producerSha: "c".repeat(40), runId: "123", attempt: "1" };
    const bytes = Buffer.from(JSON.stringify({ schema: CI_DEPENDENCY_EVIDENCE_SCHEMA, complete: true, ...identity,
      producerJob: written, observedAtMs: 1000, taskIds: [], credits: {}, overrides: [] }));
    writeFileSync(path, bytes, { mode: 0o400 });
    return readCiDependencyEvidence(path, { actions: true, ...identity, producerJob: expected,
      digest: createHash("sha256").update(bytes).digest("hex"), nowMs: 2000, maxAgeMs: 5000, runnerTemp, checkout }).state;
  };
  assert.equal(read("squash-trailer-gate", "squash-trailer-gate"), "ready");
  assert.equal(read("commitlint", "commitlint"), "ready");
  assert.equal(read("commitlint", "squash-trailer-gate"), "unknown");
  assert.equal(read("squash-trailer-gate", "commitlint"), "unknown");
  assert.equal(read("claims", "claims"), "unknown", "no other job may produce evidence");
});
