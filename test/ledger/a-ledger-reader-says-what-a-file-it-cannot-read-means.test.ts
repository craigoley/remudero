/**
 * W1-T19746 — a reader of the ledger says what a file it cannot read means for its answer.
 *
 * The union readers never throw for such a file: they name it in `unread` and go on, and their `ok` stays true unless the
 * caller passed `refuseIncomplete`. So a new reader handles `unread`, passes `refuseIncomplete` or an `onUnread…` hook, or
 * is added here by a person who checked that a missing row can only repeat work or lower a figure, never permit an action.
 * @source-text-subject: src/ — this census reads which readers name an unread file.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findLedgerColdReaderSites } from "#src/lib/ledger-cold-readers.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** Readers that go on without a word, as counted on 2026-12-28: views, reports, learning, and lookups that only save repeated
 *  work. This list may only shrink. File to its {@link findLedgerColdReaderSites} names. */
const SILENT_READERS: Readonly<Record<string, string>> = {
  "src/cli/commands/review.ts": "fetchLifecycle withdrawArmIfVerdictRefusesAsync reviewClaimLost keptVerdictPosted",
  "src/lib/agent-view.ts": "panelLedgerRows",
  "src/lib/analytics-route.ts": "checkpointSource",
  "src/lib/approval-jobs.ts": "judgeApproval",
  "src/lib/autonomy.ts": "ledgerUnion",
  "src/lib/backlog-gardener.ts": "readBacklogLedgerRecords backlogGardenSpec",
  "src/lib/benchmark-cohort.ts": "manifest benchmarkCohortInputs",
  "src/lib/benchmark-run.ts": "reportSilentHostLocks",
  "src/lib/cash-invoice-reconcile.ts": "newestCostExport",
  "src/lib/ci-friction-gardener.ts": "readCiFrictionLedgerRecords",
  "src/lib/ci-risk-readout.ts": "readCiRiskRows",
  "src/lib/config-gardener.ts": "readConfigGardenLedgerRows buildConfigInventory",
  "src/lib/coverage-improvement.ts": "fetchMergedCoverageArtifact",
  "src/lib/daemon.ts": "recordAlertInboxItems",
  "src/lib/dispatch-claim.ts": "claimLedgerFiles readRunLedger reclaimSilentDispatchClaim sweepSilentDispatchClaims",
  "src/lib/escalation-catalogue.ts": "escalateOwnerMergeWait claimStallRows escalateTargetJobStalled",
  "src/lib/escalation-conversation.ts": "createEscalationConversationReader",
  "src/lib/field-trials-cross-lab-review.ts": "readCrossLabReviewLines",
  "src/lib/fix-routing-learner.ts": "readEvidence onAcceptedRecord readDispatchHistory",
  "src/lib/flake-incident-gardener.ts": "readFlakeIncidentRows",
  "src/lib/fleet-lane.ts": "noteOnlyQuestion triageFleetLane",
  "src/lib/flow-remedy-gardener.ts": "cheapFingerprint",
  "src/lib/follow-up-policy.ts": "readFollowUpHistory createFollowUpHistoryReader",
  "src/lib/impossible-canary.ts": "run",
  "src/lib/inbox-replay.ts": "classificationStates",
  "src/lib/incidents-view.ts": "legacy",
  "src/lib/isolation.ts": "onSelectionAssignment",
  "src/lib/ledger-compact.ts": "selectLedgerCompactionSources",
  "src/lib/ledger-evidence.ts": "recordedLedgerSteps",
  "src/lib/light-pass-open-pr-list.ts": "log",
  "src/lib/measurement-cadence.ts": "ledgerUnion readRangeSync latestMeasurementDetail",
  "src/lib/operator-agent.ts": "readOperatorAgentUnion",
  "src/lib/panel-graph.ts": "newestActivityRows",
  "src/lib/pr-open.ts": "previousRefusedOpen",
  "src/lib/pr-state.ts": "readLedger",
  "src/lib/procedures-command.ts": "stateDir",
  "src/lib/progress-watchdog-drain-memo.ts": "readRecentFixRounds",
  "src/lib/quiet-worker-watchdog.ts": "readRangeSync",
  "src/lib/read-only-inspection.ts": "readOnlyInspectionCommand",
  "src/lib/retro.ts": "readRetroLedgerNdjson",
  "src/lib/review-reasons-mirror.ts": "mirrorReviewReasons",
  "src/lib/review-triage.ts": "readReviewTriageLines",
  "src/lib/review.ts": "readLiveLedgerRecords proofDurationP90s priorPostedReviewRow priorHeadReviewRows",
  "src/lib/reviewer-calibration.ts": "readCalibrationIdle readCalibrationAttemptRows",
  "src/lib/reviewer-duration-tail.ts": "reviewerTailHistory",
  "src/lib/reviewer-health.ts": "readReviewerHealthRows createReadStream",
  "src/lib/rule-efficacy.ts": "ledgerUnion",
  "src/lib/scout-gardener.ts": "scoutGardenSpec",
  "src/lib/shared-run-failure.ts": "escalateSharedRunFailure",
  "src/lib/skill-workshop.ts": "closeSkillDraft recheckSkillRetirement",
  "src/lib/status.ts": "readMergeCreditedTaskIds load",
  "src/lib/stuck-state-gardener.ts": "readStuckStateRows",
  "src/lib/sweep.ts": "createPriorReviewArchiveReader contradictoryPrior terminalArchiveSignature",
  "src/lib/task-dispatch-hold.ts": "emitterRecordsPlanOnlyFiling",
  "src/lib/verdict-calibration.ts": "ledgerUnion",
  "src/lib/wipe-test.ts": "readWipeTestPairRowsAsync",
  "src/run-task.ts": "ledgerCorpusFiles authorityCommand creditedProofVisibility readRetroTriggerLedger runDigestCadence wipeTestSandboxFetchDurations projectDispatchLedgerRow rowsWithArchivedVerifyHumanVerdicts rowsWithArchivedVerifyHumanVerdictsAsync releaseLedgerLines",
};

/** Gates that go on without their data because a person ruled so. Each names the ruling's own test. */
const OPEN_BY_RULING = [
  { gate: "declaredInstanceMode", file: "src/lib/instance-mode.ts", suite: "test/sweep/a-shadow-instance-arms-and-merges-nothing-on-any-lane.test.ts",
    test: "W1-T13698 criterion 3: a seam that cannot read the instance mode is read as live and says so, never as shadow",
    why: "One broken registry file would otherwise stop every merge. It matters when a new repository starts in shadow mode: check that its row can be read before its first pull request." },
  { gate: "judgeUnavailableAction: \"proceed\"", file: "src/cli/commands/run-task-verb.ts", suite: "test/risk-judge-wiring.test.ts",
    test: "judgeUnavailableAction", why: "A risk judge that was asked and cannot answer leaves the fixed rules in charge." },
  { gate: "Absent means not capped", file: "src/lib/review.ts", suite: "test/capped-verdict-never-arms.test.ts",
    test: "F5: a ledger line predating the capped field still ARMS — absent means NOT capped", why: "Rows older than the field stay valid." },
  { gate: "Deliberate fail-open: an unreadable preference marker", file: "src/lib/dispatch-governor.ts", suite: "test/quiet-hours-dispatch-gate.test.ts",
    test: "W1-T2655: an unreadable quiet-hours read fails open and admits dispatch", why: "Quiet hours are a preference, not a limit." },
] as const;

const TOP_LEVEL = /^(?:export |async |function |const |let |class )/;

/** The top-level declaration around `line` (1-based), without its comments. */
function declarationAt(lines: readonly string[], line: number): string {
  let from = line - 1;
  while (from > 0 && !TOP_LEVEL.test(lines[from] ?? "")) from -= 1;
  let to = line - 1;
  while (to < lines.length - 1 && !/^[}\])]/.test(lines[to] ?? "") && !(to === from && /;\s*$/.test(lines[to] ?? ""))) to += 1;
  return lines.slice(from, to + 1).filter((text) => !/^\s*(?:\*|\/[/*])/.test(text)).join("\n");
}

/** Every reader under `root`'s src/ whose declaration never speaks of an unread file and that `listed` does not name. */
function undeclaredSilentReaders(root: string, listed: Readonly<Record<string, string>>): string[] {
  const text = new Map<string, string[]>();
  const found = findLedgerColdReaderSites(root).filter(({ file, site, line }) => {
    if (!file.startsWith("src/") || listed[file]?.split(" ").includes(site)) return false;
    const lines = text.get(file) ?? readFileSync(join(root, file), "utf8").split("\n");
    text.set(file, lines);
    return !/unread|refuseIncomplete/i.test(declarationAt(lines, line));
  });
  return [...new Set(found.map(({ file, site }) => `${file} ${site}`))];
}

function staleSilentReaderNames(root: string, listed: Readonly<Record<string, string>>): string[] {
  const found = new Set(findLedgerColdReaderSites(root).map(({ file, site }) => `${file} ${site}`));
  return Object.entries(listed).flatMap(([file, names]) =>
    names.split(" ").map((name) => `${file} ${name}`).filter((name) => !found.has(name)));
}

test("W1-T20562 criterion 1: every silent-reader allowlist entry names a site the cold-reader census finds", () => {
  assert.deepEqual(staleSilentReaderNames(REPO_ROOT, SILENT_READERS), []);
});

test("W1-T20562 criterion 3: the run-task.ts silent-reader entry keeps its other names", () => {
  assert.deepEqual(SILENT_READERS["src/run-task.ts"].split(" "), [
    "ledgerCorpusFiles", "authorityCommand", "creditedProofVisibility", "readRetroTriggerLedger",
    "runDigestCadence", "wipeTestSandboxFetchDurations", "projectDispatchLedgerRow",
    "rowsWithArchivedVerifyHumanVerdicts", "rowsWithArchivedVerifyHumanVerdictsAsync", "releaseLedgerLines",
  ]);
});

test("W1-T19746: every new ledger reader says what a file it cannot read means for its answer", () => {
  assert.deepEqual(undeclaredSilentReaders(REPO_ROOT, SILENT_READERS), [],
    "handle `unread`, or pass `refuseIncomplete` or an `onUnread…` hook: without them `ok` is true although rows are missing");
  assert.ok(undeclaredSilentReaders(REPO_ROOT, {}).length > 50, "control: the census sees the readers that say nothing");
});

test("W1-T19746: a reader that only asks `ok` is named, and one that refuses an incomplete read is not", (t) => {
  const { dir } = ownedFixtureDir(t, "silent-reader");
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "scripts"));
  const reader = (options: string) => `export function holdsMerge(dir) {\n  // An unread file is a trap.\n  const read = readLedgerUnionRecordsSync(dir, { ${options} });\n  return read.ok && read.rows.length > 0;\n}\n`;
  writeFileSync(join(dir, "src", "gate.ts"), reader('step: "hold"'));
  assert.deepEqual(undeclaredSilentReaders(dir, {}), ["src/gate.ts holdsMerge"]);
  assert.deepEqual(undeclaredSilentReaders(dir, { "src/gate.ts": "holdsMerge" }), []);
  writeFileSync(join(dir, "src", "gate.ts"), reader('step: "hold", refuseIncomplete: true'));
  assert.deepEqual(undeclaredSilentReaders(dir, {}), []);
});

test("W1-T19746: a gate that goes on without its data names the ruling and the test that holds it", () => {
  for (const { gate, file, suite, test: title, why } of OPEN_BY_RULING) {
    assert.ok(readFileSync(join(REPO_ROOT, file), "utf8").includes(gate), `${file} no longer holds ${gate}: ${why}`);
    assert.ok(readFileSync(join(REPO_ROOT, suite), "utf8").includes(title), `${suite} no longer holds the test of ${gate}: ${why}`);
  }
});
