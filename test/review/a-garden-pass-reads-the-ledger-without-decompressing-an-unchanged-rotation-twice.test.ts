import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { CI_FRICTION_STAGE_STEP, ciFrictionGardenSpec, readCiFrictionLedgerRecords } from "#src/lib/ci-friction-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import { daemonEvidenceCoverageInput, runEvidenceCoverageGardener } from "#src/lib/evidence-coverage-gardener.js";
import { FLOW_LADDER, flowGardenSpec, readLadderRecords } from "#src/lib/flow-remedy-gardener.js";
import { gardenStatePath, runGarden, type GardenerDeps } from "#src/lib/gardener.js";
import { ledgerRotationEntries, readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { buildQueueJudgeSources } from "#src/lib/queue-judge-gardener.js";
import { parseReviewReplaySample, REVIEW_REPLAY_SAMPLE_PATH, reviewReplayGardenSpec } from "#src/lib/review-replay-sample.js";
import { emptyReviewerHealthState, reviewerHealthStatePath, saveReviewerHealthState } from "#src/lib/reviewer-health.js";
import { readSelectorShadowObservations, SELECTOR_SHADOW_OBSERVATION_STEP } from "#src/lib/selector-shadow-gardener.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ts = "2026-12-01T10:00:00.000Z";
const cut = "2026-12-01T12:00:00.000Z";
const nextCut = "2026-12-01T14:00:00.000Z";
const revision = "fixture-revision";
const unexpected = (): never => { throw new Error("no external action expected"); };

function fixture(t: TestContext, archive = true) {
  const sample = parseReviewReplaySample(readFileSync(join(REPO_ROOT, REVIEW_REPLAY_SAMPLE_PATH), "utf8"));
  const rows = sample.rows.slice(0, 3).map((row) => ({ ...row, ts, step: "review.replay_input" }));
  const evidence = [
    { ts, step: "run.start", task_id: "W1-T10" },
    { ts, step: "sweep.disposed", pr_number: 10 },
    { ts, step: SELECTOR_SHADOW_OBSERVATION_STEP, ci_run_id: 10, head_sha: "head", source: "replay",
      full_run: false, floor_size: 5, recovered: 0, failures: [] },
  ];
  const ledger = writeLedger([rows[0]!, ...evidence], { scope: t, rotations: archive ? [
    { at: cut, gz: true, rows: [...rows, ...evidence] },
  ] : [] });
  saveReviewerHealthState(reviewerHealthStatePath(ledger.dir), { ...emptyReviewerHealthState(), seededAt: ts, cursor: { liveOffset: 0 } });
  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const deps: GardenerDeps = { stateDir: ledger.dir, repoRoot: ledger.dir, clock: fixedClock(Date.parse(nextCut)),
    log: (step, extra) => { logged.push({ step, extra }); }, openWorkspace: unexpected };
  return { ...ledger, deps, logged };
}

function countReads(t: TestContext) {
  const read = realLedgerFs.readFileSync;
  const readRange = realLedgerFs.readRangeSync;
  const gunzip = realLedgerFs.gunzipSync;
  const paths: string[] = [];
  let bytes = 0;
  let gunzips = 0;
  const count = (path: string, buffer: Buffer) => {
    paths.push(path);
    bytes += buffer.length;
    return buffer;
  };
  t.mock.method(realLedgerFs, "readFileSync", (path: string) => count(path, read(path)));
  t.mock.method(realLedgerFs, "readRangeSync", (path: string, start: number, end: number) => count(path, readRange(path, start, end)));
  t.mock.method(realLedgerFs, "gunzipSync", (bytes: Buffer) => { gunzips++; return gunzip(bytes); });
  return {
    paths, gunzips: () => gunzips, bytes: () => bytes,
    reset() { paths.length = 0; bytes = 0; gunzips = 0; },
  };
}

const reviewModule = import.meta.resolve("#src/lib/review-replay-sample.js");
async function freshReview(deps: GardenerDeps, pass: string) {
  const { reviewReplayGardenSpec: spec } = await import(`${reviewModule}?${pass}`) as typeof import("#src/lib/review-replay-sample.js");
  return spec(deps, () => revision);
}

test("W1-T13973 criterion 1: fresh review-replay passes open only new rotations", async (t) => {
  const f = fixture(t);
  const io = countReads(t);
  const archive = ledgerRotationEntries(readdirSync(f.dir), f.dir)[0]!.path;
  const first = (await freshReview(f.deps, "first")).inventory();
  assert.equal(io.gunzips(), 1);
  assert.ok(io.paths.includes(archive));
  io.reset();
  assert.equal((await freshReview(f.deps, "second")).inventory(), first);
  assert.equal(io.gunzips(), 0);
  assert.ok(!io.paths.includes(archive));
  assert.ok(io.paths.includes(f.path), "a fresh module still reads the live file");

  writeLedger([], { dir: f.dir, rotations: [{ at: nextCut, gz: true, rows: [{ ts, step: "heartbeat.tick" }] }] });
  io.reset();
  assert.equal((await freshReview(f.deps, "third")).inventory(), first);
  assert.equal(io.gunzips(), 1);
  assert.ok(!io.paths.includes(archive));
});

test("W1-T13973 criterion 2: the other garden readers parse zero archive lines on a repeated pass", (t) => {
  const f = fixture(t);
  const io = countReads(t);
  const archive = ledgerRotationEntries(readdirSync(f.dir), f.dir)[0]!.path;
  const readers = {
    "ci-friction": () => readCiFrictionLedgerRecords(f.dir),
    "selector-shadow": () => readSelectorShadowObservations(f.dir),
    "flow-remedy": () => readLadderRecords(f.dir, FLOW_LADDER),
    "queue-judge": () => buildQueueJudgeSources(f.deps).ledger(["run.start"], ts),
    "evidence-coverage": () => {
      const read = daemonEvidenceCoverageInput({ stateDir: f.dir, root: f.dir, log: f.deps.log }).readRows(ts);
      assert.ok(read.ok);
      return read.rows;
    },
  };
  for (const [name, read] of Object.entries(readers)) {
    io.reset();
    const first = read();
    assert.equal(io.gunzips(), 1, name);
    assert.ok(io.paths.includes(archive), name);
    io.reset();
    assert.deepEqual(read(), first, name);
    assert.equal(io.gunzips(), 0, name);
    assert.ok(!io.paths.includes(archive), name);
    assert.ok(io.paths.includes(f.path), name);
  }
});

test("W1-T13973 criterion 3: pass rows record bytes read and rotation parses", async (t) => {
  const f = fixture(t);
  const base = reviewReplayGardenSpec(f.deps, () => revision, { readLedger: readLedgerUnionRecordsSync });
  const samplePath = join(f.dir, REVIEW_REPLAY_SAMPLE_PATH);
  mkdirSync(dirname(samplePath), { recursive: true });
  writeFileSync(samplePath, base.inventory());
  const io = countReads(t);
  for (const [pass, rotations] of [["first-receipt", 1], ["second-receipt", 0]] as const) {
    const spec = await freshReview(f.deps, pass);
    rmSync(gardenStatePath(f.dir, spec.name), { force: true });
    io.reset();
    assert.equal(runGarden(spec, f.deps).ran, true);
    const review = f.logged.findLast(({ step }) => step === "review-replay.scorecard")?.extra;
    assert.ok(io.bytes() > 0);
    assert.equal(review?.ledger_bytes_read, io.bytes());
    assert.equal(review?.ledger_rotations_parsed, rotations);
  }

  const input = daemonEvidenceCoverageInput({ stateDir: f.dir, root: f.dir, log: f.deps.log });
  io.reset();
  runEvidenceCoverageGardener({ ...input, clock: f.deps.clock, file: unexpected });
  const evidence = f.logged.find(({ step }) => step === "evidence_coverage.pass")?.extra;
  assert.ok(io.bytes() > 0);
  assert.equal(evidence?.ledger_rotations_parsed, 1);
  assert.equal(evidence?.ledger_bytes_read, io.bytes());
});

test("W1-T13973 criterion 4: digests preserve the full reader's output and refusals", async (t) => {
  const f = fixture(t);
  const spec = await freshReview(f.deps, "preservation");
  const base = reviewReplayGardenSpec(f.deps, () => revision, { readLedger: readLedgerUnionRecordsSync });
  const expected = base.inventory();
  const inventory = spec.inventory();
  assert.equal(inventory, expected);
  assert.equal(spec.fingerprint(inventory), base.fingerprint(expected));
  const actions = spec.candidates(inventory, () => 0);
  const baseActions = base.candidates(expected, () => 0);
  assert.deepEqual(actions, baseActions);
  assert.equal(actions.length, 1);
  const checkout = { root: f.dir, land: unexpected, dispose: () => {} };
  const baseFiling = base.apply(checkout, { acting: ["refresh"], actions: baseActions }, {});
  assert.ok(baseFiling);
  writeFileSync(join(f.dir, REVIEW_REPLAY_SAMPLE_PATH), "outdated sample");
  assert.deepEqual(spec.apply(checkout, { acting: ["refresh"], actions }, {}), baseFiling);
  assert.equal(readFileSync(join(f.dir, REVIEW_REPLAY_SAMPLE_PATH), "utf8"), expected);

  const queue = buildQueueJudgeSources(f.deps);
  const evidence = daemonEvidenceCoverageInput({ stateDir: f.dir, root: f.dir, log: f.deps.log });
  const baselineRows = readLedgerUnionRecordsSync(f.dir, { step: "run.start", sinceTs: ts, refuseIncomplete: true }).rows;
  assert.ok(baselineRows.length > 0);
  assert.deepEqual(queue.ledger(["run.start"], ts), baselineRows);
  const evidenceRows = evidence.readRows(ts);
  assert.ok(evidenceRows.ok);
  assert.deepEqual(evidenceRows.rows, baselineRows);

  const flowPorts = { owner: "fixture", repo: "repo", mintTaskId: unexpected, planState: () => ({ tasks: [] }),
    prOutcomes: () => new Map() };
  const flow = flowGardenSpec(f.deps, flowPorts);
  const baseFlow = flowGardenSpec(f.deps, { ...flowPorts, ledgerRecords: () => readLadderRecords(f.dir, FLOW_LADDER, ["sweep.disposed"], null) });
  const flowInventory = flow.inventory();
  const baseFlowInventory = baseFlow.inventory();
  assert.deepEqual(flowInventory, baseFlowInventory);
  assert.equal(flow.fingerprint(flowInventory), baseFlow.fingerprint(baseFlowInventory));
  assert.deepEqual(flow.candidates(flowInventory, () => 0), baseFlow.candidates(baseFlowInventory, () => 0));

  const ci = ciFrictionGardenSpec(f.deps, {
    ledgerRecords: () => readCiFrictionLedgerRecords(f.dir), planState: () => ({ tasks: [] }),
    ownerSearch: { filesContaining: () => [], fileExists: () => false }, mintTaskId: unexpected,
  });
  ci.inventory();
  assert.ok(f.logged.some(({ step, extra }) =>
    step === CI_FRICTION_STAGE_STEP && extra?.name === "unit_collection" && extra.ledger_rotations_parsed !== undefined));

  const offStepTornLine = '{"step":"heartbeat.tick","payload":}\n';
  const live = readFileSync(f.path);
  appendFileSync(f.path, offStepTornLine);
  assert.throws(() => spec.inventory(), /incomplete ledger union/);
  assert.throws(() => base.inventory(), /incomplete ledger union/);
  writeFileSync(f.path, live);
  assert.equal(spec.inventory(), expected);

  const archive = ledgerRotationEntries(readdirSync(f.dir), f.dir)[0]!.path;
  writeFileSync(archive, gzipSync(offStepTornLine));
  assert.throws(() => spec.inventory(), /incomplete ledger union/);
  assert.throws(() => base.inventory(), /incomplete ledger union/);
  const io = countReads(t);
  const cached = await freshReview(f.deps, "cached-torn-rotation");
  assert.throws(() => cached.inventory(), /incomplete ledger union/);
  assert.ok(!io.paths.includes(archive), "the digest preserves the refusal without reopening the rotation");
  writeFileSync(archive, "truncated gzip");
  assert.throws(() => spec.inventory(), /incomplete ledger union/);
  assert.throws(() => queue.ledger(["run.start"], ts), /incomplete ledger union/);
  assert.equal(evidence.readRows(ts).ok, false);
  assert.throws(() => flow.inventory(), /ledger union unreadable/);
  assert.throws(() => readCiFrictionLedgerRecords(f.dir), /ledger union unreadable/);
  assert.throws(() => readSelectorShadowObservations(f.dir), /observation store is unreadable/);
  assert.deepEqual(queue.ledger(["run.start"], nextCut), [], "a rotation outside the window was never required");
  assert.ok(evidence.readRows(nextCut).ok);

  const liveOnly = fixture(t, false);
  assert.throws(() => reviewReplayGardenSpec(liveOnly.deps, () => revision).inventory(), /incomplete ledger union/);
  assert.throws(() => readCiFrictionLedgerRecords(liveOnly.dir), /no ledger rotations/);
  assert.throws(() => readLadderRecords(liveOnly.dir, FLOW_LADDER), /missing or incomplete rotations/);
  assert.equal(buildQueueJudgeSources(liveOnly.deps).ledger(["run.start"], ts).length, 1);
});
