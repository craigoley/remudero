import assert from "node:assert/strict";
import { test } from "node:test";
import * as friction from "#src/lib/ci-friction-gardener.js";
import { ciFrictionShadowPass } from "#src/lib/garden-registry.js";
import { measureGateFireRates } from "#src/lib/gate-fire-rate.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const prices = () => friction.priceCiFrictionCauses([
  { pr: 1, cause: { kind: "check", name: "test:test/gates/source-size-ratchet.test.ts" }, minutes: 8.3 },
  { pr: 2, cause: { kind: "check", name: "test:test/gates/comment-load-ratchet.test.ts:flaky" }, minutes: 7.2 },
  { pr: 3, cause: { kind: "check", name: "test:test/docs-index-census-ratchet.test.ts" }, minutes: 2.1 },
  { pr: 4, cause: { kind: "check", name: "test:test/command-registry-census.test.ts" }, minutes: 3.4 },
  { pr: 5, cause: { kind: "check", name: "Analyze" }, minutes: 9 },
]);

test("ciFrictionClassSplit names the dominant class and its minute share", () => {
  const priced = prices();
  const before = structuredClone(priced);
  const split = friction.ciFrictionClassSplit(priced);
  assert.deepEqual(split.perClassMinutes, { "docs-index": 2.1, ratchet: 15.5, census: 3.4, other: 9 });
  assert.equal(split.totalMinutes, 30);
  assert.equal(split.dominantClass, "ratchet");
  assert.equal(split.dominantShare, 15.5 / 30);
  assert.deepEqual(priced, before);

  const other = friction.ciFrictionClassSplit(friction.priceCiFrictionCauses([
    { pr: 1, cause: { kind: "check", name: "Analyze" }, minutes: 30 },
    { pr: 2, cause: { kind: "check", name: "test:test/gates/source-size-ratchet.test.ts" }, minutes: 2 },
  ]));
  assert.equal(other.dominantClass, "other");
  assert.equal(other.dominantShare, 30 / 32);
});

test("ciFrictionClassSplit per-class minutes sum to the input total", () => {
  const priced = prices();
  const split = friction.ciFrictionClassSplit(priced);
  const inputTotal = priced.reduce((sum, price) => sum + price.minutes, 0);
  const classTotal = Object.values(split.perClassMinutes).reduce((sum, minutes) => sum + minutes, 0);
  assert.ok(Math.abs(classTotal - inputTotal) <= 1e-9);
  assert.equal(split.totalMinutes, inputTotal);
});

test("ciFrictionClassSplit names no dominant class at zero total", () => {
  for (const priced of [[], friction.priceCiFrictionCauses([
    { pr: 1, cause: { kind: "check", name: "test:test/gates/source-size-ratchet.test.ts" }, minutes: 0 },
    { pr: 2, cause: { kind: "check", name: "Analyze" }, minutes: 0 },
  ])]) {
    const split = friction.ciFrictionClassSplit(priced);
    assert.deepEqual(split.perClassMinutes, { "docs-index": 0, ratchet: 0, census: 0, other: 0 });
    assert.equal(split.totalMinutes, 0);
    assert.equal(split.dominantClass, undefined);
    assert.equal(split.dominantShare, 0);
  }
});

const at = "2026-12-28T10:00:00.000Z";
const now = Date.parse(at);
const prUrl = "https://github.com/acme/repo/pull/42";
const head = "ab".repeat(20);

test("W1-T18879 criterion 1: a priced cause names the PRs, head SHAs and job ids its minutes came from", () => {
  const records: LedgerRecord[] = Array.from({ length: 12 }, (_, i) => {
    const pr = i + 1;
    return { step: "fix.dispatch", run_id: `DAEMON-${pr}`, mode: "reviewer-unmet", round: "resume",
      pr_url: `https://github.com/acme/repo/pull/${pr}`, head_sha: pr.toString(16).padStart(40, "0"),
      ts: new Date(now + i * 60_000).toISOString(), elapsed_ms: 60_000,
      ci_failures: [1000 + pr, 2000 + pr].map(job => friction.ciFailureLedgerEntry({ name: "ci", logTail: "", jobId: String(job) })) };
  });
  records.push({ ...records[0]!, ts: new Date(now + 20 * 60_000).toISOString() });
  const rounds = friction.ciFrictionRoundsFromLedger(records.reverse());
  const before = rounds.map(round => [round.pr, round.at, round.headSha, round.auditPrUrl, round.jobIds?.slice()]);
  const [price] = friction.priceCiFrictionCauses(rounds);
  assert.ok(price);
  assert.equal(friction.CI_FRICTION_SOURCES_CAP, 10);
  assert.equal(price.sources_total, 12);
  assert.deepEqual(price.sources, [1, 12, 11, 10, 9, 8, 7, 6, 5, 4].map(pr => ({
    pr, pr_url: `https://github.com/acme/repo/pull/${pr}`, head_sha: pr.toString(16).padStart(40, "0"),
    job_ids: [String(1000 + pr), String(2000 + pr)],
  })));
  assert.deepEqual(rounds.map(round => [round.pr, round.at, round.headSha, round.auditPrUrl, round.jobIds]), before);
  assert.deepEqual([price.minutes, price.rounds, price.prs], [13, 13, 12], "deduplicating sources never deduplicates priced rounds");

  const dispatch = records.find(record => record.pr_url === "https://github.com/acme/repo/pull/2")!;
  const [distinct] = friction.priceCiFrictionCauses(friction.ciFrictionRoundsFromLedger([
    dispatch,
    { ...dispatch, head_sha: head, ts: new Date(now + 60_000).toISOString() },
    { ...dispatch, head_sha: head, ts: new Date(now + 120_000).toISOString(),
      ci_failures: [friction.ciFailureLedgerEntry({ name: "ci", logTail: "", jobId: "3000" })] },
  ]));
  assert.equal(distinct?.sources_total, 3, "different heads and jobs on the same PR remain distinct sources");
});

test("W1-T18879 criterion 2: gate-measured minutes are reported as unattributed", () => {
  const report = measureGateFireRates({ prs: [{ number: 42, commits: [{ sha: head, rollup: [
    { name: "coverage-shard (1/8)", conclusion: "FAILURE", startedAt: at, completedAt: new Date(now + 8 * 60_000).toISOString() },
    { name: "coverage-shard (2/8)", conclusion: "FAILURE", startedAt: at, completedAt: new Date(now + 4 * 60_000).toISOString() },
    { name: "ci", conclusion: "SUCCESS", startedAt: at, completedAt: new Date(now + 20 * 60_000).toISOString() },
  ] }] }] });
  const [gate] = friction.priceCiFrictionCauses([], report, now);
  assert.ok(gate);
  assert.deepEqual([gate.minutes, gate.rounds, gate.prs], [12, 2, 2]);
  assert.equal(gate.unattributed_minutes, 12);
  assert.deepEqual(gate.sources, []);
  assert.equal(gate.sources_total, 0);
  assert.equal(gate.unidentified_rounds, 0, "an aggregate gate run is not an unidentified repair round");

  const [mixed] = friction.priceCiFrictionCauses([
    { pr: 7, cause: gate.cause, minutes: 50, jobIds: ["1234"], at },
    { pr: 8, cause: gate.cause, minutes: 2, pricing: "median-proxy", at },
  ], report, now);
  assert.ok(mixed);
  assert.deepEqual([mixed.minutes, mixed.rounds, mixed.prs], [14, 3, 3]);
  assert.equal(mixed.unattributed_minutes, 12, "rounds never claim the gate window's unnamed timings");
  assert.equal(mixed.sources_total, 2);
  assert.equal(mixed.unidentified_rounds, 1);
  assert.deepEqual(friction.priceCiFrictionCauses([], { ...report, status: "partial" }, now), []);
});

test("W1-T18879 criterion 3: a round with no job id is counted as unidentified", () => {
  const rounds = friction.ciFrictionRoundsFromLedger([
    { step: "pr.opened", run_id: "legacy", pr_url: prUrl, ts: at },
    { step: "fix.dispatch", run_id: "legacy", mode: "reviewer-unmet", round: 1, ts: at, elapsed_ms: 60_000 },
    { step: "fix.dispatch", run_id: "legacy", mode: "reviewer-unmet", round: 2, ts: at, elapsed_ms: 60_000,
      head_sha: head, ci_failures: [friction.ciFailureLedgerEntry({ name: "ci", logTail: "", jobId: "1001" })] },
  ]);
  const cause = rounds[0]!.cause;
  const [price] = friction.priceCiFrictionCauses([...rounds,
    { pr: 99, cause, minutes: 2 },
    { pr: 100, cause, minutes: 3, jobIds: [] },
  ]);
  assert.ok(price);
  assert.equal(price.unidentified_rounds, 3);
  assert.equal(price.sources_total, 4);
  assert.deepEqual(price.sources, [
    { pr: 42, pr_url: prUrl },
    { pr: 42, pr_url: prUrl, head_sha: head, job_ids: ["1001"] },
    { pr: 99 },
    { pr: 100 },
  ]);
  assert.equal(price.unattributed_minutes, 0, "a round still names its minutes when its job id is missing");
});

test("W1-T18879 criterion 4: priced minutes, rounds and prs are unchanged", () => {
  const rounds: friction.CiFrictionRound[] = [
    { pr: 1, cause: { kind: "check", name: "ci" }, minutes: 4, at: new Date(now - friction.CI_FRICTION_HALF_LIFE_MS).toISOString() },
    { pr: 1, cause: { kind: "check", name: "ci" }, minutes: 1.25 },
    { pr: 2, cause: { kind: "conflict", name: "merge-conflict" }, minutes: 2.15, at },
    { pr: 3, cause: { kind: "check", name: "coverage-shard" }, minutes: 100, at },
    { pr: 4, cause: { kind: "check", name: "coverage-shard" }, minutes: 4, pricing: "median-proxy",
      at: new Date(now - friction.CI_FRICTION_HALF_LIFE_MS).toISOString() },
  ];
  const report = { status: "measured" as const, prsScanned: 2, neverFired: [], alwaysFired: [], gates: [
    { gate: "coverage-shard (1/8)", prs: 2, runs: 3, redRuns: 2, refusals: 1, repaired: 1, overridden: 0, minutes: 50, redMinutes: 6, redPrs: 2 },
    { gate: "coverage-shard (2/8)", prs: 2, runs: 3, redRuns: 1, refusals: 1, repaired: 1, overridden: 0, minutes: 50, redMinutes: 2, redPrs: 1 },
  ] };
  const original = structuredClone(rounds);
  const expected = [
    { cause: rounds[3]!.cause, minutes: 10, rounds: 4, prs: 4 },
    { cause: rounds[0]!.cause, minutes: 3.3, rounds: 2, prs: 1 },
    { cause: rounds[2]!.cause, minutes: 2.2, rounds: 1, prs: 1 },
  ];
  const priced = friction.priceCiFrictionCauses(rounds, report, now);
  assert.deepEqual(priced.map(({ cause, minutes, rounds, prs }) => ({ cause, minutes, rounds, prs })), expected);
  assert.deepEqual(priced.map(price => price.sources_total), [2, 1, 1]);
  assert.deepEqual(rounds, original);
  assert.deepEqual(friction.priceCiFrictionCauses([], report, now).map(({ minutes, rounds, prs }) => [minutes, rounds, prs]), [[8, 3, 3]]);
});

test("W1-T18879 criterion 5: the scorecard row keeps its existing top-level keys", async (t) => {
  t.mock.method(Date, "now", () => now);
  const ledger = writeLedger([
    { step: "pr.opened", run_id: "scorecard", pr_url: prUrl, ts: at },
    { step: "fix.dispatch", run_id: "scorecard", mode: "reviewer-unmet", round: 1, head_sha: head, ts: at, elapsed_ms: 120_000,
      ci_failures: [friction.ciFailureLedgerEntry({ name: "ci", logTail: "", jobId: "1234" })] },
  ], { scope: t });
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  await ciFrictionShadowPass(ledger.dir, ledger.dir, "acme/repo", (step, fields = {}) => {
    events.push({ step, fields: JSON.parse(JSON.stringify(fields)) });
  }, () => "")();
  assert.equal(events.length, 1);
  const row = events[0]!;
  assert.equal(row.step, "ci-friction.scorecard");
  assert.deepEqual(Object.keys(row.fields).sort(), ["causes", "mode", "priced", "priced_minutes", "repository", "total_minutes"]);
  assert.deepEqual([row.fields.repository, row.fields.mode, row.fields.causes, row.fields.total_minutes], ["acme/repo", "shadow", 1, 2]);
  const [priced] = row.fields.priced as Array<Record<string, unknown>>;
  assert.deepEqual(priced?.sources, [{ pr: 42, pr_url: prUrl, head_sha: head, job_ids: ["1234"] }]);
  assert.deepEqual([priced?.sources_total, priced?.unidentified_rounds, priced?.unattributed_minutes], [1, 0, 0]);
});
