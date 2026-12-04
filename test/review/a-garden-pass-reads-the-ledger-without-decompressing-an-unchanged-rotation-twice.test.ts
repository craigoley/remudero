import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import { daemonEvidenceCoverageInput, runEvidenceCoverageGardener, type EvidenceCoverageFollowup } from "#src/lib/evidence-coverage-gardener.js";
import { runGardenAsync } from "#src/lib/gardener.js";
import { createGardenerRuntimeWriter } from "#src/lib/gardener-runtime.js";
import { ledgerRotationEntries, readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { QUEUE_JUDGE_SCORECARD_STEP, queueJudgeGardenSpec, type QueueJudgeSources } from "#src/lib/queue-judge-gardener.js";
import { parseReviewReplaySample, refreshReviewReplaySample, REVIEW_REPLAY_SAMPLE_PATH, reviewReplayGardenSpec } from "#src/lib/review-replay-sample.js";
import { emptyReviewerHealthState, reviewerHealthStatePath, saveReviewerHealthState } from "#src/lib/reviewer-health.js";
import { GARDENER_ORIGIN_ENV } from "#src/lib/worker-containment.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const archivedAt = "2026-11-29T00:00:00.000Z";
const now = Date.parse("2026-12-01T00:00:00.000Z");
const recorded = parseReviewReplaySample(readFileSync(join(REPO_ROOT, REVIEW_REPLAY_SAMPLE_PATH), "utf8")).rows
  .slice(0, 3).map(row => ({ step: "review.replay_input", ...row }));
const revision = "test-generator";

function reviewFixture(t: TestContext) {
  const root = ownedFixtureDir(t, "garden-review-ledger").dir;
  const stateDir = join(root, "state");
  const ledger = writeLedger([recorded[0]!], { dir: stateDir, rotations: [
    { at: archivedAt, gz: true, rows: [recorded[0]!, recorded[1]!] },
    { at: "2026-11-30T00:00:00.000Z", rows: [recorded[2]!] },
  ] });
  saveReviewerHealthState(reviewerHealthStatePath(stateDir), {
    ...emptyReviewerHealthState(), cursor: { liveOffset: 0 }, seededAt: archivedAt,
  });
  return { ...ledger, root, stateDir };
}

function reviewChild(root: string, stateDir: string, generatorRevision: string) {
  refreshReviewReplaySample({ stateDir, root, generatorRevision, readLedger: readLedgerUnionRecordsSync });
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import { basename } from "node:path";
    import { runGardenAsync } from "#src/lib/gardener.js";
    import { ledgerRotationEntries, realLedgerFs } from "#src/lib/ledger-union.js";
    import { reviewReplayGardenSpec } from "#src/lib/review-replay-sample.js";
    const [repoRoot, stateDir, revision] = process.argv.slice(1);
    const archiveReads = [], log = [];
    let gunzips = 0, bytes = 0;
    const readFile = realLedgerFs.readFileSync;
    const gunzip = realLedgerFs.gunzipSync;
    realLedgerFs.readFileSync = path => {
      if (ledgerRotationEntries([basename(path)], stateDir).length) archiveReads.push(path);
      const contents = readFile(path);
      bytes += contents.length;
      return contents;
    };
    realLedgerFs.gunzipSync = contents => { gunzips++; return gunzip(contents); };
    const deps = {
      repoRoot, stateDir,
      openWorkspace: () => { throw new Error("a matching sample opens no checkout"); },
      log: (step, fields) => log.push({ step, ...fields }),
    };
    await runGardenAsync(reviewReplayGardenSpec(deps, () => revision), deps);
    process.stdout.write(JSON.stringify({ archiveReads, gunzips, bytes, log }));
  `, root, stateDir, generatorRevision], {
    cwd: REPO_ROOT, env: { ...process.env, NODE_V8_COVERAGE: "" }, encoding: "utf8",
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as {
    archiveReads: string[]; gunzips: number; bytes: number; log: Array<Record<string, unknown>>;
  };
}

test("W1-T13973 criterion 1: separate review-replay processes only open newly seen rotations", (t) => {
  const { root, stateDir } = reviewFixture(t);
  const first = reviewChild(root, stateDir, revision);
  assert.equal(first.archiveReads.length, 2);
  assert.equal(first.gunzips, 1);
  const second = reviewChild(root, stateDir, revision + "-next");
  assert.deepEqual(second.archiveReads, []);
  assert.equal(second.gunzips, 0);

  const at = "2026-11-30T12:00:00.000Z";
  writeLedger([recorded[0]!], { dir: stateDir, rotations: [{ at, gz: true, rows: [recorded[1]!] }] });
  const third = reviewChild(root, stateDir, revision + "-third");
  assert.equal(third.gunzips, 1);
  assert.deepEqual(third.archiveReads, [join(stateDir, `ledger.${at.replace(/[:.]/g, "-")}.ndjson.gz`)]);
});

function coverageFixture(t: TestContext) {
  const root = ownedFixtureDir(t, "garden-evidence-ledger").dir;
  const current = Array.from({ length: 40 }, (_, i) => ({
    ts: archivedAt, step: "worker.attempt", model: "fixture-model", lane: "review", run_id: `fixture-${i}`,
  }));
  const ledger = writeLedger([current[0]!], { dir: root, rotations: [
    { at: archivedAt, gz: true, rows: current },
    { at: "2026-11-01T00:00:00.000Z", gz: true, rows: [] },
  ] });
  return { ...ledger, root };
}

function runCoverage(root: string, at: number, base = false) {
  const filings: EvidenceCoverageFollowup[] = [];
  const log: Array<Record<string, unknown>> = [];
  const deps = daemonEvidenceCoverageInput({ stateDir: root, root, log: (step, fields) => log.push({ step, ...fields }) });
  const result = runEvidenceCoverageGardener({
    ...deps, clock: fixedClock(at), file: filing => { filings.push(filing); },
    ...(base ? { readRows: (sinceTs: string) => {
      const read = readLedgerUnionRecordsSync(root, { sinceTs, step: ["run.start", "worker.assignment", "worker.attempt", "verdict"], refuseIncomplete: true });
      return read.ok ? { ok: true, rows: read.rows } : { ok: false, reason: `ledger union incomplete: ${read.unread.length} unread` };
    } } : {}),
  });
  return { result, filings, row: log.find(event => event.step === "evidence_coverage.pass") };
}

test("W1-T13973 criterion 2: the evidence-coverage pass parses no unchanged archive on a repeat", (t) => {
  const { root } = coverageFixture(t);
  const gunzip = t.mock.method(realLedgerFs, "gunzipSync");
  const first = runCoverage(root, now);
  assert.equal(gunzip.mock.callCount(), 1, "the first read decompresses only the in-window archive");
  assert.equal(first.row?.ledger_rotations_parsed, 1);
  gunzip.mock.resetCalls();
  const second = runCoverage(root, now + 6 * 60 * 60 * 1000);
  assert.equal(second.result.ran, true);
  assert.equal(gunzip.mock.callCount(), 0);
  assert.equal(second.row?.ledger_rotations_parsed, 0);
});

test("W1-T13973 criterion 3: the review-replay pass row reports actual bytes and rotations", (t) => {
  const { root, stateDir } = reviewFixture(t);
  for (const [revisionSuffix, rotations] of [["first", 2], ["second", 0]] as const) {
    const read = reviewChild(root, stateDir, `${revision}-${revisionSuffix}`);
    assert.ok(read.bytes > 0);
    const row = read.log.find(event => event.step === "review-replay.scorecard");
    assert.equal(row?.ledger_bytes_read, read.bytes);
    assert.equal(row?.ledger_rotations_parsed, rotations);
  }
});

test("W1-T13973 criterion 3: a review-replay pass whose fingerprint is unchanged still reports its read in garden.lifecycle", async (t) => {
  const { root, stateDir } = reviewFixture(t);
  refreshReviewReplaySample({ stateDir, root, generatorRevision: revision, readLedger: readLedgerUnionRecordsSync });
  const lifecycle: Array<Record<string, unknown>> = [];
  const runtime = createGardenerRuntimeWriter({
    stateDir, repository: "fixture/repo", daemonRunId: "fixture-daemon", clock: fixedClock(now), write: async () => {},
    gardens: [{ name: "review-replay", enabled: true, cadenceMs: 3_600_000, scope: "repository" }],
    log: (step, fields) => { if (step === "garden.lifecycle") lifecycle.push({ ...fields }); },
  });
  const saved = process.env[GARDENER_ORIGIN_ENV];
  t.after(() => {
    if (saved === undefined) delete process.env[GARDENER_ORIGIN_ENV];
    else process.env[GARDENER_ORIGIN_ENV] = saved;
  });
  const scorecards: Array<Record<string, unknown>> = [];
  // One pass as the registry runs it: a child linked to its pass id, then the daemon records the pass's end.
  const pass = async (at: number) => {
    const passId = randomUUID();
    process.env[GARDENER_ORIGIN_ENV] = JSON.stringify({ version: 1, name: "review-replay", passId });
    const deps = {
      repoRoot: root, stateDir, clock: fixedClock(at),
      openWorkspace: () => { throw new Error("a matching sample opens no checkout"); },
      log: (step: string, fields?: Record<string, unknown>) => { if (step === "review-replay.scorecard") scorecards.push({ ...fields }); },
    };
    const result = await runGardenAsync(reviewReplayGardenSpec(deps, () => revision), deps);
    delete process.env[GARDENER_ORIGIN_ENV];
    runtime.record({ name: "review-replay", phase: "completed", observedAt: new Date(at).toISOString(), passId,
      nextDueAt: null, queueMs: 0, executionMs: 1, exit: 0, reason: "process-completed" });
    return { result, row: lifecycle.find(row => row.passId === passId) };
  };
  const first = await pass(now);
  assert.equal(first.row?.ledger_rotations_parsed, 2);
  assert.ok(Number(first.row?.ledger_bytes_read) > 0);
  // The same generator revision in the next hour bucket: the cheap fingerprint changes, the ledger is read again,
  // and the inventory fingerprint matches, so the gardener returns before any scorecard.
  const second = await pass(now + 3_600_000);
  assert.equal(second.result.ran, false);
  assert.equal(scorecards.length, 1, "only the first pass wrote a scorecard");
  assert.ok(Number(second.row?.ledger_bytes_read) > 0, "the unchanged pass still read the ledger and says so");
  assert.equal(second.row?.ledger_rotations_parsed, 0);
  // A pass that read nothing is not credited with the report an earlier pass left.
  const unread = randomUUID();
  runtime.record({ name: "review-replay", phase: "completed", observedAt: new Date(now + 7_200_000).toISOString(), passId: unread,
    nextDueAt: null, queueMs: 0, executionMs: 1, exit: 0, reason: "process-completed" });
  const silent = lifecycle.find(row => row.passId === unread);
  assert.ok(silent);
  assert.equal("ledger_bytes_read" in silent, false);
  assert.equal(lifecycle.length, 3);
});

function queueFixture(t: TestContext) {
  const root = ownedFixtureDir(t, "garden-queue-ledger").dir;
  const stateDir = join(root, "state");
  const archived = { ts: archivedAt, step: "sweep.disposed", task_id: "W1-T1", pr_number: 7, disposition: "blocked" };
  writeLedger([archived], { dir: stateDir, rotations: [{ at: archivedAt, gz: true, rows: [archived] }] });
  const shard = "plan/tasks.d/W1-T1.yaml";
  const text = [
    "- id: W1-T1", "  title: unblock the queue", "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: auto", "  risk: low", "  files: [src/queue.ts]", "  priority: 2", "  status: queued", "",
  ].join("\n");
  mkdirSync(dirname(join(root, shard)), { recursive: true });
  writeFileSync(join(root, shard), text);
  const tasks = parseTasksFromYaml(text, shard);
  const rows: Array<Record<string, unknown>> = [];
  const deps = { stateDir, repoRoot: root, clock: fixedClock(now),
    log: (step: string, fields?: Record<string, unknown>) => rows.push({ step, ...fields }),
    openWorkspace: () => { throw new Error("fixture uses the prepared checkout"); },
  };
  const sources: Partial<QueueJudgeSources> = {
    plan: () => ({ all: tasks, open: tasks, shards: new Map([["W1-T1", shard]]) }),
    incidents: () => [], openPrNumbers: () => new Set([7]), history: () => [],
    filingDates: () => new Map(), churn: () => 1000, credited: () => 0,
    judgeText: async () => JSON.stringify({ moves: [{
      id: "W1-T1", priority: 1, reason: "unblocks the open PR", evidence: ["prs"], expected_cost_of_delay: 1,
      expected_outcome: { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [7], starts_within: 2 },
    }] }),
  };
  const baseRead: QueueJudgeSources["ledger"] = (step, sinceTs) => {
    const read = readLedgerUnionRecordsSync(stateDir, { step, sinceTs, refuseIncomplete: true });
    if (!read.ok) throw new Error(`queue judge: incomplete ledger union: ${read.unread.join(", ")}`);
    return read.rows;
  };
  return { root, stateDir, deps, sources, rows, baseRead, shard };
}

test("W1-T13973 criterion 2: queue-judge queries share one rotation digest and reuse it on the next pass", async (t) => {
  const { deps, sources, rows } = queueFixture(t);
  const gunzip = t.mock.method(realLedgerFs, "gunzipSync");
  const readPass = async () => {
    const spec = queueJudgeGardenSpec(deps, sources);
    const inventory = await spec.inventoryAsync!();
    assert.ok(inventory.asked);
    spec.scorecard(inventory, { actions: [], acting: [] });
    return rows.findLast(row => row.step === QUEUE_JUDGE_SCORECARD_STEP);
  };
  const first = await readPass();
  assert.equal(gunzip.mock.callCount(), 1);
  assert.equal(first?.ledger_rotations_parsed, 1);
  gunzip.mock.resetCalls();
  const second = await readPass();
  assert.equal(gunzip.mock.callCount(), 0);
  assert.equal(second?.ledger_rotations_parsed, 0);
  assert.ok(Number(second?.ledger_bytes_read) > 0);
});

test("W1-T13973 criterion 4: queue judge keeps the undigested inventory, fingerprint, candidates and filing", async (t) => {
  const reference = queueFixture(t);
  const converted = queueFixture(t);
  const readPlan = async (fixture: typeof reference, undigested: boolean) => {
    const spec = queueJudgeGardenSpec(fixture.deps, {
      ...fixture.sources, ...(undigested ? { ledger: fixture.baseRead } : {}),
    });
    const inventory = await spec.inventoryAsync!();
    const actions = spec.candidates(inventory, () => 0);
    assert.equal(actions.length, 1);
    const plan = { acting: ["raise" as const], actions };
    const card = spec.scorecard(inventory, plan);
    const filing = spec.apply({ root: fixture.root, land: () => undefined, dispose: () => {} }, plan, card);
    assert.ok(filing);
    return { inventory, fingerprint: spec.fingerprint(inventory), actions, filing,
      text: readFileSync(join(fixture.root, fixture.shard), "utf8") };
  };
  assert.deepEqual(await readPlan(converted, false), await readPlan(reference, true));
  const [archive] = ledgerRotationEntries(realLedgerFs.readdirSync(converted.stateDir), converted.stateDir);
  writeFileSync(archive!.path, "truncated gzip archive");
  await assert.rejects(() => queueJudgeGardenSpec(converted.deps, converted.sources).inventoryAsync!(), /incomplete ledger union/);
});

test("W1-T13973 criterion 4: the durable union preserves review replay and evidence coverage outputs and refusals", (t) => {
  const { root, stateDir, path } = reviewFixture(t);
  const deps = { stateDir, repoRoot: root, log: () => {}, openWorkspace: () => { throw new Error("fixture opens no checkout"); } };
  const base = reviewReplayGardenSpec(deps, () => revision, { readLedger: readLedgerUnionRecordsSync });
  const head = reviewReplayGardenSpec(deps, () => revision);
  const baseInventory = base.inventory();
  const headInventory = head.inventory();
  assert.equal(headInventory, baseInventory);
  assert.equal(head.fingerprint(headInventory), base.fingerprint(baseInventory));
  const baseCandidates = base.candidates(baseInventory, () => 0);
  const headCandidates = head.candidates(headInventory, () => 0);
  assert.equal(headCandidates.length, 1);
  assert.deepEqual(headCandidates, baseCandidates);
  const ws = { root, land: () => undefined, dispose: () => {} };
  const target = join(root, REVIEW_REPLAY_SAMPLE_PATH);
  mkdirSync(dirname(target), { recursive: true });
  const baseFiling = base.apply(ws, { acting: ["refresh"], actions: baseCandidates }, {});
  const before = readFileSync(target, "utf8");
  rmSync(target);
  assert.deepEqual(head.apply(ws, { acting: ["refresh"], actions: headCandidates }, {}), baseFiling);
  assert.equal(readFileSync(target, "utf8"), before);
  assert.deepEqual(head.candidates(head.inventory(), () => 0), []);

  const archives = ledgerRotationEntries(realLedgerFs.readdirSync(stateDir), stateDir);
  const refuses = () => {
    assert.throws(() => base.inventory(), /incomplete ledger union/);
    assert.throws(() => refreshReviewReplaySample({ stateDir, root, generatorRevision: revision }), /incomplete ledger union/);
    assert.equal(readFileSync(target, "utf8"), before);
  };
  appendFileSync(path, '{"unrelated" "torn"}\n');
  refuses();
  writeLedger([recorded[0]!], { dir: stateDir });
  const gzArchive = archives.find(archive => archive.form === "gzip")!;
  writeFileSync(gzArchive.path, gzipSync('{"unrelated" "torn"}\n'));
  refuses();
  const gunzip = t.mock.method(realLedgerFs, "gunzipSync");
  refuses();
  assert.equal(gunzip.mock.callCount(), 1, "only the reference reader decompresses the torn archive again");
  writeFileSync(gzArchive.path, "truncated gzip archive");
  refuses();
  for (const archive of archives) rmSync(archive.path);
  refuses();

  const reference = coverageFixture(t);
  const converted = coverageFixture(t);
  const oldCoverage = runCoverage(reference.root, now, true);
  const newCoverage = runCoverage(converted.root, now);
  assert.ok(oldCoverage.filings.length > 0);
  assert.deepEqual(newCoverage.result, oldCoverage.result);
  assert.deepEqual(newCoverage.filings, oldCoverage.filings);
  assert.equal(newCoverage.row?.ledger_rotations_parsed, 1);
  for (const fixture of [reference, converted]) {
    const [oldArchive, neededArchive] = ledgerRotationEntries(realLedgerFs.readdirSync(fixture.root), fixture.root);
    writeFileSync(oldArchive!.path, "older corrupt archive outside the window");
    writeFileSync(neededArchive!.path, "in-window corrupt archive");
  }
  const next = now + 6 * 60 * 60 * 1000;
  const oldRefusal = runCoverage(reference.root, next, true);
  const newRefusal = runCoverage(converted.root, next);
  assert.equal(oldRefusal.result.sourceUnavailable, "ledger union incomplete: 1 unread");
  assert.deepEqual(newRefusal.result, oldRefusal.result);
  assert.deepEqual(newRefusal.filings, oldRefusal.filings);
});
