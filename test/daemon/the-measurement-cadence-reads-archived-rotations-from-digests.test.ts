/**
 * W1-T16867: the measurement cadence report's narrow-step ledger reads take each archived rotation from one durable
 * per-rotation digest (the W1-T15627 store), so a cadence run decompresses an unchanged rotation at most once instead
 * of once per read, and the report it writes is unchanged.
 *
 * The corpus is shaped as the fleet writes it: gz and plain rotations named as the rotator names them, a live
 * ledger.ndjson, rows with the appendLedger envelope (ts, host, actor_pid, run_id, task_id, step, lane, actor), the
 * verdict-calibration armed and review rows, wipetest.pair deltas, containment.probe rows, measurement_cadence.ran rows
 * with buildMeasurementCadenceRow's snake_case verb fields, and the operator's cli.invoked rows.
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { realLedgerFs, resolveLedgerUnion, rotationStampIso, type LedgerGrepFsDeps, type LedgerUnionOptions, type LedgerUnionResult } from "#src/lib/ledger-union.js";
import * as cadence from "#src/lib/measurement-cadence.js";
import type { MeasurementCadenceDigestUnion, MeasurementCadenceReportOpts, MeasurementCadenceRunResult } from "#src/lib/measurement-cadence.js";
import { AUTONOMY_LEDGER_PATTERN, mineAutonomyLedgerLines } from "#src/lib/autonomy.js";
import { HAND_RUN_OPERATOR_LEDGER_PATTERN } from "#src/lib/hand-run-census.js";
import { ruleEfficacyLedgerPattern, ruleEfficacyReport } from "#src/lib/rule-efficacy.js";
import { mineVerdictRows, VERDICT_MINING_LEDGER_PATTERN } from "#src/lib/verdict-calibration.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;

const NOW = new Date("2026-12-13T12:00:00.000Z");
const HOLDER_DIR = join("cache", "rotation-digests", "measurement-cadence-report");
/** The served reads' own patterns, by source: previous metrics, blocked-CI verdicts, verdict outcomes, shape-4
 *  containment probes, wipe-test pairs, the knowledge window, hand-run proposals and coverage-improvement filings. */
const SERVED_SOURCES = [
  String.raw`"step":"measurement_cadence\.ran"`,
  String.raw`"step":"verdict"`,
  String.raw`"step":"verdict_calibration\.outcome"`,
  String.raw`"step"\s*:\s*"containment\.probe"`,
  String.raw`"step":"wipetest\.pair"`,
  String.raw`"step":"(?:learnings\.injected|verdict|fix\.dispatch)"`,
  String.raw`"step":"hand_run\.census_proposed"`,
  String.raw`"step":"coverage\.improvement\.filed"`,
];
const MERGE_HISTORY_DIR = join("cache", "rotation-digests", "measurement-cadence-merge-history");
/** W1-T19259: rule efficacy, verdict calibration and autonomy rate, kept in a digest set of their own. */
const MERGE_HISTORY_SOURCES = [ruleEfficacyLedgerPattern()!.source, VERDICT_MINING_LEDGER_PATTERN.source, AUTONOMY_LEDGER_PATTERN.source];
/** W1-T19260: the hand-run count's operator rows, in the same set. */
const HAND_RUN_SOURCE = HAND_RUN_OPERATOR_LEDGER_PATTERN.source;
const ALL_SERVED_SOURCES = [...SERVED_SOURCES, ...MERGE_HISTORY_SOURCES, HAND_RUN_SOURCE];
const ROTATIONS = {
  old: "ledger.2026-10-20T00-00-00-000Z.ndjson.gz",
  nov: "ledger.2026-11-20T06-00-00-000Z.ndjson.gz",
  dec: "ledger.2026-12-10T08-00-00-000Z.ndjson",
  late: "ledger.2026-12-12T20-00-00-000Z.ndjson.gz",
} as const;
const LCOV = "SF:src/debt.ts\nBRF:100\nBRH:85\nend_of_record\n";
const sha = (c: string): string => c.repeat(40).slice(0, 40);

/** A row as appendLedger stamps it on the fleet host. */
function fleet(ts: string, runId: string, taskId: string, step: string, fields: Row = {}, lane = "run-task"): Row {
  return { ts, host: "remudero-fleet", actor_pid: 2420123, run_id: runId, task_id: taskId, step, lane, ...fields, actor: "unknown" };
}

function operator(ts: string, pid: number, step: string, verb: string): Row {
  return { ts, host: "Craigs-Mini-2", actor_pid: pid, run_id: `CLI-${Date.parse(ts)}`, task_id: "CLI", step, verb, recognised: true,
    ...(step === "cli.invoked" ? { argv_shape: ["<arg>"] } : { dispatched: true, exit_code: 0 }), actor: "operator_ai" };
}

/** One verdict-calibration task: its armed and review rows, as the review lane writes them. */
function armed(taskId: string, head: string, ts: string, verdictClass: "full-pass" | "keyword-floor" | "degraded-arm"): Row[] {
  return [
    fleet(ts, `${taskId}-1790000000000`, taskId, "automerge.armed", { head_sha: head }),
    fleet(ts, `${taskId}-1790000000000`, taskId, "review.posted", { head_sha: head, capped: verdictClass === "degraded-arm",
      floor_degraded: verdictClass === "keyword-floor" }),
  ];
}

/** One task run: learnings injected, a fix rung, then its verdict. */
function taskRun(taskId: string, ts: string, verdict: string, matched: number, fixes = 0): Row[] {
  const runId = `${taskId}-${Date.parse(ts)}`;
  return [
    fleet(ts, runId, taskId, "learnings.injected", { matched, matched_ids: matched ? ["L-ci-cache"] : [], dropped: [], masked: false,
      budget_chars: 6000 }),
    ...Array.from({ length: fixes }, (_, i) => fleet(ts, `FIX-${Date.parse(ts) + i}`, taskId, "fix.dispatch", { lane: "fix",
      requested_model: "sonnet", strike: i + 1, strike_cap: 2, round: "resume", mode: "ci-log" }, "fix")),
    fleet(ts, runId, taskId, "verdict", { verdict, stage: verdict === "merged" ? "merge" : "ci", cause: verdict === "merged" ? null : "ci-red",
      cost_usd: 0.42, model: "sonnet", served_model: "claude-sonnet" }),
  ];
}

function probe(ts: string, taskId: string): Row {
  return fleet(ts, `${taskId}-${Date.parse(ts)}`, taskId, "containment.probe", { contained: true, reason: "outside-cwd write OS-DENIED",
    credential_failure: false, credential_expired: false, spawn_transport_failure: false, os_denial_seen: true });
}

function wipePair(ts: string, taskId: string, verdictB: string): Row {
  return fleet(ts, `WIPETEST-${Date.parse(ts)}`, taskId, "wipetest.pair", { factor: "learnings", arm_a_run_id: `${taskId}-a`,
    arm_b_run_id: `${taskId}-b`, verdict_a: "merged", verdict_b: verdictB, verdict_changed: verdictB !== "merged", turns_delta: 4,
    cost_delta: 0.31, strikes_delta: verdictB === "merged" ? 0 : 1, proof_exec_pass_a: 2, proof_exec_pass_b: 1 }, "wipe-test");
}

function ranRow(ts: string, repeatIncidentRate: number, blockedCiShare: number, zeroTouchRate: number): Row {
  const verbs = cadence.buildMeasurementCadenceRow({
    ruleEfficacy: { status: "measured", measurableCount: 4, repeatingCount: 1, repeatIncidentRate, escalated: false, escalatedProposalIds: [] },
    verdictCalibration: { status: "measured", classes: [], byLane: [], totalVerdicts: 10, blockedCiCount: 4, blocked_ci_share: blockedCiShare,
      escalated: false, escalatedProposalIds: [], driftedClasses: [] },
    autonomyRate: { status: "measured", totalMerges: 8, zeroTouchRate },
  } as unknown as MeasurementCadenceRunResult);
  return { ts, host: "remudero-fleet", actor_pid: 2420123, run_id: "MEASUREMENT-CADENCE", task_id: "measurement-cadence",
    step: "measurement_cadence.ran", lane: "measurement-cadence", ...verbs, actor: "unknown" };
}

/** Two recurring operator sequences, one session a day, on the days of December before `until`. */
function operatorSessions(fromDay: number, toDay: number): Row[] {
  const rows: Row[] = [];
  for (let day = fromDay; day <= toDay; day++) {
    const at = (minute: number) => `2026-12-${String(day).padStart(2, "0")}T09:${String(minute).padStart(2, "0")}:00.000Z`;
    const pid = 52000 + day;
    const verbs = day % 2 === 0 ? ["status", "check-acceptance"] : ["test-place", "ledger-grep"];
    verbs.forEach((verb, i) => rows.push(operator(at(i * 2), pid, "cli.invoked", verb), operator(at(i * 2 + 1), pid, "cli.completed", verb)));
  }
  return rows;
}

const DUMP = [
  { sha: sha("2"), ts: "2026-10-01T00:00:00Z", subject: "feat: one (W1-T9001)", files: ["src/one.ts"] },
  { sha: sha("7"), ts: "2026-10-03T00:00:00Z", subject: "Revert \"feat: one\"", body: `This reverts commit ${sha("2")}.`, files: ["src/one.ts"] },
  { sha: sha("3"), ts: "2026-10-01T00:00:00Z", subject: "feat: two (W1-T9002)", files: ["src/two.ts"] },
  { sha: sha("8"), ts: "2026-10-05T00:00:00Z", subject: "fix: two again", files: ["src/two.ts"] },
  { sha: sha("4"), ts: "2026-10-01T00:00:00Z", subject: "feat: three (W1-T9003)", files: ["src/three.ts"] },
].map((c) => `\x02${c.sha}\x00${c.ts}\x00${c.subject}\x00${c.body ?? ""}\x01\n${c.files.join("\n")}\n`).join("");

const ndjson = (rows: Array<Row | string>): string => rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";

/** The census_proposed rows the hand-run census writes for `operatorRows` alone, as the cadence writes them. */
function recurringProposals(root: string, operatorRows: Row[]): Row[] {
  const stateDir = join(root, "operator-only");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "ledger.2026-12-12T23-00-00-000Z.ndjson.gz"), gzipSync(ndjson(operatorRows)));
  const proposed: Row[] = [];
  cadence.runMeasurementCadenceReport({ stateDir, cwd: root, escalate: false, now: NOW, registryPath: join(stateDir, "inbox-proposals.json"),
    gitLog: () => ({ dump: "", ref: "fixture" }),
    handRunCensus: { root, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "HAND-RUN-CENSUS-1796462400000",
      capture: () => ({ id: "fb-operator-only" }) as never, writeLedgerLine: (_path, line) => void proposed.push({ ...line }) } });
  rmSync(stateDir, { recursive: true, force: true });
  return proposed;
}

interface Corpus {
  root: string;
  stateDir: string;
  /** The text of the line replayed byte-for-byte in two rotations and the live file. */
  replayed: string;
  torn: string;
  nested: string;
  recurringSignatures: string[];
}

function corpus(t: TestContext, opts: { unreadable?: boolean } = {}): Corpus {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}cadence-digests-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const replayed = JSON.stringify(taskRun("W1-T9104", "2026-11-19T22:10:00.000Z", "blocked_ci", 0).at(-1));
  // A write cut short by a crash: it matches the served verdict pattern and cannot parse.
  const torn = '{"ts":"2026-11-19T23:59:59.912Z","host":"remudero-fleet","actor_pid":2420123,"run_id":"W1-T9105-1795651199912","task_id":"W1-T9105","step":"verdict","verdict":"blo';
  // A served step named only inside a nested field: the raw pattern matches it, its own step is another.
  const nested = JSON.stringify(fleet("2026-11-19T21:00:00.000Z", "ESCALATE-1795640400000", "W1-T9106", "escalation.raised",
    { reason: "repeat red", prior: { step: "verdict", verdict: "blocked_ci", run_id: "W1-T9106-1795640000000" } }, "escalation"));
  const proposals = recurringProposals(root, [...operatorSessions(1, 9), ...operatorSessions(10, 12)]);
  assert.equal(proposals.length, 2, "positive control: the operator rows recur as two sequences");
  const recurringSignatures = proposals.map((row) => String(row.signature)).sort();

  const old = [
    ...armed("W1-T9001", sha("a"), "2026-09-30T00:00:00.000Z", "full-pass"),
    ...armed("W1-T9002", sha("b"), "2026-09-30T00:00:00.000Z", "keyword-floor"),
    ...armed("W1-T9003", sha("c"), "2026-09-30T00:00:00.000Z", "full-pass"),
    // Stamped before the knowledge window: the windowed read never opens this rotation.
    ...taskRun("W1-T9050", "2026-10-19T10:00:00.000Z", "blocked_ci", 0, 1),
    ranRow("2026-10-19T20:00:00.000Z", 0.5, 0.6, 0.2),
    wipePair("2026-10-18T03:00:00.000Z", "W1-T9060", "blocked_ci"),
    probe("2026-10-18T04:00:00.000Z", "W1-T9060"),
  ];
  const nov = [
    ...taskRun("W1-T9101", "2026-11-18T10:00:00.000Z", "blocked_ci", 0, 1),
    ...taskRun("W1-T9102", "2026-11-18T11:00:00.000Z", "merged", 1),
    ...taskRun("W1-T9103", "2026-11-19T12:00:00.000Z", "failed", 0, 2),
    replayed,
    torn,
    nested,
    probe("2026-11-19T13:00:00.000Z", "W1-T9101"),
    fleet("2026-11-19T14:00:00.000Z", "coverage-501", "coverage-improve", "coverage.improvement.filed",
      { signature: "src/debt.ts", feedback_id: "fb-2026-11-19-coverage", files: ["src/debt.ts"] }, "measurement-cadence"),
    fleet("2026-11-19T15:00:00.000Z", "W1-T9102-1795431600000", "W1-T9102", "run.start", { provider: "claude", model: "sonnet" }),
  ];
  const dec = [
    ...operatorSessions(1, 9),
    ...taskRun("W1-T9201", "2026-12-02T10:00:00.000Z", "merged", 1),
    ...taskRun("W1-T9202", "2026-12-03T10:00:00.000Z", "blocked_ci", 0, 1),
    fleet("2026-12-04T00:00:00.000Z", "VERDICT-OUTCOME-1796342400000", "W1-T9001", "verdict_calibration.outcome",
      { head_sha: sha("a"), merge_sha: sha("2"), outcome: "reverted", window_days: 30 }, "measurement-cadence"),
    fleet("2026-12-05T09:30:00.000Z", "HAND-RUN-CENSUS-1796462400000", "hand-run-census", "hand_run.census_proposed",
      { ...proposals.find((row) => row.signature === recurringSignatures[0]), feedback_id: "fb-2026-12-05-hand-run" }, "measurement-cadence"),
    wipePair("2026-12-06T03:00:00.000Z", "W1-T9206", "merged"),
  ];
  const late = [
    ...operatorSessions(10, 12),
    replayed,
    ...taskRun("W1-T9301", "2026-12-11T10:00:00.000Z", "blocked_ci", 0, 1),
    ranRow("2026-12-12T08:40:00.000Z", 0.25, 0.4, 0.5),
    probe("2026-12-12T09:00:00.000Z", "W1-T9301"),
  ];
  const live = [replayed, ...taskRun("W1-T9401", "2026-12-13T08:00:00.000Z", "merged", 1), probe("2026-12-13T08:30:00.000Z", "W1-T9401")];

  writeFileSync(join(stateDir, ROTATIONS.old), gzipSync(ndjson(old)));
  writeFileSync(join(stateDir, ROTATIONS.nov), gzipSync(ndjson(nov)));
  writeFileSync(join(stateDir, ROTATIONS.dec), ndjson(dec));
  writeFileSync(join(stateDir, ROTATIONS.late), gzipSync(ndjson(late)));
  if (opts.unreadable) {
    // A rotation truncated mid-member: its gunzip fails, so every union read refuses.
    const whole = gzipSync(ndjson(taskRun("W1-T9250", "2026-12-07T10:00:00.000Z", "blocked_ci", 0)));
    writeFileSync(join(stateDir, "ledger.2026-12-08T00-00-00-000Z.ndjson.gz"), whole.subarray(0, Math.floor(whole.length / 2)));
  }
  writeFileSync(join(stateDir, "ledger.ndjson"), ndjson(live));
  return { root, stateDir, replayed, torn, nested, recurringSignatures };
}

interface Harness {
  opts: (patch?: Partial<MeasurementCadenceReportOpts>) => MeasurementCadenceReportOpts;
  run: (patch?: Partial<MeasurementCadenceReportOpts>) => Promise<{ result: MeasurementCadenceRunResult; written: Row[] }>;
}

/** The production call's shape (run-task.ts buildMeasurementCadenceDaemonHooks), with each writer collected. */
function harness(c: Corpus, t: TestContext, withCheckout: boolean): Harness {
  let checkoutDir: string | undefined;
  if (withCheckout) {
    const repo = gitRepo({ kind: "cadence-digests-checkout" });
    t.after(() => repo.cleanup());
    mkdirSync(join(repo.dir, "src", "lib"), { recursive: true });
    writeFileSync(join(repo.dir, "src", "lib", "lonely.ts"), "export function lonely() { return 1; }\n");
    repo.git("add", "src");
    repo.git("commit", "--quiet", "-m", "ship a lonely mechanism", "--date", "2026-11-02T03:04:05+01:00");
    checkoutDir = repo.dir;
  }
  let written: Row[] = [];
  const collect = (source: string) => (line: Row) => void written.push({ source, ...line });
  const capture = (source: string) => (_root: string, o: { raw: string }) => {
    written.push({ source, captured: o.raw });
    return { id: `fb-${source}` } as never;
  };
  const ledgerPath = join(c.stateDir, "ledger.ndjson");
  const opts = (patch: Partial<MeasurementCadenceReportOpts> = {}): MeasurementCadenceReportOpts => ({
    stateDir: c.stateDir, cwd: checkoutDir ?? c.root, checkoutDir, escalate: false, now: NOW,
    registryPath: join(c.root, "inbox-proposals.json"),
    gitLog: () => ({ dump: DUMP, ref: "fixture" }),
    writeLedgerLine: collect("cadence"),
    handRunCensus: { root: c.root, ledgerPath, runId: "COVERAGE-RUN", capture: capture("hand-run"),
      writeLedgerLine: (_path, line) => collect("hand-run")(line as Row) },
    coverageImprovement: { owner: "craigoley", repo: "remudero", root: c.root, ledgerPath, ledgerRunId: "COVERAGE-RUN",
      reader: () => ({ status: "read", lcovText: LCOV, workflowRunId: 501, headSha: "head-501", artifactId: 22, prNumber: 5 }),
      capture: capture("coverage"), writeLedgerLine: (_path, line) => collect("coverage")(line as Row) },
    knowledge: { taskFiles: () => new Map([["W1-T9101", ["src/lib/a.ts"]], ["W1-T9102", ["src/lib/a.ts"]], ["W1-T9103", ["test/a.test.ts"]],
      ["W1-T9201", ["src/lib/b.ts"]], ["W1-T9202", ["src/lib/b.ts"]], ["W1-T9301", ["scripts/c.mjs"]], ["W1-T9401", ["scripts/c.mjs"]]]),
    writeLedgerLine: collect("knowledge") },
    outcomes: { writeLedgerLine: collect("outcomes") },
    ...patch,
  });
  const run = async (patch: Partial<MeasurementCadenceReportOpts> = {}) => {
    written = [];
    // Each run starts from the same ship-date store, so its git lookups (and their row) repeat.
    rmSync(join(c.stateDir, "adoption-ship-dates.json"), { force: true });
    const result = await cadence.runMeasurementCadenceReportAsync(opts(patch));
    // Wall time is not part of the report.
    return { result, written: written.map((row) => ("git_lookup_ms" in row ? { ...row, git_lookup_ms: typeof row.git_lookup_ms } : row)) };
  };
  return { opts, run };
}

function countingFs(stateDir: string): { fs: LedgerGrepFsDeps; rotationReads: string[]; gunzips: () => number } {
  const rotationReads: string[] = [];
  let gunzips = 0;
  const fs: LedgerGrepFsDeps = {
    ...realLedgerFs,
    readFileSync: (path) => {
      if (dirname(path) === stateDir && rotationStampIso(basename(path)) !== undefined) rotationReads.push(basename(path));
      return realLedgerFs.readFileSync(path);
    },
    gunzipSync: (buf) => {
      gunzips += 1;
      return realLedgerFs.gunzipSync(buf);
    },
  };
  return { fs, rotationReads, gunzips: () => gunzips };
}

type DigestUnionBuilder = (stateDir: string, fsDeps?: LedgerGrepFsDeps) => MeasurementCadenceDigestUnion;

function digestUnionBuilder(): DigestUnionBuilder {
  const build = (cadence as unknown as Record<string, unknown>).measurementCadenceDigestUnion;
  assert.equal(typeof build, "function", "the report exports its digest seam");
  return build as DigestUnionBuilder;
}

interface RecordedCall { source: string; served: boolean; keep: boolean; sinceTs?: string }

/** The seam, recording each call the report makes through it. */
function recording(seam: MeasurementCadenceDigestUnion): { seam: MeasurementCadenceDigestUnion; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    seam: {
      counts: seam.counts,
      ledgerUnion: (dir, pattern, fsDeps, o) => {
        const source = pattern instanceof RegExp ? pattern.source : pattern;
        calls.push({ source, served: ALL_SERVED_SOURCES.includes(source), keep: o?.keep !== undefined, sinceTs: o?.sinceTs });
        return seam.ledgerUnion(dir, pattern, fsDeps, o);
      },
    },
  };
}

const digestNames = (stateDir: string): string[] =>
  existsSync(join(stateDir, HOLDER_DIR)) ? readdirSync(join(stateDir, HOLDER_DIR)).sort() : [];

const archivedRotations = (stateDir: string): string[] =>
  readdirSync(stateDir).filter((name) => rotationStampIso(name) !== undefined).sort();

/** The union a served read sees, its torn lines aside in order (a rotation's digest keeps them after its rows). */
function comparable(union: LedgerUnionResult): unknown {
  const parses = (line: string): boolean => {
    try {
      JSON.parse(line);
      return true;
    } catch {
      return false;
    }
  };
  return { ...union, matches: [...union.matches].sort(), parsedInOrder: union.matches.filter(parses) };
}

test("W1-T16867 criterion 1: a second cadence run answers every archived rotation of the served reads from its digest", async (t) => {
  const c = corpus(t);
  const h = harness(c, t, true);
  const rotations = archivedRotations(c.stateDir);
  assert.equal(rotations.length, 4);

  // The production call: no ledgerUnion, no injected seam.
  const first = await h.run();
  assert.deepEqual(digestNames(c.stateDir), rotations.map((name) => `${name}.json`),
    "the first run keeps one digest per archived rotation; without one, every served read parses every rotation again");
  const stamps = new Map(digestNames(c.stateDir).map((name) => {
    const s = statSync(join(c.stateDir, HOLDER_DIR, name));
    return [name, `${s.ino}:${s.mtimeMs}`];
  }));
  const second = await h.run();
  for (const [name, stamp] of stamps) {
    const s = statSync(join(c.stateDir, HOLDER_DIR, name));
    assert.equal(`${s.ino}:${s.mtimeMs}`, stamp, `${name}: an unchanged rotation is never parsed (and digested) again`);
  }
  assert.deepEqual(second, first);

  // The same production wiring, counted through the seam's own file system.
  const counted = countingFs(c.stateDir);
  const { seam, calls } = recording(digestUnionBuilder()(c.stateDir, counted.fs));
  const third = await h.run({ ledgerDigestUnion: seam } as Partial<MeasurementCadenceReportOpts>);
  assert.deepEqual(third, first);
  assert.deepEqual(counted.rotationReads, [], "no served read opens an archived rotation's own file");
  assert.equal(counted.gunzips(), 0);
  const served = calls.filter((call) => call.served && !call.keep);
  assert.deepEqual([...new Set(served.map((call) => call.source))].sort(), [...ALL_SERVED_SOURCES].sort(),
    "every served read (previous metrics, blocked-CI verdicts, outcomes, shape 4, wipe test, knowledge, hand-run proposals, coverage filings) goes through the seam");
  const opened = (call: RecordedCall): number => rotations.filter((name) =>
    call.sinceTs === undefined || Date.parse(rotationStampIso(name)!) >= Date.parse(call.sinceTs)).length;
  const knowledge = served.find((call) => call.sinceTs !== undefined);
  assert.equal(knowledge && opened(knowledge), 3, "positive control: the knowledge window skips the rotation stamped before it");
  const counts = seam.counts();
  assert.equal(counts.parsed, 0);
  assert.equal(counts.hits, served.reduce((sum, call) => sum + opened(call), 0),
    "each served read's archived rotations are digest hits, and nothing else is");
});

test("W1-T16867 criterion 2: plain reads, a digest-writing run and a digest-reading run give the same report and the same rows", async (t) => {
  for (const unreadable of [false, true]) {
    const c = corpus(t, { unreadable });
    const h = harness(c, t, true);
    const plain = await h.run({ ledgerUnion: resolveLedgerUnion });
    assert.deepEqual(digestNames(c.stateDir), [], "the plain run writes no digest");
    const writing = await h.run();
    assert.equal(digestNames(c.stateDir).length, 4, "the digest run keeps a digest for every readable rotation, and none for the unreadable one");
    const reading = await h.run();
    assert.deepEqual(writing.result, plain.result, `unreadable=${unreadable}: the digest-writing run reports as plain reads do`);
    assert.deepEqual(reading.result, plain.result, `unreadable=${unreadable}: the digest-reading run reports as plain reads do`);
    assert.deepEqual(writing.written, plain.written, `unreadable=${unreadable}: the digest-writing run writes the same rows`);
    assert.deepEqual(reading.written, plain.written, `unreadable=${unreadable}: the digest-reading run writes the same rows`);
    const steps = new Set(plain.written.map((row) => String(row.step ?? row.source)));

    if (!unreadable) {
      // Positive controls: the corpus reaches each served read, and its rows are counted once.
      const r = plain.result;
      assert.equal(r.verdictCalibration.totalVerdicts, 9, "the replayed verdict counts once and the torn and nested lines never");
      assert.equal(r.verdictCalibration.blockedCiCount, 5);
      assert.equal(r.verdictCalibration.delta_vs_previous, (5 / 9) - 0.4, "the newest measurement_cadence.ran row is the previous one");
      assert.equal(r.wipeTest?.factors.find((f) => f.factor === "learnings")?.status, "measured");
      assert.deepEqual(r.adoptionReport?.shape4Unmeasurable, []);
      assert.equal(r.knowledge?.status, "measured");
      assert.equal(r.knowledge?.gaps?.runs, 7, "the rotation before the window adds no run");
      assert.deepEqual(r.handRunCensus?.status === "measured" && r.handRunCensus.skippedDuplicateSignatures, [c.recurringSignatures[0]]);
      assert.equal(r.coverageImprovement?.producerAction, "skipped-duplicate");
      for (const step of ["verdict_calibration.outcome", "knowledge.measured", "measurement_cadence.ship_dates", "spend.per_merged_daily", "hand_run.census_proposed"]) {
        assert.ok(steps.has(step), `positive control: the run writes ${step}`);
      }
      assert.ok(!plain.written.some((row) => row.step === "verdict_calibration.outcome" && row.task_id === "W1-T9001"),
        "the recorded outcome is read back, so it is not written again");
    } else {
      // Every served read refuses the same way: one rotation could not be read.
      const r = plain.result;
      assert.match(r.verdictCalibration.refusedReason ?? "", /1 unreadable file/);
      assert.equal(r.wipeTest?.factors[0]?.status, "refused");
      assert.equal(r.knowledge?.status, "refused");
      assert.ok(!steps.has("verdict_calibration.outcome"), "an unreadable union writes no outcome row");
    }

    // Read by read: each served pattern answers as resolveLedgerUnion does, the torn line kept and the replay deduped.
    const seam = digestUnionBuilder()(c.stateDir);
    const knowledgeSince = new Date(NOW.getTime() - 30 * 86_400_000).toISOString();
    for (const source of ALL_SERVED_SOURCES) {
      for (const o of source.includes("learnings") ? [{ sinceTs: knowledgeSince }, {}] : [{}]) {
        const pattern = new RegExp(source);
        const expected = resolveLedgerUnion(c.stateDir, pattern, undefined, o);
        assert.deepEqual(comparable(seam.ledgerUnion(c.stateDir, pattern, undefined, o)), comparable(expected), `${source} ${JSON.stringify(o)}`);
        if (!unreadable && source === String.raw`"step":"verdict"`) {
          assert.ok(expected.matches.includes(c.torn) && expected.matches.includes(c.nested));
          assert.equal(expected.matches.filter((line) => line === c.replayed).length, 1);
        }
      }
    }
    assert.equal(seam.counts().parsed, 0, "the per-read comparison itself answered from the digests");
  }
});

test("W1-T16867 criterion 3: an unusable digest is parsed from its rotation, and a read the digest does not serve reads as before", async (t) => {
  const c = corpus(t);
  const h = harness(c, t, false);
  const plain = await h.run({ ledgerUnion: resolveLedgerUnion });
  await h.run();
  const digestPath = (rotation: string) => join(c.stateDir, HOLDER_DIR, `${rotation}.json`);
  assert.ok(existsSync(digestPath(ROTATIONS.nov)), "the production run keeps the rotation's digest");
  const valid = JSON.parse(readFileSync(digestPath(ROTATIONS.nov), "utf8")) as Row;
  assert.equal(valid.holder, "measurement-cadence-report");
  // A blocked_ci verdict no rotation holds: a digest that answered with it would move the blocked-CI share.
  const poison = JSON.stringify(fleet("2026-11-19T01:00:00.000Z", "W1-T9999-1", "W1-T9999", "verdict", { verdict: "blocked_ci" }));
  const read = valid.read as { rows: Row[]; torn: number; tornLines: string[] };
  const poisoned = { ...read, rows: [...read.rows, { line: poison }] };
  const cases: Array<[string, () => void]> = [
    ["missing", () => unlinkSync(digestPath(ROTATIONS.nov))],
    ["malformed JSON", () => writeFileSync(digestPath(ROTATIONS.nov), '{"schema":1,"holder":')],
    ["malformed rows", () => writeFileSync(digestPath(ROTATIONS.nov), JSON.stringify({ ...valid, read: { ...read, rows: [{ line: 7 }, { kept: poison }] } }))],
    ["another holder", () => writeFileSync(digestPath(ROTATIONS.nov), JSON.stringify({ ...valid, holder: "measurement-cadence", read: poisoned }))],
    ["another reducer version", () => writeFileSync(digestPath(ROTATIONS.nov), JSON.stringify({ ...valid, reducerVersion: "0", read: poisoned }))],
    ["another size or mtime", () => writeFileSync(digestPath(ROTATIONS.nov), JSON.stringify({ ...valid, key: "1:1", read: poisoned }))],
  ];
  for (const [name, spoil] of cases) {
    spoil();
    const counted = countingFs(c.stateDir);
    const seam = digestUnionBuilder()(c.stateDir, counted.fs);
    const spoiled = await h.run({ ledgerDigestUnion: seam } as Partial<MeasurementCadenceReportOpts>);
    assert.deepEqual(spoiled, plain, `${name}: the report is unchanged`);
    assert.deepEqual([...new Set(counted.rotationReads)], [ROTATIONS.nov], `${name}: only the rotation behind the unusable digest is read from its file`);
    writeFileSync(digestPath(ROTATIONS.nov), JSON.stringify(valid));
  }

  // A rotation whose size and mtime moved after its digest was written: the digest no longer answers for it.
  appendFileSync(join(c.stateDir, ROTATIONS.dec), `${JSON.stringify(taskRun("W1-T9203", "2026-12-09T10:00:00.000Z", "blocked_ci", 0).at(-1))}\n`);
  const grown = await h.run({ ledgerUnion: resolveLedgerUnion });
  assert.equal(grown.result.verdictCalibration.totalVerdicts, plain.result.verdictCalibration.totalVerdicts! + 1, "positive control: the new row is read");
  const counted = countingFs(c.stateDir);
  assert.deepEqual(await h.run({ ledgerDigestUnion: digestUnionBuilder()(c.stateDir, counted.fs) } as Partial<MeasurementCadenceReportOpts>), grown);
  assert.deepEqual([...new Set(counted.rotationReads)], [ROTATIONS.dec]);

  // Reads the digest does not serve go to resolveLedgerUnion unchanged and never touch the digests.
  const seam = digestUnionBuilder()(c.stateDir);
  const before = seam.counts();
  const verbCensus = (ledgerUnion: Parameters<typeof cadence.runVerbCensus>[0]["ledgerUnion"]) =>
    cadence.runVerbCensus({ checkoutDir: REPO_ROOT, stateDir: c.stateDir, ledgerUnion });
  const viaSeam = verbCensus(seam.ledgerUnion);
  assert.equal(viaSeam.status, "measured", "positive control: the verb census reads the corpus");
  assert.deepEqual(viaSeam, verbCensus(resolveLedgerUnion));
  // The operator census's own call: every row, through a keep tally.
  const tally = () => {
    const seen: string[] = [];
    return { seen, keep: (line: string) => (seen.push(line), line.includes('"actor":"operator_')) };
  };
  const [viaSeamTally, plainTally] = [tally(), tally()];
  const operators = seam.ledgerUnion(c.stateDir, /"step"\s*:/, undefined, { keep: viaSeamTally.keep });
  assert.ok(operators.ok && operators.matches.length === 48, "positive control: the operator census reads the corpus");
  assert.deepEqual(operators, resolveLedgerUnion(c.stateDir, /"step"\s*:/, undefined, { keep: plainTally.keep } as LedgerUnionOptions));
  assert.deepEqual(viaSeamTally.seen, plainTally.seen, "the keep tally sees every row, as before");
  const unserved: Array<[string | RegExp, LedgerGrepFsDeps | undefined, (LedgerUnionOptions & { keep?: (line: string) => boolean }) | undefined]> = [
    [/"step":"run\.start"/, undefined, undefined],
    ['"step":"verdict"', undefined, undefined],
    [/"step":"verdict"/, undefined, { step: "verdict" }],
    [/"step":"verdict"/, realLedgerFs, undefined],
    [/"step":"verdict"/i, undefined, undefined],
    [/"step":"verdict"/, undefined, { keep: () => true }],
  ];
  for (const [pattern, fsDeps, o] of unserved) {
    assert.deepEqual(seam.ledgerUnion(c.stateDir, pattern, fsDeps, o), resolveLedgerUnion(c.stateDir, pattern, fsDeps, o), String(pattern));
  }
  assert.deepEqual(seam.ledgerUnion(join(c.root, "elsewhere"), /"step":"verdict"/), resolveLedgerUnion(join(c.root, "elsewhere"), /"step":"verdict"/));
  assert.deepEqual(seam.counts(), before, "no unserved read consulted a digest");

  // In a whole run, the only reads that reach the seam without being served are the keep-tally census reads.
  const { seam: recorded, calls } = recording(digestUnionBuilder()(c.stateDir));
  await h.run({ ledgerDigestUnion: recorded } as Partial<MeasurementCadenceReportOpts>);
  assert.ok(calls.filter((call) => !call.served).every((call) => call.keep), JSON.stringify(calls.filter((call) => !call.served)));
  assert.ok(calls.some((call) => call.keep), "positive control: the operator census read went through the seam");
});

/** Rows the merge-history reads act on, added to an archived rotation before any run. */
function addMergeHistory(c: Corpus): void {
  const rows = [
    ...armed("W1-T9101", sha("d"), "2026-11-18T12:00:00.000Z", "full-pass"),
    fleet("2026-11-18T12:30:00.000Z", "FIX-1", "W1-T9101", "fix.resolved", { strike: 1 }, "fix"),
    fleet("2026-12-04T05:00:00.000Z", "DAEMON-1", "daemon", "ci.stalled", { pr: 24000 }, "daemon"),
    fleet("2026-12-05T05:00:00.000Z", "DAEMON-1", "daemon", "deploy.idle_ceiling_forced", { waited_ms: 7_200_000 }, "daemon"),
  ];
  appendFileSync(join(c.stateDir, ROTATIONS.dec), ndjson(rows));
}

test("W1-T19259: rule efficacy, verdict calibration and autonomy rate open no archived rotation once their digests are kept", async (t) => {
  const c = corpus(t);
  addMergeHistory(c);
  const h = harness(c, t, false);
  await h.run();
  assert.deepEqual(existsSync(join(c.stateDir, MERGE_HISTORY_DIR)) ? readdirSync(join(c.stateDir, MERGE_HISTORY_DIR)).sort() : [],
    archivedRotations(c.stateDir).map((name) => `${name}.json`));
  const counted = countingFs(c.stateDir);
  const { seam, calls } = recording(digestUnionBuilder()(c.stateDir, counted.fs));
  await h.run({ ledgerDigestUnion: seam } as Partial<MeasurementCadenceReportOpts>);
  assert.deepEqual(calls.map((call) => call.source).filter((source) => MERGE_HISTORY_SOURCES.includes(source)), MERGE_HISTORY_SOURCES,
    "each of the three steps asks through the digests, once");
  assert.deepEqual(counted.rotationReads, []);
  assert.equal(counted.gunzips(), 0);
});

test("W1-T19259: the three steps report from their digests what plain reads of the whole history report", async (t) => {
  for (const unreadable of [false, true]) {
    const c = corpus(t, { unreadable });
    addMergeHistory(c);
    const h = harness(c, t, false);
    const plain = await h.run({ ledgerUnion: resolveLedgerUnion });
    const writing = await h.run();
    const reading = await h.run();
    assert.equal(existsSync(join(c.stateDir, MERGE_HISTORY_DIR)), true, "the digests answered");
    for (const run of [writing, reading]) assert.deepEqual(run, plain, `unreadable=${unreadable}`);
    if (!unreadable) {
      assert.ok(plain.result.verdictCalibration.totalVerdicts! >= 4, "positive control: the armed rows are read");
      const union = digestUnionBuilder()(c.stateDir).ledgerUnion;
      const rules = ruleEfficacyReport(c.stateDir);
      assert.ok(rules.rules.some((rule) => rule.recurrences.length === 2), "positive control: both rule rows are read");
      assert.deepEqual(ruleEfficacyReport(c.stateDir, undefined, undefined, undefined, union), rules);
      const touches = mineAutonomyLedgerLines(c.stateDir).linesByTaskId;
      assert.ok(touches.get("W1-T9101")?.some((row) => row.step === "fix.resolved"), "positive control: the touch rows are read");
      assert.deepEqual(mineAutonomyLedgerLines(c.stateDir, undefined, undefined, union).linesByTaskId, touches);
      assert.deepEqual(mineVerdictRows(c.stateDir, undefined, union).rows, mineVerdictRows(c.stateDir).rows);
    }
  }
});

test("W1-T19259: the narrow reads keep their own digests, without the merge-history rows", async (t) => {
  const c = corpus(t);
  await harness(c, t, false).run();
  const rows = (dir: string) => readdirSync(join(c.stateDir, dir)).flatMap((name) =>
    ((JSON.parse(readFileSync(join(c.stateDir, dir, name), "utf8")) as { read: { rows: Array<{ line: string }> } }).read.rows.map((row) => row.line)));
  assert.ok(rows(MERGE_HISTORY_DIR).some((line) => line.includes('"step":"review.posted"')), "positive control");
  assert.ok(!rows(HOLDER_DIR).some((line) => line.includes('"step":"review.posted"')));
});
