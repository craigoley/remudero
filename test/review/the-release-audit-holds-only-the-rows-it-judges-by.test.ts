import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import type { Config } from "#src/lib/config.js";
import { buildMeasurementCadenceRow, measurementCadenceChildMain, noteMeasurementCadencePhase, readMeasurementCadenceCompletions, runMeasurementCadenceReportAsync, type MeasurementCadenceRunResult } from "#src/lib/measurement-cadence.js";
import { createCreditScanMemo, creditScanDigests, readLedgerUnionBounded, readMergeCreditedTaskIds, readMergeCreditedTaskIdsAsync } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { auditMachineReleases, EMPTY_RELEASE_AUDIT_STATE, isReleaseAuditLine, RELEASE_AUDIT_MIN_RELEASES, runReleaseAudit } from "#src/lib/verify-human-release.js";
import { buildMeasurementCadenceDaemonHooks, defaultVerifyHumanCadenceResult, rowsWithArchivedVerifyHumanVerdictsAsync, stageInboxProposalOnce } from "#test/helpers/run-task-test.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const NOISE = "fixture.noise";
const at = (hour: number): string => `2026-12-25T${String(hour).padStart(2, "0")}:00:00.000Z`;
const row = (step: string, task: string, hour: number, extra: Row = {}): Row => ({ ts: at(hour), run_id: `R-${task}`, task_id: task, step, ...extra });

/** One row of each kind the audit judges by, and what the audit says of them. */
const JUDGED: Row[] = [
  row("ratify.approved", "A", 1, { author_class: "machine" }), row("ratify.approved", "B", 1, { author_class: "machine" }),
  row("verify_human.release_escalated", "C", 1), row("verdict", "A", 3, { verdict: "blocked_ci" }), row("verdict.merged", "B", 3),
  row("verdict", "D", 3, { verdict: "merged" }), row("verdict.merged", "E", 3), row("verdict", "F", 3, { verdict: "no_pr" }),
];
/** Rows of other steps, half of them with the same words in other fields, as the fleet's ledger has them. */
const OTHERS: Row[] = Array.from({ length: 400 }, (_, i) => row(i % 2 ? NOISE : `${NOISE}.alike`, `N${i}`, 2, { author_class: "machine",
  text: "x".repeat(200), ...(i % 2 ? {} : { verdict: "merged", reason: "verdict", copied: '"step":"verdict.merged"' }) }));

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}release-audit-rows-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A fleet state root whose rows sit in an archive, beside an archive that cannot be read. */
function fleet(t: TestContext): { root: string; checkout: string; ledger: string } {
  const root = scratch(t), checkout = join(root, "remudero"), state = join(root, "state");
  for (const dir of [join(checkout, "plan", "tasks.d"), join(checkout, ".remudero"), state]) mkdirSync(dir, { recursive: true });
  copyFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), join(checkout, ".remudero", "mounts.yaml"));
  // No parked record, so no judge is ever started.
  writeFileSync(join(checkout, "plan", "tasks.yaml"), "- id: W1-T9002\n  title: t\n  repo: remudero\n  type: implement\n  verify: auto\n  status: queued\n  depends_on: []\n");
  const lines = [...OTHERS, ...JUDGED].map((r) => JSON.stringify(r));
  writeFileSync(join(state, "ledger.2026-12-25T06-00-00-000Z.ndjson.gz"), gzipSync(`${lines.join("\n")}\n{"step":"verdict","torn\n`));
  writeFileSync(join(state, "ledger.2026-12-25T05-00-00-000Z.ndjson.gz"), "not a gzip file");
  writeFileSync(join(state, "ledger.ndjson"), `${JSON.stringify(row("fixture.live", "L", 7))}\n`);
  return { root, checkout, ledger: join(state, "ledger.ndjson") };
}

test("W1-T19056: the release audit holds none of the week's other rows and gives the same answer", async (t) => {
  const { root, checkout, ledger } = fleet(t);
  const whole = auditMachineReleases(readLedgerUnionBounded(ledger));
  assert.equal(whole.audit.releases, 2, "the fixture's rows reach the audit");
  // The archive's manifest is built once from every line, one at a time. Built here, it is no part of what the run parses.
  await rowsWithArchivedVerifyHumanVerdictsAsync(ledger, []);
  const parse = JSON.parse;
  const statePath = join(root, "state", "measurement-cadence-child.json");
  // An earlier reader of the same run parses the lookalikes too, so those count from the audit's own step on.
  const auditing = (): boolean => readFileSync(statePath, "utf8").includes('"release_audit"');
  const parsed = { other: 0, alike: 0 };
  JSON.parse = ((text: string, ...rest: []) => {
    const value = parse(text, ...rest) as unknown;
    const step = (value as Row | null)?.step;
    if (step === NOISE) parsed.other += 1;
    if (step === `${NOISE}.alike` && auditing()) parsed.alike += 1;
    return value;
  }) as typeof JSON.parse;
  t.after(() => { JSON.parse = parse; });
  let result: Awaited<ReturnType<typeof defaultVerifyHumanCadenceResult>> | undefined;
  await measurementCadenceChildMain(statePath, "RUN-AUDIT", async () => {
    result = await defaultVerifyHumanCadenceResult(checkout, { claudeBin: "/unused", root } as Config, "VH-TEST");
    return {} as MeasurementCadenceRunResult;
  });
  JSON.parse = parse;
  assert.notEqual(result?.status, "refused", result?.refusedReason);
  assert.deepEqual(parsed, { other: 0, alike: OTHERS.length / 2 },
    "a row of another step is dropped as text; one that carries a judged step's name is parsed once, to be dropped");
  assert.deepEqual(readLedgerUnionBounded(ledger, { keep: isReleaseAuditLine }), JUDGED, "the audit is handed its own rows and no others");
  const { releases, escalations, merged, failed, alerts } = whole.audit;
  assert.deepEqual(result?.releaseAudit, { releases, escalations, merged, failed, alerts: alerts.map((a) => a.kind), unreadArchives: 1 });
  assert.deepEqual(parse(readFileSync(join(root, "state", "verify-human-release-audit.json"), "utf8")), whole.state);
  const recorded = parse(readFileSync(statePath, "utf8")) as { phase?: { verb: string } };
  assert.equal(recorded.phase?.verb, "release_audit", "a run that dies here names the audit");
});

test("W1-T19056: the audit judges by the rows its filter lets through and by no other", () => {
  const whole = auditMachineReleases([...OTHERS, ...JUDGED]);
  for (const judged of JUDGED) {
    assert.equal(isReleaseAuditLine(JSON.stringify(judged)), true, String(judged.step));
    assert.notDeepEqual(auditMachineReleases(JUDGED.filter((r) => r !== judged)), whole, `${String(judged.step)} of ${String(judged.task_id)} counts`);
  }
  assert.deepEqual(auditMachineReleases(JUDGED), whole, "the others count for nothing");
  for (const line of [JSON.stringify(OTHERS[0]), '{"step":"verdict","torn', 'null "verdict"', JSON.stringify({ reason: "verdict" })]) assert.equal(isReleaseAuditLine(line), false, line);
});

test("W1-T19056: a finished run's row holds the highest memory of each step", async (t) => {
  const statePath = join(scratch(t), "measurement-cadence-child.json");
  // The committed heap at each boundary, which is the end of the step before it.
  const heap = [100, 700, 300, 250];
  let reads = 0;
  const committedBytes = (): number => heap[Math.min(reads++, heap.length - 1)]! * 1024 * 1024;
  await measurementCadenceChildMain(statePath, "RUN-STEPS", async () => {
    for (const step of ["first", "second", "third"]) noteMeasurementCadencePhase(step);
    return { ruleEfficacy: "kept" } as unknown as MeasurementCadenceRunResult;
  }, { committedBytes, everyMs: 60_000 });
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { result: MeasurementCadenceRunResult };
  assert.deepEqual(buildMeasurementCadenceRow(state.result), { rule_efficacy: "kept", step_heap_peak_mb: { first: 700, second: 300, third: 250 } });
});

test("W1-T19056: a run that ends before its report names the step it was in and the memory of the steps before", async (t) => {
  const root = scratch(t), statePath = join(root, "state", "measurement-cadence-child.json");
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "ledger.ndjson"), "");
  const hooks = buildMeasurementCadenceDaemonHooks({
    config: { root } as Config, now: () => new Date(at(9)), modelTrials: [],
    verifyHumanCadenceResult: async () => ({}) as Awaited<ReturnType<typeof defaultVerifyHumanCadenceResult>>,
    successorWatch: async () => { throw new Error("the run ends here"); },
  });
  assert.equal(await measurementCadenceChildMain(statePath, "RUN-ENDS", hooks.runMeasurementCadence), 1);
  const { phase, error } = JSON.parse(readFileSync(statePath, "utf8")) as { error: string; phase: { verb: string; stepPeaksMb: Record<string, number> } };
  assert.equal(error, "the run ends here");
  assert.equal(phase.verb, "successor_watch");
  assert.deepEqual(Object.keys(phase.stepPeaksMb), ["routing_experiment_results", "model_trial_results", "routing_policy_estimates", "cost_export", "verify_human"]);
  assert.ok(Object.values(phase.stepPeaksMb).every((mb) => mb > 0));
});

const stepRows = (stateDir: string): Row[] => readFileSync(join(stateDir, "ledger.ndjson"), "utf8").trim().split("\n")
  .map((line) => JSON.parse(line) as Row).filter((row) => row.step === "measurement_cadence.step_ended");

test("W1-T19228: each step of a measurement run writes how long it took as it ends, before the run does", async (t) => {
  const stateDir = scratch(t), statePath = join(stateDir, "measurement-cadence-child.json");
  writeFileSync(statePath, JSON.stringify({ runId: "RUN-TIMES", pid: 7, attempt: 2, startedAt: at(1), status: "running" }));
  let seenDuringSecond: Row[] = [];
  assert.equal(await measurementCadenceChildMain(statePath, "RUN-TIMES", async () => {
    noteMeasurementCadencePhase("first");
    await new Promise((resolve) => setTimeout(resolve, 60));
    noteMeasurementCadencePhase("second");
    seenDuringSecond = stepRows(stateDir);
    throw new Error("the run ends here");
  }, { committedBytes: () => 300 * 1024 * 1024, everyMs: 60_000 }), 1);
  assert.deepEqual(seenDuringSecond.map((row) => [row.run_id, row.attempt, row.kind, row.outcome, row.heap_peak_mb]), [["RUN-TIMES", 2, "first", "ended", 300]]);
  assert.ok(Number(seenDuringSecond[0]!.duration_ms) >= 50, `first took ${String(seenDuringSecond[0]!.duration_ms)} ms`);
  assert.deepEqual(stepRows(stateDir).map((row) => [row.kind, row.outcome]), [["first", "ended"], ["second", "failed"]]);
});

test("W1-T19228: a step row that cannot be written costs the row and never the run", async (t) => {
  const stateDir = scratch(t), statePath = join(stateDir, "measurement-cadence-child.json");
  mkdirSync(join(stateDir, "ledger.ndjson"));
  assert.equal(await measurementCadenceChildMain(statePath, "RUN-NO-LOG", async () => {
    noteMeasurementCadencePhase("only");
    return { ruleEfficacy: "kept" } as unknown as MeasurementCadenceRunResult;
  }), 0);
  assert.equal((JSON.parse(readFileSync(statePath, "utf8")) as { status: string }).status, "done");
});

test("W1-T19228: a finished run counts as finished when steps follow its report", async (t) => {
  const stateDir = scratch(t), statePath = join(stateDir, "measurement-cadence-child.json");
  const runId = `MEASUREMENT-CADENCE-CHILD-${Date.now() - 1000}`, startedAt = new Date().toISOString();
  writeFileSync(statePath, JSON.stringify({ runId, pid: 7, attempt: 1, startedAt, status: "running" }));
  await measurementCadenceChildMain(statePath, runId, async () => {
    for (const step of ["knowledge", "spend_per_merged", "shadow_pairs"]) noteMeasurementCadencePhase(step);
    return { knowledge: { status: "measured" } } as unknown as MeasurementCadenceRunResult;
  });
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { phase: { stepStartedAt: Record<string, string> } };
  assert.deepEqual(await readMeasurementCadenceCompletions(stateDir), [{ runId, pid: 7, attempt: 1, startedAt, reportedAt: state.phase.stepStartedAt.spend_per_merged }]);
});

test("W1-T19228: the refusal grouping is a step of its own", async (t) => {
  const stateDir = scratch(t), statePath = join(stateDir, "measurement-cadence-child.json");
  await measurementCadenceChildMain(statePath, "RUN-GROUPS", () => runMeasurementCadenceReportAsync({
    cwd: stateDir, stateDir, now: new Date(at(9)), escalate: true, gitLog: () => ({ dump: "", ref: "fixture" }),
    refusalClusters: { rows: async () => { throw new Error("no history in this fixture"); }, shards: async () => [], judge: async () => "",
      openIssues: async () => [], escalate: async () => "" },
  }));
  assert.ok(stepRows(stateDir).some((row) => row.kind === "refusal_clusters"), JSON.stringify(stepRows(stateDir).map((row) => row.kind)));
});

/** The audit's own row, as the measurement run writes it. */
async function auditRow(fixture: ReturnType<typeof fleet>): Promise<Row> {
  const { root, checkout, ledger } = fixture;
  const result = await defaultVerifyHumanCadenceResult(checkout, { claudeBin: "/unused", root } as Config, "VH-TEST");
  assert.notEqual(result.status, "refused", result.refusedReason);
  const rows = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row).filter((r) => r.step === "verify_human.release_audit");
  assert.equal(rows.length, 1);
  assert.equal(result.releaseAudit?.unreadArchives, rows[0]!.unread_archives, "the run's own result carries the same number");
  const { ts: _ts, ...said } = rows[0]!;
  return said;
}

test("W1-T19160: an audit that could not read an archive says incomplete and how many, and a full read says complete", async (t) => {
  const damaged = fleet(t), sound = fleet(t);
  writeFileSync(join(sound.root, "state", "ledger.2026-12-25T05-00-00-000Z.ndjson.gz"), gzipSync(`${JSON.stringify(row(NOISE, "Q", 1))}\n`));
  const incomplete = await auditRow(damaged), complete = await auditRow(sound);
  assert.deepEqual([incomplete.coverage, incomplete.unread_archives], ["incomplete", 1]);
  assert.deepEqual([complete.coverage, complete.unread_archives], ["complete", 0]);
  assert.deepEqual({ ...incomplete, coverage: "complete", unread_archives: 0 }, complete, "what was read is judged the same either way");
});

test("W1-T19160: an alert from an incomplete audit is raised all the same and names the gap", (t) => {
  const rows = Array.from({ length: RELEASE_AUDIT_MIN_RELEASES }, (_, i) => row("ratify.approved", `T${i}`, 1, { author_class: "machine" }));
  const [alert] = auditMachineReleases(rows).audit.alerts;
  const gap = " This count is incomplete: 2 ledger archive(s) of the week could not be read.";
  // The once-only stager that the measurement run uses, so an alert that is already open is met here as it is there.
  const audits = (...unread: number[]): { open: Array<{ id: string; summary: string }>; coverage: unknown[] } => {
    const registry = join(fleet(t).root, "state", "inbox-proposals.json"), coverage: unknown[] = [];
    for (const unreadArchives of unread) {
      runReleaseAudit(rows, { unreadArchives, runId: "AUDIT", appendRow: (r) => void coverage.push(r.coverage),
        stageProposal: (proposal) => void stageInboxProposalOnce(registry, proposal),
        readState: () => EMPTY_RELEASE_AUDIT_STATE, writeState: () => {} });
    }
    const { proposals } = JSON.parse(readFileSync(registry, "utf8")) as { proposals: Array<{ id: string; summary: string }> };
    return { open: proposals.map(({ id, summary }) => ({ id, summary })), coverage };
  };
  const id = `verify-human-release-audit-${alert!.kind}`;
  assert.deepEqual(audits(2), { open: [{ id, summary: alert!.detail + gap }], coverage: ["incomplete"] });
  assert.deepEqual(audits(0, 2), { open: [{ id, summary: alert!.detail }], coverage: ["complete", "incomplete"] },
    "an open alert keeps the text of the complete audit that raised it, and the later audit's row names its own gap");
});

test("W1-T19275: the verify-human step keeps each archive's merge credit and verdicts for the next run, and names its parts", async (t) => {
  const { root, checkout, ledger } = fleet(t), state = join(root, "state");
  const judged = row("verify_human.judged", "H", 4, { observed_state: "H@1", judge_decision: "backlog", judge_reason: "later" });
  const archive = join(state, "ledger.2026-12-25T04-00-00-000Z.ndjson.gz");
  writeFileSync(archive, gzipSync([...OTHERS, judged, row("verdict.merged", "K", 4, { verdict: "merged" })].map((r) => JSON.stringify(r)).join("\n")));
  const whole = new Date(at(5));
  utimesSync(archive, whole, whole);
  const credited = [...readMergeCreditedTaskIds(ledger).credited].sort();
  assert.ok(credited.includes("K") && credited.includes("B"), "the fixture's merges are credited");
  await measurementCadenceChildMain(join(state, "measurement-cadence-child.json"), "RUN-PARTS", async () => {
    const result = await defaultVerifyHumanCadenceResult(checkout, { claudeBin: "/unused", root } as Config, "VH-TEST");
    assert.notEqual(result.status, "refused", result.refusedReason);
    return {} as MeasurementCadenceRunResult;
  });
  assert.deepEqual(stepRows(state).map((r) => r.kind), ["verify_human_verdicts", "verify_human_credit", "verify_human_shards", "verify_human_rules", "verify_human_judge", "release_audit"]);
  // The same name, size and time with nothing readable in it: only what the run kept can answer from here.
  writeFileSync(archive, "x".repeat(statSync(archive).size));
  utimesSync(archive, whole, whole);
  assert.deepEqual(await rowsWithArchivedVerifyHumanVerdictsAsync(ledger, []), [judged]);
  const next = readMergeCreditedTaskIds(ledger, { rotationRecords: creditScanDigests(state) });
  assert.deepEqual([...next.credited].sort(), credited, "the next run credits the same tasks from the kept rows");
  const daemon = await readMergeCreditedTaskIdsAsync(ledger, { memo: createCreditScanMemo() });
  assert.deepEqual([[...daemon.credited].sort(), daemon.digestHits > 0], [credited, true], "and so does the daemon's own scan, which fills the same rows");
});
