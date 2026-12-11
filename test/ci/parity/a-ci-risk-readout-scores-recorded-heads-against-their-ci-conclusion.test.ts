import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  ciRiskAuc, ciRiskCiReader, ciRiskListedCiReader, ciRiskReadoutCommand, ciRiskMetrics, ciRiskReadingOf, ciRiskReadout, ciRiskReadoutLines, readCiRiskRows,
  type CiRiskCiReading,
} from "#src/lib/ci-risk-readout.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const sha = (n: number) => n.toString(16).padStart(40, "0");
const scored = (n: number, score: number, ts = "2026-12-05T00:00:00Z") =>
  ({ step: "ci_risk.scored", ts, outcome: "scored", pr_url: `u/${n}`, head_sha: sha(n), model: "m1", score });
const readerOf = (readings: Map<string, CiRiskCiReading | "throw">) => async (head: string) => {
  const reading = readings.get(head);
  if (reading === undefined || reading === "throw") throw new Error(`no CI read for ${head}`);
  return reading;
};

test("W1-T16040 criterion 1: the readout joins each scored head to its first completed CI conclusion and counts the rest apart", async (t) => {
  // The first run that passed or failed decides; later runs never relabel a head.
  assert.deepEqual(ciRiskReadingOf([
    { status: "completed", conclusion: "success", created_at: "2026-12-05T02:00:00Z" },
    { status: "completed", conclusion: "cancelled", created_at: "2026-12-05T00:00:00Z" },
    { status: "completed", conclusion: "failure", created_at: "2026-12-05T01:00:00Z" },
  ]), { state: "failed", conclusion: "failure" });
  assert.deepEqual(ciRiskReadingOf([{ status: "in_progress", conclusion: null, created_at: "2026-12-05T00:00:00Z" }]), { state: "running" });
  assert.deepEqual(ciRiskReadingOf([{ status: "completed", conclusion: "cancelled" }]), { state: "none" });
  // As in the fitting set, only a run that passed or failed labels a head: a timed-out run is passed over.
  assert.deepEqual(ciRiskReadingOf([{ status: "completed", conclusion: "timed_out", created_at: "2026-12-05T00:00:00Z" },
    { status: "completed", conclusion: "success", created_at: "2026-12-05T01:00:00Z" }]), { state: "passed" });
  assert.deepEqual(ciRiskReadingOf([
    { status: "completed", conclusion: "failure", created_at: "2026-12-05T00:00:00Z", run_attempt: 2 },
    { status: "completed", conclusion: "success", created_at: "2026-12-05T00:00:00Z", run_attempt: 1 },
  ]), { state: "passed" });

  // The GitHub reader pages ten runs at a time on the ci.yml workflow of exactly that head.
  const asked: string[] = [];
  const pages = [Array.from({ length: 10 }, (_, i) => ({ status: "completed", conclusion: "cancelled", created_at: `2026-12-05T00:0${i}:00Z` })),
    [{ status: "completed", conclusion: "success", created_at: "2026-12-05T01:00:00Z" }]];
  const reader = ciRiskCiReader("o", "r", async (args) => {
    asked.push(args[1]!);
    return { total_count: 11, workflow_runs: pages[asked.length - 1] };
  });
  assert.deepEqual(await reader(sha(9)), { state: "passed" });
  assert.deepEqual(asked, [1, 2].map((page) => `repos/o/r/actions/workflows/ci.yml/runs?head_sha=${sha(9)}&per_page=10&page=${page}`));
  await assert.rejects(ciRiskCiReader("o", "r", async () => null)(sha(9)), /no CI run list/);

  // Newest scored row per head; unreadable-only, running, no-run and unreadable-CI heads never get a label.
  const rows = [scored(1, 0.1, "2026-12-05T00:00:00Z"), scored(1, 0.9, "2026-12-05T01:00:00Z"), scored(2, 0.2), scored(3, 0.3),
    scored(4, 0.4), scored(5, 0.5), { step: "ci_risk.scored", outcome: "diff_unreadable", head_sha: sha(6), reason: "x" },
    { step: "ci_risk.scored", outcome: "diff_unreadable", head_sha: sha(2), reason: "x" }, { outcome: "scored" }];
  const seen: string[] = [];
  const readings = new Map<string, CiRiskCiReading | "throw">([[sha(1), { state: "failed", conclusion: "failure" }],
    [sha(2), { state: "passed" }], [sha(3), { state: "running" }], [sha(4), { state: "none" }], [sha(5), "throw"]]);
  const readout = await ciRiskReadout(rows, async (head) => { seen.push(head); return readerOf(readings)(head); });
  assert.deepEqual(readout.counts, { heads: 6, scored: 5, passed: 1, failed: 1, running: 1, noRun: 1, unreadable: 1, unreadErrors: 1 });
  assert.equal(seen.filter((head) => head === sha(1)).length, 1, "one CI read per head");
  assert.equal(readout.status, "insufficient");

  // The ledger read keeps only ci_risk.scored rows, from --since on, across the union.
  const root = ownedFixtureDir(t, "ci-risk-readout").dir;
  writeFileSync(join(root, "ledger.ndjson"), [scored(1, 0.1, "2026-12-01T00:00:00Z"), scored(2, 0.2, "2026-12-06T00:00:00Z"),
    { step: "review.posted", ts: "2026-12-06T00:00:00Z", head_sha: sha(3) }].map((row) => JSON.stringify(row)).join("\n") + "\n");
  assert.deepEqual((await readCiRiskRows(root)).map((row) => row.head_sha), [sha(1), sha(2)]);
  assert.deepEqual((await readCiRiskRows(root, Date.parse("2026-12-04T00:00:00Z"))).map((row) => row.head_sha), [sha(2)]);

  const ledgerBefore = readFileSync(join(root, "ledger.ndjson"), "utf8");
  const printed: string[] = [];
  const ok = await ciRiskReadoutCommand(["--since", "2026-12-04T00:00:00Z"], {
    resolveStateDir: () => root, syntax: "rmd ci-risk-readout", resolveSelf: () => ({ owner: "o", repo: "r" }), readCi: readerOf(new Map([[sha(2), { state: "passed" }]])), out: (line) => printed.push(line),
  });
  assert.equal(ok, 0);
  assert.match(printed[0]!, /1 heads \(1 scored, 0 diff unreadable\); CI passed 1, failed 0/);
  assert.match(printed.at(-1)!, /^insufficient: needs at least 20 failed and 20 passed heads; has 0 failed and 1 passed$/);
  const json: string[] = [];
  assert.equal(await ciRiskReadoutCommand(["--json"], { resolveStateDir: () => root, syntax: "rmd ci-risk-readout", resolveSelf: () => ({ owner: "o", repo: "r" }), readCi: readerOf(new Map()), out: (line) => json.push(line) }), 0);
  assert.equal(JSON.parse(json[0]!).counts.unreadErrors, 2);
  assert.equal(await ciRiskReadoutCommand(["--since", "soon"], { resolveStateDir: () => root, syntax: "rmd ci-risk-readout", resolveSelf: () => ({ owner: "o", repo: "r" }) }), 2);
  assert.equal(await ciRiskReadoutCommand(["--bogus"], { resolveStateDir: () => root, syntax: "rmd ci-risk-readout", resolveSelf: () => ({ owner: "o", repo: "r" }) }), 2);
  assert.equal(readFileSync(join(root, "ledger.ndjson"), "utf8"), ledgerBefore, "the readout writes no ledger row of its own");
  assert.equal(await ciRiskReadoutCommand([], { resolveStateDir: () => undefined, syntax: "rmd ci-risk-readout", resolveSelf: () => ({ owner: "o", repo: "r" }) }), 1);
  // The real GitHub reader is built for the resolved repository; with no scored row it is never called.
  rmSync(join(root, "ledger.ndjson"));
  assert.equal(await ciRiskReadoutCommand([], { resolveStateDir: () => root, syntax: "rmd ci-risk-readout", resolveSelf: () => ({ owner: "o", repo: "r" }), out: () => {} }), 0);
});

test("W1-T16040 criterion 2: the readout reports AUC, top-decile failure rate and Brier, and says insufficient below 20 heads per class", async () => {
  // 30 failed heads score below 70 passed heads: AUC 0; swapping the labels gives 1.
  const rows = Array.from({ length: 100 }, (_, i) => scored(i + 1, (i + 1) / 101));
  const failedBelow = new Map<string, CiRiskCiReading>(rows.map((row, i) =>
    [row.head_sha, i < 30 ? { state: "failed", conclusion: "failure" } : { state: "passed" }]));
  const low = await ciRiskReadout(rows, readerOf(failedBelow));
  assert.equal(low.status, "measured");
  if (low.status !== "measured") return;
  assert.equal(low.metrics.auc, 0);
  assert.equal(low.metrics.topDecileHeads, 10);
  assert.equal(low.metrics.topDecileFailRate, 0);
  assert.equal(low.metrics.baseRate, 0.3);
  assert.ok(low.metrics.aucLow <= low.metrics.auc && low.metrics.auc <= low.metrics.aucHigh);
  const swapped = new Map<string, CiRiskCiReading>(rows.map((row, i) =>
    [row.head_sha, i < 30 ? { state: "passed" } : { state: "failed", conclusion: "failure" }]));
  const high = await ciRiskReadout(rows, readerOf(swapped));
  assert.equal(high.status === "measured" && high.metrics.auc, 1);
  assert.equal(high.status === "measured" && high.metrics.topDecileFailRate, 1);
  assert.deepEqual(high.models, ["m1"]);

  // Ties share their rank, and the Brier score is the mean squared gap between score and outcome.
  assert.equal(ciRiskAuc([0.5, 0.5], [1, 0]), 0.5);
  const m = ciRiskMetrics([0.2, 0.8, 0.6, 0.4], [0, 1, 0, 1]);
  assert.equal(m.auc, 0.75);
  assert.ok(Math.abs(m.brier - (0.04 + 0.04 + 0.36 + 0.36) / 4) < 1e-12);
  assert.deepEqual(ciRiskMetrics([0.2, 0.8, 0.6, 0.4], [0, 1, 0, 1]), m, "the interval is seeded");
  const lines = ciRiskReadoutLines(low);
  assert.match(lines.join("\n"), /AUC 0\.000 \(95% bootstrap 0\.000-0\.000\)\ntop decile \(10 heads\) failure rate 0\.000 vs base rate 0\.300\nBrier /);

  // 19 failed heads is one short of the floor.
  const nineteen = new Map<string, CiRiskCiReading>(rows.map((row, i) =>
    [row.head_sha, i < 19 ? { state: "failed", conclusion: "failure" } : { state: "passed" }]));
  const short = await ciRiskReadout(rows, readerOf(nineteen));
  assert.equal(short.status, "insufficient");
  assert.equal(short.status === "insufficient" && short.reason, "needs at least 20 failed and 20 passed heads; has 19 failed and 81 passed");
  assert.equal(ciRiskReadoutLines({ ...short, models: [] })[1], "models: none");
});

test("W1-T16618 criterion 1: the readout lists a day's CI runs once and joins every head to them, reading a head alone only when the listing cannot answer for it", async () => {
  const ok = (head: string, minute: number, conclusion: string) =>
    ({ head_sha: head, status: "completed", conclusion, created_at: `2026-12-05T00:${String(minute).padStart(2, "0")}:00Z` });
  const filler = (day: string, n: number, page: number) => Array.from({ length: n }, (_, i) =>
    ({ head_sha: `${day}-${page}-${i}`, status: "completed", conclusion: "success", created_at: `${day}T01:00:00Z` }));
  const asked: string[] = [];
  const listing = (days: Record<string, Array<Record<string, unknown>>[]>) => async (args: string[]) => {
    const path = args[1]!;
    asked.push(path);
    const created = /created=([0-9-]+)&per_page=100&page=([0-9]+)$/.exec(path);
    if (created) return { workflow_runs: days[created[1]!]?.[Number(created[2]) - 1] ?? [] };
    const head = /head_sha=([^&]+)/.exec(path)![1]!;
    return { total_count: 1, workflow_runs: [ok(head, 0, "failure")] };
  };
  // Day one spills onto a second page; day two holds sha(2)'s cancelled run and then its success.
  const read = ciRiskListedCiReader("o", "r", Date.parse("2026-12-04T18:00:00Z"), Date.parse("2026-12-05T09:00:00Z"), listing({
    "2026-12-04": [[...filler("2026-12-04", 99, 1), ok(sha(1), 1, "failure")], [ok(sha(1), 2, "success")]],
    "2026-12-05": [[ok(sha(2), 3, "cancelled"), ok(sha(2), 4, "success")]],
  }));
  assert.deepEqual(await read(sha(1)), { state: "failed", conclusion: "failure" });
  assert.deepEqual(await read(sha(2)), { state: "passed" });
  assert.deepEqual(asked, ["2026-12-04&per_page=100&page=1", "2026-12-04&per_page=100&page=2", "2026-12-05&per_page=100&page=1"]
    .map((tail) => `repos/o/r/actions/workflows/ci.yml/runs?event=pull_request&created=${tail}`), "one listing per day, read once for every head");
  // A head the listing never saw is read on its own.
  assert.deepEqual(await read(sha(3)), { state: "failed", conclusion: "failure" });
  assert.equal(asked.at(-1), `repos/o/r/actions/workflows/ci.yml/runs?head_sha=${sha(3)}&per_page=10&page=1`);
  assert.equal(asked.length, 4);

  // A day whose listing fills all ten pages may hold only part of a head's runs: that day's heads are read alone.
  asked.length = 0;
  const capped = ciRiskListedCiReader("o", "r", Date.parse("2026-12-05T00:00:00Z"), Date.parse("2026-12-05T09:00:00Z"), listing({
    "2026-12-05": Array.from({ length: 10 }, (_, page) => page === 0 ? [ok(sha(4), 1, "success"), ...filler("2026-12-05", 99, page)] : filler("2026-12-05", 100, page)),
  }));
  assert.deepEqual(await capped(sha(4)), { state: "failed", conclusion: "failure" }, "the head's own read, not the partial listing");
  assert.equal(asked.length, 11);

  // A listing GitHub cannot serve sends every head to its own read.
  asked.length = 0;
  const broken = ciRiskListedCiReader("o", "r", Date.parse("2026-12-05T00:00:00Z"), Date.parse("2026-12-05T09:00:00Z"), async (args) => {
    asked.push(args[1]!);
    return args[1]!.includes("created=") ? null : { total_count: 1, workflow_runs: [ok(sha(5), 0, "success")] };
  });
  assert.deepEqual(await broken(sha(5)), { state: "passed" });
  assert.deepEqual(await broken(sha(6)), { state: "passed" });
  assert.equal(asked.length, 3, "the failed listing is tried once");
});
