import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import * as coverageImprovement from "#src/lib/coverage-improvement.js";
import {
  alreadyFiledForSignature,
  buildCoverageImprovementFeedback,
  classifyImprovementTier,
  coverageDebtSignature,
  COVERAGE_IMPROVEMENT_FILED_STEP,
  injectCoverageImprovementTask,
  parseFiledCoverageImprovementLines,
  parseLcovFileRecords,
  rankCoverageDebt,
  type FileDebt,
  type LcovFileRecord,
} from "#src/lib/coverage-improvement.js";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import { coverageImproveCommand } from "#src/run-task.js";
import type { FeedbackEntry } from "#src/lib/feedback.js";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fixtureLcov(entries: { file: string; brf: number; brh: number }[]): string {
  return entries.map((e) => `SF:${e.file}\nBRF:${e.brf}\nBRH:${e.brh}\nend_of_record`).join("\n") + "\n";
}

test("W1-T20771 criterion 1: head totals are the sums of in-repo BRF and BRH and the percentage follows from them", () => {
  const baseline = fixtureLcov([{ file: "src/a.ts", brf: 20, brh: 19 }, { file: "../old.ts", brf: 80, brh: 0 }]);
  const head = fixtureLcov([
    { file: "src/a.ts", brf: 10, brh: 8 },
    { file: "scripts/b.mjs", brf: 30, brh: 25 },
    { file: "../outside.ts", brf: 100, brh: 0 },
    { file: "/tmp/outside.ts", brf: 100, brh: 100 },
  ]);
  const report = coverageImprovement.coverageDeltaReport(baseline, head);
  assert.deepEqual(report.baseline, { brf: 20, brh: 19, pct: 95 });
  assert.deepEqual(report.head, { brf: 40, brh: 33, pct: 82.5 });
  assert.equal(report.tier, "remediate");
  assert.deepEqual(report.files.map((entry) => entry.file), ["scripts/b.mjs", "src/a.ts"]);
});

test("W1-T20771 criterion 2: a file whose uncovered branches rise shows a positive delta and a file absent from the baseline counts zero there", () => {
  const baseline = fixtureLcov([
    { file: "src/rising.ts", brf: 10, brh: 9 },
    { file: "src/removed.ts", brf: 8, brh: 5 },
    { file: "src/improving.ts", brf: 10, brh: 5 },
  ]);
  const head = fixtureLcov([
    { file: "src/rising.ts", brf: 10, brh: 5 },
    { file: "src/added.ts", brf: 5, brh: 3 },
    { file: "src/improving.ts", brf: 10, brh: 7 },
    { file: "scripts/covered.mjs", brf: 2, brh: 2 },
  ]);
  assert.deepEqual(coverageImprovement.coverageDeltaReport(baseline, head).files, [
    { file: "src/rising.ts", baselineUncovered: 1, headUncovered: 5, delta: 4 },
    { file: "src/added.ts", baselineUncovered: 0, headUncovered: 2, delta: 2 },
    { file: "scripts/covered.mjs", baselineUncovered: 0, headUncovered: 0, delta: 0 },
    { file: "src/improving.ts", baselineUncovered: 5, headUncovered: 3, delta: -2 },
    { file: "src/removed.ts", baselineUncovered: 3, headUncovered: 0, delta: -3 },
  ]);
});

test("W1-T20771 criterion 3: files are listed by delta descending and ties are broken by path", () => {
  const baseline = fixtureLcov([{ file: "src/first.ts", brf: 10, brh: 5 }]);
  const head = fixtureLcov([
    { file: "src/z.ts", brf: 10, brh: 8 },
    { file: "src/first.ts", brf: 10, brh: 6 },
    { file: "src/largest.ts", brf: 10, brh: 4 },
    { file: "src/a.ts", brf: 10, brh: 8 },
  ]);
  assert.deepEqual(coverageImprovement.coverageDeltaReport(baseline, head).files.map(({ file, delta }) => ({ file, delta })), [
    { file: "src/largest.ts", delta: 6 },
    { file: "src/a.ts", delta: 2 },
    { file: "src/z.ts", delta: 2 },
    { file: "src/first.ts", delta: -1 },
  ]);
});

test("W1-T20771 criterion 4: a head percentage of exactly 90 is reported healthy and 89.99 is reported improve", () => {
  for (const [brh, pct, tier] of [[9000, 90, "healthy"], [8999, 89.99, "improve"]] as const) {
    const report = coverageImprovement.coverageDeltaReport("", fixtureLcov([{ file: "src/a.ts", brf: 10000, brh }]));
    assert.equal(report.head.pct, pct);
    assert.equal(report.tier, tier);
    assert.equal(report.tier, classifyImprovementTier(report.head.pct));
  }
});

test("W1-T20771 criterion 5: the revision labels are returned exactly as passed, including labels that are not shas", () => {
  const labels = { baselineRevision: "  release/old: not a sha\n", headRevision: "HEAD~2^{tree} $(never run)" };
  const report = coverageImprovement.coverageDeltaReport("", "", labels);
  assert.equal(report.baselineRevision, labels.baselineRevision);
  assert.equal(report.headRevision, labels.headRevision);
  const unlabelled = coverageImprovement.coverageDeltaReport("", "");
  assert.equal(unlabelled.baselineRevision, undefined);
  assert.equal(unlabelled.headRevision, undefined);
  assert.deepEqual(coverageImprovement.coverageDeltaReport("", "", { baselineRevision: "", headRevision: "" }), {
    baselineRevision: "", headRevision: "", baseline: { brf: 0, brh: 0, pct: 100 },
    head: { brf: 0, brh: 0, pct: 100 }, tier: "healthy", files: [],
  });
});

test("W1-T20771 criterion 6: the existing tier cuts still map 90 to healthy, 85 to improve and 84.99 to remediate", () => {
  for (const [pct, tier] of [[90, "healthy"], [85, "improve"], [84.99, "remediate"]] as const) {
    assert.equal(classifyImprovementTier(pct), tier);
    const report = coverageImprovement.coverageDeltaReport("", fixtureLcov([{ file: "src/a.ts", brf: 10000, brh: pct * 100 }]));
    assert.equal(report.tier, tier);
  }
});

test("W1-T20771 criterion 7: parseLcovFileRecords keeps its per-file records for an lcov that mixes in-repo and out-of-repo files", () => {
  const records = [
    { file: "src/a.ts", brf: 10, brh: 8 },
    { file: "scripts/b.mjs", brf: 6, brh: 3 },
    { file: "src/a.ts", brf: 4, brh: 1 },
  ];
  const lcov = fixtureLcov([records[0], { file: "../outside.ts", brf: 100, brh: 0 }, records[1],
    { file: "/tmp/outside.ts", brf: 50, brh: 0 }, records[2]]);
  assert.deepEqual(parseLcovFileRecords(lcov), records);
  const report = coverageImprovement.coverageDeltaReport(lcov, lcov);
  assert.deepEqual(report.head, { brf: 20, brh: 12, pct: 60 });
  assert.deepEqual(report.files, [
    { file: "scripts/b.mjs", baselineUncovered: 3, headUncovered: 3, delta: 0 },
    { file: "src/a.ts", baselineUncovered: 5, headUncovered: 5, delta: 0 },
  ]);
  assert.deepEqual(parseLcovFileRecords(lcov), records);
});

// ── W1-T470 tier two: name the files, dedupe on the ledger UNION, never a frozen percentage.
// See src/lib/coverage-improvement.ts's own module doc for the full design rationale. ────────

// ── DECISION_RELEVANT_LEDGER_STEPS registration (design clause (4)) ────────────────────────

test("COVERAGE_IMPROVEMENT_FILED_STEP is registered in DECISION_RELEVANT_LEDGER_STEPS — a rotation must never archive this module's own dedup marker", () => {
  assert.ok(
    DECISION_RELEVANT_LEDGER_STEPS.has(COVERAGE_IMPROVEMENT_FILED_STEP),
    `"${COVERAGE_IMPROVEMENT_FILED_STEP}" must be registered in src/lib/ledger.ts's DECISION_RELEVANT_LEDGER_STEPS, or rotation archives the producer's own evidence and re-arms the unbounded refile loop clause (4) exists to prevent`,
  );
});

// ── parseLcovFileRecords (pure) ──────────────────────────────────────────────────────────────

test("parseLcovFileRecords: reads BRF/BRH per SF record, excludes out-of-repo (../ or absolute) records", () => {
  const lcov = [
    "SF:src/a.ts",
    "BRF:10",
    "BRH:8",
    "end_of_record",
    "SF:src/lib/b.ts",
    "BRF:6",
    "BRH:0",
    "end_of_record",
    "SF:../../../tmp/rmd-xyz/generate-plan-index.mjs",
    "BRF:100",
    "BRH:0",
    "end_of_record",
    "SF:/abs/path/d.ts",
    "BRF:5",
    "BRH:5",
    "end_of_record",
  ].join("\n");
  const records = parseLcovFileRecords(lcov);
  assert.deepEqual(records, [
    { file: "src/a.ts", brf: 10, brh: 8 },
    { file: "src/lib/b.ts", brf: 6, brh: 0 },
  ]);
});

test("the coverage-improvement module no longer exports aggregateBranchesPct", () => {
  assert.equal(Object.hasOwn(coverageImprovement, "aggregateBranchesPct"), false);
});

test("injectCoverageImprovementTask reports the BRH over BRF percentage across every record", () => {
  const records: LcovFileRecord[] = [
    { file: "src/a.ts", brf: 10, brh: 9 },
    { file: "src/b.ts", brf: 10, brh: 0 },
  ];
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "aggregate-test",
    lcovText: fixtureLcov(records),
    capture: () => fakeEntry("fb-aggregate", "x"),
    ledgerUnion: () => ({ stateDir: "/state", archiveFiles: [], archiveCount: 1, liveFileRead: true, unread: [], ok: true, matches: [] }),
    writeLedgerLine: () => {},
  });
  assert.equal(result.branchesPct, 45);
});

test("injectCoverageImprovementTask reads zero total BRF as 100 percent", () => {
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "aggregate-zero-test",
    lcovText: fixtureLcov([]),
    capture: () => fakeEntry("fb-zero", "x"),
    ledgerUnion: () => ({ stateDir: "/state", archiveFiles: [], archiveCount: 1, liveFileRead: true, unread: [], ok: true, matches: [] }),
    writeLedgerLine: () => {},
  });
  assert.equal(result.branchesPct, 100);
});

// ── classifyImprovementTier (pure) ───────────────────────────────────────────────────────────

test("classifyImprovementTier: default cuts — >=90 healthy, [85,90) improve, <85 remediate", () => {
  assert.equal(classifyImprovementTier(95), "healthy");
  assert.equal(classifyImprovementTier(90), "healthy");
  assert.equal(classifyImprovementTier(89.99), "improve");
  assert.equal(classifyImprovementTier(85), "improve");
  assert.equal(classifyImprovementTier(84.99), "remediate");
  assert.equal(classifyImprovementTier(0), "remediate");
});

test("classifyImprovementTier: custom thresholds override the defaults", () => {
  assert.equal(classifyImprovementTier(80, { pass: 95, block: 70 }), "improve");
  assert.equal(classifyImprovementTier(65, { pass: 95, block: 70 }), "remediate");
});

// ── rankCoverageDebt (pure) ───────────────────────────────────────────────────────────────────

test("rankCoverageDebt: scopes to src/, ranks by uncovered branch COUNT descending, ties broken by path", () => {
  const records: LcovFileRecord[] = [
    { file: "src/big.ts", brf: 100, brh: 10 }, // 90 uncovered
    { file: "src/small.ts", brf: 10, brh: 9 }, // 1 uncovered
    { file: "scripts/x.mjs", brf: 50, brh: 0 }, // not src/ — excluded
    { file: "src/tie-b.ts", brf: 20, brh: 10 }, // 10 uncovered
    { file: "src/tie-a.ts", brf: 20, brh: 10 }, // 10 uncovered, ties with tie-b
    { file: "src/fully-covered.ts", brf: 5, brh: 5 }, // 0 uncovered — excluded
  ];
  assert.deepEqual(rankCoverageDebt(records), [
    { file: "src/big.ts", uncoveredBranches: 90 },
    { file: "src/tie-a.ts", uncoveredBranches: 10 },
    { file: "src/tie-b.ts", uncoveredBranches: 10 },
    { file: "src/small.ts", uncoveredBranches: 1 },
  ]);
});

test("rankCoverageDebt: limit caps the returned list, default 10", () => {
  const records: LcovFileRecord[] = Array.from({ length: 15 }, (_, i) => ({ file: `src/f${i}.ts`, brf: 10, brh: 0 }));
  assert.equal(rankCoverageDebt(records).length, 10);
  assert.equal(rankCoverageDebt(records, { limit: 3 }).length, 3);
});

// ── coverageDebtSignature (pure) ─────────────────────────────────────────────────────────────

test("coverageDebtSignature: order-independent — a rank swap between two ties is not a signature change", () => {
  const a: FileDebt[] = [
    { file: "src/b.ts", uncoveredBranches: 5 },
    { file: "src/a.ts", uncoveredBranches: 5 },
  ];
  const b: FileDebt[] = [
    { file: "src/a.ts", uncoveredBranches: 5 },
    { file: "src/b.ts", uncoveredBranches: 5 },
  ];
  assert.equal(coverageDebtSignature(a), coverageDebtSignature(b));
});

test("coverageDebtSignature: a different file set produces a different signature", () => {
  const a: FileDebt[] = [{ file: "src/a.ts", uncoveredBranches: 5 }];
  const b: FileDebt[] = [{ file: "src/c.ts", uncoveredBranches: 5 }];
  assert.notEqual(coverageDebtSignature(a), coverageDebtSignature(b));
});

// ── buildCoverageImprovementFeedback (pure) — clause (5): files + counts, never a per-file % ──

test("buildCoverageImprovementFeedback: names every file with its uncovered-branch COUNT, never a per-file share as a percentage", () => {
  const files: FileDebt[] = [
    { file: "src/run-task.ts", uncoveredBranches: 190 },
    { file: "src/lib/x.ts", uncoveredBranches: 12 },
  ];
  const text = buildCoverageImprovementFeedback(files, { branchesPct: 87.32 });
  assert.match(text, /src\/run-task\.ts — 190 uncovered branch\(es\)/);
  assert.match(text, /src\/lib\/x\.ts — 12 uncovered branch\(es\)/);
  assert.match(text, /87\.32%/, "the live-computed aggregate is fine as context");
  assert.ok(!/%\s*of\s/.test(text), "must never claim a per-file SHARE of the debt as a percentage");
});

// ── parseFiledCoverageImprovementLines / alreadyFiledForSignature (pure) ───────────────────────

test("alreadyFiledForSignature: true only for an exact signature match, ignoring unrelated/malformed lines", () => {
  const raw = [
    JSON.stringify({ step: "coverage.improvement.filed", signature: "src/a.ts" }),
    JSON.stringify({ step: "coverage.improvement.filed", signature: "src/b.ts" }),
    JSON.stringify({ step: "run.start" }),
    "{not valid json at all",
  ];
  assert.equal(alreadyFiledForSignature(raw, "src/a.ts"), true);
  assert.equal(alreadyFiledForSignature(raw, "src/c.ts"), false);
  assert.equal(parseFiledCoverageImprovementLines(raw).length, 2);
});

// ── injectCoverageImprovementTask (orchestration, injected deps — no real I/O) ────────────────

function fakeEntry(id: string, raw: string): FeedbackEntry {
  return { id, ts: "2026-08-14T00:00:00.000Z", raw, attachments: [], origin: "cli", status: "new", proposal_pr: null };
}

test("injectCoverageImprovementTask: healthy tier (>=90%) is a no-op — capture is never called", () => {
  let captureCalls = 0;
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "r1",
    lcovText: fixtureLcov([{ file: "src/a.ts", brf: 10, brh: 10 }]),
    capture: () => {
      captureCalls++;
      return fakeEntry("fb-1", "x");
    },
    ledgerUnion: () => ({ stateDir: "/state", archiveFiles: [], archiveCount: 1, liveFileRead: true, unread: [], ok: true, matches: [] }),
  });
  assert.equal(result.action, "healthy");
  assert.equal(captureCalls, 0);
});

test("W1-T3384b (supersedes W1-T470): remediate tier (<85%) now FILES — the band lands and owes work, so it must not file nothing", () => {
  let captureCalls = 0;
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "r1",
    lcovText: fixtureLcov([{ file: "src/a.ts", brf: 100, brh: 10 }]),
    capture: () => {
      captureCalls++;
      return fakeEntry("fb-1", "x");
    },
    ledgerUnion: () => ({ stateDir: "/state", archiveFiles: [], archiveCount: 1, liveFileRead: true, unread: [], ok: true, matches: [] }),
    // The fixture's stateDir is a fake path; this band used to return before any write, and now
    // that it FILES, the ledger append is injected rather than allowed to touch the real fs.
    writeLedgerLine: () => {},
  });
  // W1-T3384b: #5117 retired every coverage floor, so this band no longer blocks. A band that
  // neither blocks nor files would leave the debt invisible AND unacted-on — the worst of both.
  assert.equal(result.action, "filed");
  assert.equal(captureCalls, 1, "the remediation round must reach plan/feedback/");
  if (result.action !== "filed") throw new Error("unreachable");
  assert.match(result.signature, /#remediation-round:\d+$/, "the round rides in the dedupe key so a further drop refiles");
});

test("injectCoverageImprovementTask: improve tier with no src/-owned uncovered branch is a no-op ('no-debt')", () => {
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "r1",
    // Aggregate (100/85 = 85.0%) lands in the improve band, but the only uncovered branches
    // live outside src/ — src/a.ts itself is fully covered.
    lcovText: fixtureLcov([
      { file: "src/a.ts", brf: 50, brh: 50 },
      { file: "scripts/x.mjs", brf: 50, brh: 35 },
    ]),
    ledgerUnion: () => ({ stateDir: "/state", archiveFiles: [], archiveCount: 1, liveFileRead: true, unread: [], ok: true, matches: [] }),
  });
  assert.equal(result.action, "no-debt");
});

test("injectCoverageImprovementTask: improve tier + no prior filing for this signature -> files ONE entry and appends the dedup marker", () => {
  const captured: unknown[] = [];
  const written: unknown[] = [];
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "run-42",
    lcovText: fixtureLcov([{ file: "src/a.ts", brf: 20, brh: 17 }]),
    capture: (root, opts) => {
      captured.push({ root, opts });
      return fakeEntry("fb-filed-1", opts.raw);
    },
    ledgerUnion: () => ({ stateDir: "/state", archiveFiles: ["a.gz"], archiveCount: 1, liveFileRead: true, unread: [], ok: true, matches: [] }),
    writeLedgerLine: (path, line) => {
      written.push({ path, line });
    },
  });
  assert.equal(result.action, "filed");
  if (result.action !== "filed") throw new Error("unreachable");
  assert.equal(result.feedbackId, "fb-filed-1");
  assert.deepEqual(result.files, [{ file: "src/a.ts", uncoveredBranches: 3 }]);
  assert.equal(captured.length, 1);
  assert.equal((captured[0] as { root: string }).root, "/root");
  assert.equal(written.length, 1);
  const line = (written[0] as { path: string; line: Record<string, unknown> }).line;
  assert.equal((written[0] as { path: string }).path, "/state/ledger.ndjson");
  assert.equal(line.step, COVERAGE_IMPROVEMENT_FILED_STEP);
  assert.equal(line.run_id, "run-42");
  assert.equal(line.feedback_id, "fb-filed-1");
  assert.equal(line.signature, coverageDebtSignature(result.files));
  assert.deepEqual(line.files, ["src/a.ts"]);
});

test("injectCoverageImprovementTask: improve tier + this EXACT debt signature already filed -> skips, capture is never called", () => {
  let captureCalls = 0;
  const signature = coverageDebtSignature([{ file: "src/a.ts", uncoveredBranches: 3 }]);
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "run-43",
    lcovText: fixtureLcov([{ file: "src/a.ts", brf: 20, brh: 17 }]),
    capture: () => {
      captureCalls++;
      return fakeEntry("fb-x", "x");
    },
    ledgerUnion: () => ({
      stateDir: "/state",
      archiveFiles: ["a.gz"],
      archiveCount: 1,
      liveFileRead: true,
      unread: [],
      ok: true,
      matches: [JSON.stringify({ step: COVERAGE_IMPROVEMENT_FILED_STEP, signature, run_id: "run-42" })],
    }),
  });
  assert.equal(result.action, "skipped-duplicate");
  assert.equal(captureCalls, 0);
});

test("injectCoverageImprovementTask: the debt profile SHIFTED since the last filing -> files again (dedupe is keyed on the signature, not 'ever filed')", () => {
  let captureCalls = 0;
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "run-44",
    lcovText: fixtureLcov([{ file: "src/a.ts", brf: 20, brh: 17 }]), // signature "src/a.ts"
    capture: () => {
      captureCalls++;
      return fakeEntry("fb-y", "y");
    },
    ledgerUnion: () => ({
      stateDir: "/state",
      archiveFiles: ["a.gz"],
      archiveCount: 1,
      liveFileRead: true,
      unread: [],
      ok: true,
      // A PRIOR filing for a DIFFERENT file set — the debt has moved.
      matches: [JSON.stringify({ step: COVERAGE_IMPROVEMENT_FILED_STEP, signature: "src/z.ts", run_id: "run-1" })],
    }),
    writeLedgerLine: () => {},
  });
  assert.equal(result.action, "filed");
  assert.equal(captureCalls, 1);
});

test("injectCoverageImprovementTask: the ledger union cannot confirm (ok:false) -> fails OPEN and files anyway (never silently refuses forever)", () => {
  let captureCalls = 0;
  const result = injectCoverageImprovementTask({
    root: "/root",
    stateDir: "/state",
    ledgerPath: "/state/ledger.ndjson",
    runId: "run-45",
    lcovText: fixtureLcov([{ file: "src/a.ts", brf: 20, brh: 17 }]),
    capture: () => {
      captureCalls++;
      return fakeEntry("fb-z", "z");
    },
    ledgerUnion: () => ({ stateDir: "/state", archiveFiles: [], archiveCount: 0, liveFileRead: true, unread: [], ok: false, matches: [] }),
    writeLedgerLine: () => {},
  });
  assert.equal(result.action, "filed");
  assert.equal(captureCalls, 1);
});

// ── coverageImproveCommand (the rmd verb wrapper — real I/O against tmp dirs) ─────────────────

test("coverageImproveCommand: an unexpected argument is refused (exit 2), never silently ignored", () => {
  assert.equal(coverageImproveCommand(["--bogus"]), 2);
});

test("coverageImproveCommand: --lcov with no value is refused (exit 2)", () => {
  assert.equal(coverageImproveCommand(["--lcov"]), 2);
});

test("coverageImproveCommand: an unreadable lcov path is refused (exit 1), never a crash", () => {
  const root = tmp("rmd-coverage-improve-noroot-");
  assert.equal(coverageImproveCommand(["--lcov", join(root, "does-not-exist.info")], { root }), 1);
});

test("coverageImproveCommand: healthy lcov -> exit 0, files nothing", () => {
  const root = tmp("rmd-coverage-improve-healthy-");
  const stateDir = tmp("rmd-coverage-improve-state-");
  const lcovPath = join(root, "lcov.info");
  writeFileSync(lcovPath, fixtureLcov([{ file: "src/a.ts", brf: 10, brh: 10 }]));

  const code = coverageImproveCommand(["--lcov", lcovPath], { root, stateDir, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "test-run" });
  assert.equal(code, 0);
  assert.ok(!existsSync(join(root, "plan", "feedback")), "a healthy run must write no feedback entry");
});

test("coverageImproveCommand: improve-band lcov -> exit 0, writes ONE plan/feedback/ entry naming the debt files and appends the ledger marker; a second identical run dedupes", () => {
  const root = tmp("rmd-coverage-improve-file-");
  const stateDir = tmp("rmd-coverage-improve-state2-");
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const lcovPath = join(root, "lcov.info");
  // resolveLedgerUnion (lib/ledger-grep.ts) reports ok:false — "cannot confirm" — whenever a
  // state dir carries ZERO rotation archives, regardless of what the live file holds (the live
  // file is deliberately excluded from the archive count, since it is never itself a rotation).
  // A real, long-lived instance always has rotations (measured 418,898 distinct lines across
  // this host's own archives — see lib/ledger-grep.ts's module doc); seed one dated rotation
  // here so this test exercises the dedupe's REAL confirmed-ok path end to end, rather than the
  // (also-covered, see the injectCoverageImprovementTask unit test above) fail-open path.
  writeFileSync(join(stateDir, "ledger.2020-01-01T00-00-00-000Z.ndjson"), "");
  // Mix a fully-covered file with a debt-owning one so the AGGREGATE (100/85 = 85.0%) lands
  // exactly on the pass-with-debt band's floor while src/debt.ts still owns real uncovered
  // branches to name.
  writeFileSync(
    lcovPath,
    fixtureLcov([
      { file: "src/healthy.ts", brf: 50, brh: 50 },
      { file: "src/debt.ts", brf: 50, brh: 35 },
    ]),
  );

  const code = coverageImproveCommand(["--lcov", lcovPath], { root, stateDir, ledgerPath, runId: "run-a" });
  assert.equal(code, 0);

  const feedbackDir = join(root, "plan", "feedback");
  const entries = readdirSync(feedbackDir).filter((f) => f.endsWith(".yaml"));
  assert.equal(entries.length, 1, "exactly one plan/feedback/ entry must be written for one red-band run");
  const parsed = parseYaml(readFileSync(join(feedbackDir, entries[0]), "utf8")) as { raw: string; status: string };
  assert.equal(parsed.status, "new");
  assert.match(parsed.raw, /src\/debt\.ts — 15 uncovered branch\(es\)/);

  const ledgerLines = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(ledgerLines.some((l) => l.step === COVERAGE_IMPROVEMENT_FILED_STEP && l.run_id === "run-a"));

  // A second run against the SAME lcov (same debt signature) must not write a second entry.
  const code2 = coverageImproveCommand(["--lcov", lcovPath], { root, stateDir, ledgerPath, runId: "run-b" });
  assert.equal(code2, 0);
  const entriesAfter = readdirSync(feedbackDir).filter((f) => f.endsWith(".yaml"));
  assert.equal(entriesAfter.length, 1, "an unchanged debt signature must not file a second entry");
});

// ── coverageImproveCommand: the arms the wrapper owns but the library cannot reach ────────────
// Every case below is a line `diff-coverage` flagged as added-and-uncovered on #1783. They are
// wrapper-only paths: `injectCoverageImprovementTask` is exhaustively tested above, but the verb's
// OWN switch arms and its state-dir fallback are not reachable through it. Testing the library and
// calling the CLI covered is the exact gap that shipped.

test("W1-T3384b (supersedes W1-T470): a below-block-tier lcov FILES a remediation round through the real verb", () => {
  const root = tmp("rmd-coverage-improve-blocking-");
  const stateDir = tmp("rmd-coverage-improve-blocking-state-");
  const lcovPath = join(root, "lcov.info");
  // 80/100 branches = 80% — under DEFAULT_TIER_BLOCK_PCT (85), so tier `remediate`. Since #5117
  // retired the floor this band no longer blocks, so it must FILE rather than leave the debt to a
  // loop that was never built.
  writeFileSync(lcovPath, fixtureLcov([{ file: "src/a.ts", brf: 100, brh: 80 }]));

  const code = coverageImproveCommand(["--lcov", lcovPath], { root, stateDir, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "blocking-run" });
  assert.equal(code, 0, "a remediation round is owed work, never an error exit");
  assert.ok(existsSync(join(root, "plan", "feedback")), "a below-block run must file a remediation round");
});

test("coverageImproveCommand: in-band coverage whose debt lives entirely OUTSIDE src/ reports no-debt", () => {
  const root = tmp("rmd-coverage-improve-nodebt-");
  const stateDir = tmp("rmd-coverage-improve-nodebt-state-");
  const lcovPath = join(root, "lcov.info");
  // 87/100 = 87%, inside the 85-90 pass-with-debt band — but `rankCoverageDebt` ranks only
  // `src/`-prefixed records, and the one src/ file is fully covered. The uncovered branches are
  // all in scripts/, so there is real aggregate debt and NO file this verb may name.
  writeFileSync(
    lcovPath,
    fixtureLcov([
      { file: "src/a.ts", brf: 50, brh: 50 },
      { file: "scripts/x.mjs", brf: 50, brh: 37 },
    ]),
  );

  const code = coverageImproveCommand(["--lcov", lcovPath], { root, stateDir, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "nodebt-run" });
  assert.equal(code, 0);
  assert.ok(!existsSync(join(root, "plan", "feedback")), "no nameable src/ debt must file nothing rather than an empty entry");
});

test("coverageImproveCommand: with no stateDir, the config fallback resolves one and the ledger is written THERE", () => {
  const root = tmp("rmd-coverage-improve-cfg-");
  const configRoot = tmp("rmd-coverage-improve-cfgroot-");
  mkdirSync(join(configRoot, "state"), { recursive: true });
  const lcovPath = join(root, "lcov.info");
  writeFileSync(
    lcovPath,
    fixtureLcov([
      { file: "src/healthy.ts", brf: 50, brh: 50 },
      { file: "src/debt.ts", brf: 50, brh: 35 },
    ]),
  );

  // stateDir OMITTED on purpose: this is the only way to reach the fallback at all.
  const code = coverageImproveCommand(["--lcov", lcovPath], { root, runId: "cfg-run", loadConfig: () => ({ root: configRoot }) });
  assert.equal(code, 0);
  // The assertion that matters: the fallback did not merely RETURN a path, the run USED it.
  const ledgerLines = readFileSync(join(configRoot, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(
    ledgerLines.some((l) => l.step === COVERAGE_IMPROVEMENT_FILED_STEP && l.run_id === "cfg-run"),
    "the ledger must land under the config-derived state dir, proving the fallback fed ledgerPath",
  );
});

test("coverageImproveCommand: an unreadable config leaves no state dir, so the run refuses (exit 1) rather than guessing one", () => {
  const root = tmp("rmd-coverage-improve-nocfg-");
  const lcovPath = join(root, "lcov.info");
  writeFileSync(lcovPath, fixtureLcov([{ file: "src/a.ts", brf: 10, brh: 10 }]));

  const code = coverageImproveCommand(["--lcov", lcovPath], {
    root,
    loadConfig: () => {
      throw new Error("config unreadable");
    },
  });
  assert.equal(code, 1, "a config that cannot be read must fail CLOSED, never fall back to a guessed path");
});
