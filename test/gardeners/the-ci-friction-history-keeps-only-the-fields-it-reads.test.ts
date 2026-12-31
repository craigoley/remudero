import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";

import {
  ciFrictionCostReading, ciFrictionLadder, ciFrictionPaybackMinutes, ciFrictionRemedyCostFloor,
  ciFrictionRotationDigests, ciFrictionRoundRow, ciFrictionRoundsFromLedger, escalatedCiFrictionOrigins,
  headPrIndex, landedCiFrictionOrigins, priceCiFrictionCauses, readCiFrictionLedgerRecords,
  releaseCiFrictionEscalations, runPrIndex, runPrUrlIndex,
} from "#src/lib/ci-friction-gardener.js";
import { ledgerRotationDigests, ledgerRotationEntries, readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const HEAD = "a".repeat(40);
const URL = "https://github.com/o/r/pull/42";
const UNREAD = "a long pass detail ".repeat(200);
type Row = Record<string, unknown>;
const row = (step: string, minutesAgo: number, fields: Row = {}): Row =>
  ({ step, ts: new Date(NOW - minutesAgo * 60_000).toISOString(), run_id: "DAEMON-pass", ...fields });

test("W1-T19686: a kept sweep row holds only what is read, and one that says nothing new is not kept", (t) => {
  const first = row("sweep.disposed", 60, { head_sha: HEAD, pr_number: 42, disposition: "wait", reason: UNREAD });
  const listed = row("sweep.disposed", 55, { head_sha: HEAD, pr_number: 42, red_checks: ["ci"], reason: UNREAD });
  const named = row("sweep.disposed", 50, { head_sha: HEAD, pr_number: 42, reason: `blocked —typecheck failed on ${HEAD.slice(0, 7)}`, snapshot_age_ms: 1 });
  const fixture = writeLedger([], { scope: t, rotations: [{ at: "2026-12-28T11:59:00.000Z", gz: true, rows: [
    first, { ...first, ts: row("sweep.disposed", 59).ts }, listed, named,
    row("sweep.disposed", 49, { head_sha: HEAD, pr_number: 42, pr_url: URL }),
    row("sweep.disposed", 48, { head_sha: HEAD, pr_number: 42, pr_url: URL }),
  ] }] });
  const [entry] = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir);
  assert.ok(entry);
  ledgerRotationDigests(fixture.dir, rows => rows, { holder: "ci-friction-steps", reducerVersion: "5" })
    .rotationRecords(entry, () => { throw new Error("the durable hook reads its archive"); });
  let gunzips = 0;
  const fs = { ...realLedgerFs, gunzipSync: (buf: Buffer) => { gunzips++; return realLedgerFs.gunzipSync(buf); } };
  const digests = ciFrictionRotationDigests(fixture.dir, fs);
  const expected = [
    { step: "sweep.disposed", ts: first.ts, run_id: first.run_id, head_sha: HEAD, pr_number: 42 },
    { step: "sweep.disposed", ts: listed.ts, run_id: listed.run_id, head_sha: HEAD, pr_number: 42, red_checks: ["ci"] },
    { step: "sweep.disposed", ts: named.ts, run_id: named.run_id, head_sha: HEAD, pr_number: 42, reason: named.reason },
    { ...row("sweep.disposed", 49), head_sha: HEAD, pr_number: 42, pr_url: URL },
  ];
  assert.deepEqual(digests.steps(entry, () => { throw new Error("digest miss"); }).rows, expected);
  assert.equal(gunzips, 1, "the prior reducer version must be rebuilt");
  assert.deepEqual(readCiFrictionLedgerRecords(fixture.dir), expected);
  const warm = ciFrictionRotationDigests(fixture.dir, fs);
  assert.deepEqual(warm.steps(entry, () => { throw new Error("digest miss"); }).rows, expected);
  assert.equal(gunzips, 1, "a fresh hook reuses the durable reduced rows");
});

const evidence = { revision: "b".repeat(40), fingerprint: "c".repeat(64) };
const origin = "ci-friction:check:ci";
const scorecard = row("ci-friction.scorecard", 1, {
  cost_floor: { minutes: 20, remedies: 5, causes: { "check:ci": 30 } }, pr_url: URL, untracked: "check:ci",
  ownership_reconsiderations: [{ origin, evidence, oldRefusal: "no owner", owner: { files: ["src/lib/ci.ts"], why: ["ci"] }, decision: "draft" }],
  priced: [{ cause: { kind: "check", name: "ci" }, minutes: 30, sources: UNREAD }],
  ladder: UNREAD, coverage_shards: UNREAD, prevention_sources: UNREAD, acting: ["draft"], actions: 1,
});

test("W1-T19686: a kept scorecard holds its cost, its filing and its reconsiderations, not its price list", (t) => {
  const fixture = writeLedger([scorecard], { scope: t, rotations: [{ at: "2026-12-28T11:59:00.000Z", rows: [scorecard] }] });
  const expected = { step: scorecard.step, ts: scorecard.ts, pr_url: URL, untracked: "check:ci",
    cost_floor: scorecard.cost_floor, ownership_reconsiderations: scorecard.ownership_reconsiderations };
  for (let pass = 0; pass < 2; pass++) {
    const records = readCiFrictionLedgerRecords(fixture.dir);
    assert.deepEqual(records, [expected], "archive and live copies have the same reduced identity");
    assert.deepEqual(ciFrictionCostReading(records, "check:ci", NOW), { minutes: 30, floor: 20, remedies: 5, at: scorecard.ts });
    assert.deepEqual(landedCiFrictionOrigins(records), [origin]);
    const [entry] = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir);
    assert.ok(entry);
    assert.deepEqual(ciFrictionRotationDigests(fixture.dir).steps(entry, () => { throw new Error("digest miss"); }).rows, [expected]);
  }
});

test("the CI friction history gives every reader what whole rows give", (t) => {
  const oldRed = row("sweep.disposed", 80, { head_sha: HEAD, pr_number: 42, pr_url: URL, red_checks: ["ci"], reason: UNREAD });
  const newRed = row("sweep.disposed", 70, { head_sha: HEAD, pr_number: 42, red_checks: ["typecheck"], reason: UNREAD });
  const recovered = "d".repeat(40);
  const alternating = "f".repeat(40);
  const refusal = row("fix.commit_refused", 40, { run_id: "run-refused", round: 1, reason: "worker made no change", detail: UNREAD });
  const retries = row("test.flake_retry", 69, { head_sha: HEAD, pr_numbers: [42], retry_outcome: "also_failed", titles: ["failed title"] });
  const tasks = Array.from({ length: 5 }, (_, i) => ({ id: `remedy-${i}`, origin, status: "merged", retired: false,
    files: ["src/lib/ci.ts"], mergedPr: 100 + i, mergedAt: new Date(NOW - 30 * 60_000).toISOString() }));
  const whole = [
    oldRed, retries,
    ...["ci", "typecheck", "ci"].map((check, i) => row("sweep.disposed", 85 - i, { head_sha: alternating, pr_number: 46, red_checks: [check] })),
    row("sweep.disposed", 79, { head_sha: HEAD, pr_number: 999, reason: UNREAD }),
    row("pr.opened", 90, { run_id: "run-refused", pr_url: "https://github.com/o/r/pull/43" }),
    row("fix.dispatch", 50, { run_id: "run-refused", round: 1, mode: "merge-conflict", elapsed_ms: 120_000 }), refusal,
    ...tasks.map((task, i) => row("pr.opened", 60, { run_id: `run-${i}`, task_id: task.id, pr_url: `https://github.com/o/r/pull/${task.mergedPr}` })),
    row("ci-friction.remedy_escalated", 35, { origin, why: "no owner", hold_reason: "no-owner", ownership_evidence: { ...evidence, fingerprint: "old" } }),
    scorecard, newRed,
    row("review.posted", 30, { head_sha: recovered, pr_number: 44 }),
    row("fix.dispatch", 20, { head_sha: recovered, mode: "merge-conflict", elapsed_ms: 60_000 }),
    row("fix.dispatch", 10, { head_sha: HEAD, mode: "ci-log", elapsed_ms: 180_000 }),
    row("fix.dispatch", 9, { head_sha: alternating, mode: "ci-log", elapsed_ms: 60_000 }),
    row("sweep.disposed", 9, { head_sha: "e".repeat(40), pr_number: 45, reason: `blocked —ci-gate failed on ${"e".repeat(7)}` }),
    row("fix.dispatch", 8, { head_sha: "e".repeat(40), mode: "ci-log", elapsed_ms: 60_000 }),
    row("gate.fire_rate", 5, { gate: "ci", measured_at: new Date(NOW).toISOString(), window_days: 7, red_minutes: 10, red_runs: 1 }),
    row("ci-friction.remedy_below_ladder", 4, { cause: "check:other", origins: ["ci-friction:check:other"] }),
    row("ci-friction.remedy_in_ladder", 3, { cause: "check:other" }),
    row("ci-friction.remedy_released", 2, { cause: "check:other", origins: ["ci-friction:check:other"] }),
    row("ci-friction.own_red_dropped", 1, { cause: "check:other", prs: [55] }),
    row("fix.base_refreshed", 1, { run_id: "run-refused", matching_base_files: ["src/lib/ci.ts"] }),
  ];
  const fixture = writeLedger([oldRed, scorecard, ...whole.slice(whole.indexOf(newRed) + 1)], { scope: t, rotations: [
    { at: "2026-12-28T11:00:00.000Z", gz: true, rows: whole.slice(0, whole.indexOf(newRed)) },
    { at: "2026-12-28T11:40:00.000Z", rows: [newRed] },
  ] });
  const reference = readLedgerUnionRecordsSync(fixture.dir).rows as LedgerRecord[];
  const inspect = (records: LedgerRecord[]) => {
    const rounds = ciFrictionRoundsFromLedger(records);
    const priced = priceCiFrictionCauses(rounds, undefined, NOW);
    const log: Row[] = [];
    return {
      rounds, priced, payback: ciFrictionPaybackMinutes(rounds, undefined, NOW, records),
      cost: ciFrictionCostReading(records, "check:ci", NOW), floor: ciFrictionRemedyCostFloor(records, tasks),
      landed: landedCiFrictionOrigins(records), escalated: escalatedCiFrictionOrigins(records),
      heads: headPrIndex(records), runs: runPrIndex(records), urls: runPrUrlIndex(records),
      release: releaseCiFrictionEscalations({ records, priced, nowMs: NOW, log: (step, fields) => log.push({ step, ...fields }) }), log,
      ladder: ciFrictionLadder({ priced: [{ cause: { kind: "check", name: "ci" }, minutes: 30, rounds: 1, prs: 1 }],
        rounds, tasks: [], receipts: new Set(), escalated: new Set([origin]), holds: records,
        ownerSearch: { filesContaining: () => [], fileExists: () => true, evidence: () => evidence,
          workflowOwner: () => ({ files: ["src/lib/ci.ts"], why: ["ci"] }) }, nowMs: NOW }),
    };
  };
  const expected = inspect(reference);
  assert.ok(expected.priced.length > 0);
  assert.deepEqual(expected.floor, { minutes: 30, remedies: 5 });
  assert.equal(expected.ladder.next, undefined, "a recorded reconsideration is consumed");
  assert.equal(inspect(reference.filter(record => record.step !== "ci-friction.scorecard")).ladder.next?.decision.kind,
    "draft", "the reconsideration is what prevents a second draft");
  assert.ok(expected.rounds.some(round => round.pr === 42 && round.repairedChecks?.includes("typecheck")));
  assert.ok(expected.rounds.some(round => round.pr === 44));
  assert.ok(expected.rounds.some(round => round.pr === 46 && round.repairedChecks?.includes("ci")));
  for (let pass = 0; pass < 2; pass++) {
    const records = readCiFrictionLedgerRecords(fixture.dir);
    assert.equal(records.filter(record => record.step === "ci-friction.scorecard").length, 1, "live replay is removed after projection");
    assert.ok(records.filter(record => record.step === "sweep.disposed").every(record => record.reason !== UNREAD));
    assert.deepEqual(inspect(records), expected);
    assert.deepEqual(ciFrictionRoundsFromLedger(readCiFrictionLedgerRecords(fixture.dir, undefined, undefined, ciFrictionRoundRow)), expected.rounds);
    for (const step of ["fix.commit_refused", "test.flake_retry", "gate.fire_rate", "ci-friction.remedy_released", "ci-friction.own_red_dropped"]) {
      assert.deepEqual(records.find(record => record.step === step), reference.find(record => record.step === step));
    }
  }
});
