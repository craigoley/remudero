/**
 * A build whose check fails before its pull request opens goes back to its worker for one more model round. The
 * ci-friction gardener prices that round by the step that failed, drafts a remedy against the code that hands the
 * failure back, and measures the remedy against the other pre-open rounds only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ciFrictionLadder, ciFrictionRecordVerdict, ciFrictionRoundRow, ciFrictionRoundsFromLedger, ciFrictionShardStem, ciFrictionShardYaml, landedCiFrictionOrigins, readCiFrictionLedgerRecords, remedyRoundsOf,
  priceCiFrictionCauses,
} from "#src/lib/ci-friction-gardener.js";
import { ciFrictionRemedyEffect, locateCiFrictionOwner, type OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-20T18:00:00.000Z");
const at = (time: string) => `2026-12-20T${time}:00.000Z`;
const GATE = "implement.preopen_gate", REPAIR = "implement.preopen_continued";
const opened = (run: string, pr: number, time: string): Row => ({ step: "pr.opened", run_id: run, pr_url: `https://github.com/a/b/pull/${pr}`, ts: at(time) });
const OWNED: OwnerSearch = { filesContaining: () => [{ file: "scripts/another-checker.mjs", hits: 40 }], fileExists: () => true };

/** One build that failed three kinds of step, was repaired and checked again, then had a self-check round and a fix round. */
const REPAIRED: Row[] = [
  { step: GATE, run_id: "run-a", result: "fail", failed: ["census-precheck:counts", "older-test: test/a.test.ts", "older-test: test/b.test.ts", "filed-proof: `grep: x in y` matches nothing"],
    failed_detail: { "census-precheck:counts": "this branch grows 2 counts" }, ts: at("12:00") },
  { step: REPAIR, run_id: "run-a", ts: at("12:20") },
  { step: GATE, run_id: "run-a", after_repair: true, result: "pass", failed: [], ts: at("12:30") },
  { step: REPAIR, run_id: "run-a", continued_by: "self_check", ts: at("12:50") },
  opened("run-a", 7, "13:00"),
  { step: "fix.dispatch", run_id: "run-a", mode: "merge-conflict", round: 1, ts: at("13:25") },
];

test("a check that fails before the pull request opens is priced by the step that failed", (t) => {
  const { dir } = writeLedger([
    ...REPAIRED,
    // Passed at once, so nothing was spent; the self-check round is no repair of a failed check.
    { step: GATE, run_id: "run-b", result: "pass", failed: [], ts: at("12:00") },
    { step: REPAIR, run_id: "run-b", continued_by: "self_check", ts: at("12:09") },
    opened("run-b", 8, "12:10"),
    // Failed and repaired, but never opened a pull request.
    { step: GATE, run_id: "run-c", result: "fail", failed: ["typecheck"], ts: at("12:00") },
    { step: GATE, run_id: "run-c", after_repair: true, result: "fail", failed: ["typecheck"], ts: at("12:10") },
    // Repaired, then handed off before the second check.
    { step: GATE, run_id: "run-d", result: "fail", failed: ["typecheck"], ts: at("12:00") },
    { step: REPAIR, run_id: "run-d", ts: at("12:06") },
    opened("run-d", 9, "14:00"),
    // Only broke an older test; and a failure nothing followed.
    { step: GATE, run_id: "run-e", result: "fail", failed: ["older-test: test/a.test.ts"], ts: at("12:00") },
    { step: REPAIR, run_id: "run-e", ts: at("12:06") },
    opened("run-e", 10, "14:00"),
    { step: GATE, run_id: "run-f", result: "fail", failed: ["typecheck"], ts: at("12:00") },
    opened("run-f", 11, "14:00"),
  ], { scope: t, rotations: [{ at: "2026-12-20T10:00:00.000Z", rows: [] }] });
  const records = readCiFrictionLedgerRecords(dir);
  const rounds = ciFrictionRoundsFromLedger(records);
  assert.deepEqual(rounds.map((r) => [r.pr, `${r.cause.kind}:${r.cause.name}`, r.minutes, r.at]), [
    [7, "conflict:merge-conflict", 25, at("13:25")],
    [7, "preopen:census-precheck-counts", 10, at("12:30")],
    [7, "preopen:filed-proof", 10, at("12:30")],
    [9, "preopen:typecheck", 6, at("12:06")],
  ], "thirty minutes over three kinds of step, of which the broken older tests are the build's own");
  assert.match(rounds[1]!.detail!, /^census-precheck:counts failed before the pull request opened — this branch grows 2 counts$/);
  assert.deepEqual(ciFrictionRoundsFromLedger(records.map(ciFrictionRoundRow)), rounds, "a row cut to the fields the rounds read prices the same");
});

test("the costliest pre-open failure is drafted against the code that hands it back to the worker", () => {
  const rounds = ciFrictionRoundsFromLedger(REPAIRED);
  const { next } = ciFrictionLadder({ priced: priceCiFrictionCauses(rounds.filter((r) => r.cause.kind === "preopen"), undefined, NOW), rounds,
    tasks: [], receipts: new Set(), escalated: new Set(), ownerSearch: OWNED, nowMs: NOW });
  assert.equal(next?.origin, "ci-friction:preopen:census-precheck-counts");
  assert.ok(next?.decision.kind === "draft");
  assert.deepEqual(next.decision.owner.files, ["scripts/census-precheck.mjs", "src/lib/preopen-gate.ts"], "the count a worker runs, then the code that hands the failure back");
  const shard = ciFrictionShardYaml({ price: next.price, rung: 1, owner: next.decision.owner, rounds: remedyRoundsOf(rounds) }, "W1-T990001");
  assert.deepEqual(ciFrictionRecordVerdict(shard, `plan/tasks.d/W1-T990001-${ciFrictionShardStem("preopen:census-precheck-counts")}.yaml`), { ok: true, reason: "" });
  assert.match(shard.replace(/\s+/g, " "), /self-healed without spending another model round/);
  assert.match(shard, /still goes back to the worker/);
  assert.match(shard, /this branch grows 2 counts/, "the record carries what the failed step said");
  assert.deepEqual(landedCiFrictionOrigins([{ step: "ci-friction.scorecard", pr_url: "https://github.com/a/b/pull/12", untracked: "preopen:census-precheck-counts" }]),
    ["ci-friction:preopen:census-precheck-counts"], "a landed filing is not drafted again");
  assert.equal(locateCiFrictionOwner("preopen:typecheck", [], { filesContaining: () => [], fileExists: () => false }), undefined, "with that file gone, a person decides");
});

test("a pre-open remedy is measured against pre-open rounds, and a fix remedy against fix rounds", () => {
  const merged = NOW - 2 * 3_600_000;
  const many = (causeKey: string, n: number, time: number) => Array.from({ length: n }, () => ({ pr: 1, causeKey, at: new Date(time).toISOString() }));
  const rounds = [
    ...many("preopen:typecheck", 10, merged - 60_000), ...many("preopen:claims", 10, merged - 60_000), ...many("check:x", 10, merged - 60_000),
    ...many("preopen:claims", 20, merged + 60_000), ...many("check:x", 10, merged + 60_000),
  ];
  const preopen = ciFrictionRemedyEffect(rounds, "preopen:typecheck", merged, NOW);
  assert.deepEqual([preopen.verdict, preopen.before, preopen.after], ["credit", { k: 10, n: 20 }, { k: 0, n: 20 }]);
  assert.match(preopen.reason, /share of pre-open rounds/);
  const fix = ciFrictionRemedyEffect(rounds, "check:x", merged, NOW);
  assert.deepEqual([fix.before, fix.after], [{ k: 10, n: 10 }, { k: 10, n: 10 }], "more pre-open rounds do not dilute a fix cause");
});
