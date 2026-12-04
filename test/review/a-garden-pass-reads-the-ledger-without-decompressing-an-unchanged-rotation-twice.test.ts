import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { createGardenerRuntimeWriter } from "#src/lib/gardener-runtime.js";
import { ledgerRotationEntries, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { fixedClock } from "#src/lib/clock.js";
import { daemonEvidenceCoverageInput, runEvidenceCoverageGardener } from "#src/lib/evidence-coverage-gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { queueJudgeGardenSpec, type QueueJudgeSources } from "#src/lib/queue-judge-gardener.js";
import { classifyReviewOutcome, reviewReplayLedgerFields, type ReviewReplayInput } from "#src/lib/review-outcome-class.js";
import { REVIEW_REPLAY_SAMPLE_PATH, reviewReplayGardenSpec } from "#src/lib/review-replay-sample.js";
import { loadReviewerHealthState, reviewerHealthStatePath, saveReviewerHealthState } from "#src/lib/reviewer-health.js";
import { GARDENER_ORIGIN_ENV, gardenerOriginEnv } from "#src/lib/worker-containment.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ts = "2026-10-01T12:00:00.000Z";
const archivedAt = "2026-10-01T13:00:00.000Z";

function replayRow(outcome: ReviewReplayInput["reviewer_outcome"]) {
  const input: ReviewReplayInput = {
    stage: "semantic", plan_only: false, required_semantic: true, criteria_count: 1,
    risk_present: true, budget_present: true, untasked: false, head_task_resolved: true,
    own_task_record_missing: false, reviewer_outcome: outcome, verdict_lines: ["REVIEW_VERDICT 1: PASS"],
  };
  return { ts, step: "review.replay_input", ...reviewReplayLedgerFields(input, classifyReviewOutcome(input), {
    pr_url: "https://github.com/acme/remudero/pull/1", head_sha: "head", reviewer_code_sha: "healthy",
  }) };
}

function reviewFixture(scope: TestContext) {
  const posted = replayRow("success");
  const refused = replayRow("spawn_error");
  const fixture = writeLedger([posted], { scope, rotations: [
    { at: archivedAt, gz: true, rows: [posted, refused] },
    { at: "2026-10-01T14:00:00.000Z", rows: [posted, { ts, step: "run.start" }] },
  ] });
  const healthPath = reviewerHealthStatePath(fixture.dir);
  saveReviewerHealthState(healthPath, { ...loadReviewerHealthState(healthPath), seededAt: ts, cursor: { liveOffset: 0 } });
  return fixture;
}

function runChild(name: "review-replay" | "queue-judge" | "evidence-coverage", stateDir: string, passId = randomUUID(),
  queueReads: "predictions" | "evidence" | "both" = "both", passAt = archivedAt):
  { inventory: string; archiveReads: number; gunzips: number; passRow?: Record<string, unknown> } {
  const program = String.raw`
    import fs from "node:fs";
    import zlib from "node:zlib";
    import { syncBuiltinESMExports } from "node:module";
    import { basename, dirname } from "node:path";
    const [name, stateDir, queueReads, passAt] = process.argv.slice(1);
    let archiveReads = 0, gunzips = 0;
    const read = fs.readFileSync, gunzip = zlib.gunzipSync;
    fs.readFileSync = (path, ...args) => {
      if (typeof path === "string" && dirname(path) === stateDir && /^ledger\..+\.ndjson(?:\.gz)?$/.test(basename(path))) archiveReads++;
      return read(path, ...args);
    };
    zlib.gunzipSync = (...args) => { gunzips++; return gunzip(...args); };
    syncBuiltinESMExports();
    const deps = { stateDir, repoRoot: stateDir, log() {}, openWorkspace() {
      throw new Error("inventory must not open a workspace");
    } };
    let inventory;
    let passRow;
    if (name === "review-replay") {
      const { reviewReplayGardenSpec } = await import("#src/lib/review-replay-sample.js");
      inventory = reviewReplayGardenSpec(deps, () => "test").inventory();
    } else if (name === "evidence-coverage") {
      const { daemonEvidenceCoverageInput, runEvidenceCoverageGardener } = await import("#src/lib/evidence-coverage-gardener.js");
      const { fixedClock } = await import("#src/lib/clock.js");
      const deps = daemonEvidenceCoverageInput({ stateDir, root: stateDir, log(step, fields) {
        if (step === "evidence_coverage.pass") passRow = fields;
      } });
      inventory = JSON.stringify(runEvidenceCoverageGardener({ ...deps, clock: fixedClock(Date.parse(passAt)), file() {} }));
    } else {
      const { buildQueueJudgeSources } = await import("#src/lib/queue-judge-gardener.js");
      const { ledger } = buildQueueJudgeSources(deps);
      const rows = [];
      if (queueReads !== "evidence") rows.push(ledger(["queue_judge.prediction"]));
      if (queueReads !== "predictions") rows.push(ledger(["run.start"], "2026-10-01T00:00:00Z"));
      inventory = JSON.stringify(rows);
    }
    console.log(JSON.stringify({ inventory, archiveReads, gunzips, passRow }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, name, stateDir, queueReads, passAt], {
    cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, [GARDENER_ORIGIN_ENV]: gardenerOriginEnv(name, passId) },
  }));
}

test("W1-T13973 criterion 1: a fresh review replay process opens only new rotations", (t) => {
  const fixture = reviewFixture(t);
  const cold = runChild("review-replay", fixture.dir);
  assert.equal(cold.archiveReads, 2);
  assert.equal(cold.gunzips, 1);
  const warm = runChild("review-replay", fixture.dir);
  assert.deepEqual(warm, { inventory: cold.inventory, archiveReads: 0, gunzips: 0 });

  writeLedger([replayRow("success")], { dir: fixture.dir, rotations: [
    { at: "2026-10-02T10:00:00.000Z", gz: true, rows: [replayRow("success")] },
  ] });
  assert.deepEqual(runChild("review-replay", fixture.dir), { inventory: cold.inventory, archiveReads: 1, gunzips: 1 });
});

test("W1-T13973 criterion 2: queue judge reuses durable rotations for its whole-history and windowed reads", (t) => {
  const prediction = { ts, step: "queue_judge.prediction", task_id: "W1-T7" };
  const start = { ts, step: "run.start", run_id: "run-7" };
  const fixture = writeLedger([start], { scope: t, rotations: [
    { at: archivedAt, gz: true, rows: [prediction, start] },
  ] });
  const cold = runChild("queue-judge", fixture.dir, randomUUID(), "predictions");
  assert.deepEqual(cold, { inventory: JSON.stringify([[prediction]]), archiveReads: 1, gunzips: 1 });
  const warm = runChild("queue-judge", fixture.dir, randomUUID(), "evidence");
  assert.deepEqual(warm, { inventory: JSON.stringify([[start]]), archiveReads: 0, gunzips: 0 });
  assert.deepEqual(runChild("queue-judge", fixture.dir), {
    inventory: JSON.stringify([[prediction], [start]]), archiveReads: 0, gunzips: 0,
  });
});

function evidenceFixture(scope: TestContext) {
  const assignments = Array.from({ length: 20 }, (_, i) => ({
    ts, step: "worker.assignment", lane: "fix", run_id: `run-${i}`,
    worker_assignment: { id: `assignment-${i}`, selected: { provider: "anthropic", model: "sonnet" } },
  }));
  return writeLedger([assignments[0]!], { scope, rotations: [
    { at: archivedAt, gz: true, rows: [...assignments, { ...assignments[0]!, ts: "2026-09-01T12:00:00.000Z", lane: "old" }] },
  ] });
}

test("W1-T13973 criterion 2: evidence coverage reuses rotations across windowed passes", (t) => {
  const fixture = evidenceFixture(t);
  const cold = runChild("evidence-coverage", fixture.dir);
  const warm = runChild("evidence-coverage", fixture.dir, randomUUID(), "both", "2026-10-01T20:00:00.000Z");
  assert.equal(cold.archiveReads, 1);
  assert.equal(cold.gunzips, 1);
  assert.equal(warm.archiveReads, 0);
  assert.equal(warm.gunzips, 0);
  const coldPass = JSON.parse(cold.inventory);
  const warmPass = JSON.parse(warm.inventory);
  assert.equal(coldPass.gaps[0]?.denominator, 20);
  assert.deepEqual(warmPass.gaps, coldPass.gaps);
  assert.equal(cold.passRow?.ledger_rotations_parsed, 1);
  assert.equal(warm.passRow?.ledger_rotations_parsed, 0);
  const [archive] = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir);
  assert.equal(cold.passRow?.ledger_bytes_read, statSync(fixture.path).size + statSync(archive!.path).size);
  assert.ok(Number(warm.passRow?.ledger_bytes_read) > statSync(fixture.path).size, "the digest and live ledger were read");
});

test("W1-T13973 criterion 3: the parent lifecycle row records the child's ledger reads", async (t) => {
  const fixture = reviewFixture(t);
  const passId = randomUUID();
  const cold = runChild("review-replay", fixture.dir, passId);
  const rows: Array<Record<string, unknown>> = [];
  const runtime = createGardenerRuntimeWriter({ stateDir: fixture.dir, repository: "acme/remudero", daemonRunId: "test",
    gardens: [{ name: "review-replay", enabled: true, cadenceMs: 60_000, scope: "repository" }],
    log: (step, fields) => { if (fields?.phase === "completed") rows.push({ step, ...fields }); },
  });
  const completion = { name: "review-replay", phase: "completed", observedAt: ts, passId, nextDueAt: null,
    queueMs: 0, executionMs: 1, exit: 0, reason: "process-completed" } as const;
  const warmPassId = randomUUID();
  for (const id of [passId, warmPassId, randomUUID()]) {
    runtime.record({ ...completion, passId: id, phase: "queued", queueMs: null, executionMs: null, exit: null, reason: null });
    if (id === warmPassId) {
      await runtime.flush();
      assert.equal(runChild("review-replay", fixture.dir, id).archiveReads, 0);
    }
    runtime.record({ ...completion, passId: id });
  }
  await runtime.flush();
  assert.equal(rows[0]?.step, "garden.lifecycle");
  assert.equal(rows[0]?.ledger_rotations_parsed, 2);
  const archives = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir);
  const bytesRead = [fixture.path, ...archives.map(entry => entry.path)].reduce((bytes, path) => bytes + statSync(path).size, 0);
  assert.equal(rows[0]?.ledger_bytes_read, bytesRead);
  assert.ok(Number(rows[1]?.ledger_bytes_read) > statSync(fixture.path).size, "the digest and live ledger were read");
  assert.equal(rows[1]?.ledger_rotations_parsed, 0);
  assert.equal(rows[2]?.ledger_bytes_read, undefined);
  assert.equal(rows[2]?.ledger_rotations_parsed, undefined);

  const blocked = reviewFixture(t);
  mkdirSync(join(blocked.dir, "cache"));
  writeFileSync(join(blocked.dir, "cache", "garden-ledger-reads"), "receipt directory unavailable");
  assert.deepEqual(runChild("review-replay", blocked.dir), cold);
});

test("W1-T13973 criterion 4: replay inventory, fingerprints and filings match the whole union and refuse incomplete inputs", (t) => {
  const fixture = reviewFixture(t);
  const root = ownedFixtureDir(t, "review-replay-digest").dir;
  const deps = { stateDir: fixture.dir, repoRoot: root, log: () => {}, openWorkspace: () => { throw new Error("unexpected checkout"); } };
  const reference = reviewReplayGardenSpec(deps, () => "test", { readLedger: readLedgerUnionRecordsSync });
  const current = reviewReplayGardenSpec(deps, () => "test");
  const render = (spec: typeof current, destination: string) => {
    const inventory = spec.inventory();
    const actions = spec.candidates(inventory, () => 0);
    assert.equal(actions.length, 1);
    const filing = spec.apply({ root: destination, land: () => undefined, dispose: () => {} }, { actions, acting: ["refresh"] }, {});
    return { inventory, fingerprint: spec.fingerprint(inventory), actions, filing,
      contents: readFileSync(join(destination, REVIEW_REPLAY_SAMPLE_PATH), "utf8") };
  };
  const expected = render(reference, ownedFixtureDir(t, "review-replay-reference").dir);
  assert.deepEqual(render(current, ownedFixtureDir(t, "review-replay-cached").dir), expected);
  assert.deepEqual(runChild("review-replay", fixture.dir), { inventory: expected.inventory, archiveReads: 0, gunzips: 0 });

  const live = readFileSync(fixture.path, "utf8");
  writeFileSync(fixture.path, live + '{"step":"run.start",}');
  for (const spec of [reference, current]) assert.throws(() => spec.inventory(), /incomplete ledger union/);
  writeFileSync(fixture.path, live);

  const damaged = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir).find(entry => entry.form === "gzip")!.path;
  writeFileSync(damaged, gzipSync('{"step":"run.start",}\n'));
  for (const spec of [reference, current]) assert.throws(() => spec.inventory(), /incomplete ledger union/);
  writeFileSync(damaged, "damaged gzip");
  for (const spec of [reference, current]) assert.throws(() => spec.inventory(), /incomplete ledger union/);

  const liveOnly = writeLedger([replayRow("success")], { scope: t });
  for (const readLedger of [readLedgerUnionRecordsSync, undefined]) {
    const spec = reviewReplayGardenSpec({ ...deps, stateDir: liveOnly.dir }, () => "test", { readLedger });
    assert.throws(() => spec.inventory(), /incomplete ledger union/);
  }
});

test("queue judge inventory, candidates and filing match the same reads from the whole union", async (t) => {
  const fixture = writeLedger([], { scope: t, rotations: [{ at: archivedAt, gz: true, rows: [
    { ts, step: "run.start", task_id: "W1-T999", run_id: "run-999" },
    { ts, step: "queue_judge.packs_left_out", task_ids: ["W1-T7"] },
  ] }] });
  const taskId = "W1-T7";
  const rel = `plan/tasks.d/${taskId}.yaml`;
  const shard = `- id: ${taskId}\n  title: evidence fix\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: low\n  files: [src/example.ts]\n  origin: operator session\n  priority: 2\n  status: queued\n  attempts: 0\n`;
  const tasks = parseTasksFromYaml(shard, rel);
  const sources: Partial<QueueJudgeSources> = {
    plan: () => ({ open: tasks, all: tasks, shards: new Map([[taskId, rel]]) }), readShard: () => shard,
    incidents: () => [], openPrNumbers: () => new Set(), history: () => [],
    filingDates: () => new Map(), credited: () => 0,
    judgeText: async () => JSON.stringify({ moves: [{ id: taskId, priority: 1, reason: "protective intent",
      evidence: ["origin"], expected_cost_of_delay: 3, expected_outcome: {
        unblocks_tasks: [], ends_incidents: [], unsticks_prs: [], starts_within: 2,
      } }] }),
  };
  const referenceSources: Partial<QueueJudgeSources> = { ...sources,
    ledger: (step, sinceTs) => {
      const read = readLedgerUnionRecordsSync(fixture.dir, { step, sinceTs, refuseIncomplete: true });
      if (!read.ok) throw new Error(`queue judge: incomplete ledger union: ${read.unread.join(", ")}`);
      return read.rows;
    },
  };
  const render = async (ports: Partial<QueueJudgeSources>) => {
    const root = ownedFixtureDir(t, "queue-judge-replay-digest").dir;
    mkdirSync(join(root, "plan/tasks.d"), { recursive: true });
    writeFileSync(join(root, rel), shard);
    const spec = queueJudgeGardenSpec({ stateDir: fixture.dir, repoRoot: root, clock: fixedClock(Date.parse(archivedAt)),
      log: () => {}, openWorkspace: () => { throw new Error("unexpected checkout"); } }, ports);
    const inventory = await spec.inventoryAsync!();
    const actions = spec.candidates(inventory, () => 0);
    assert.equal(actions.length, 1);
    const plan = { actions, acting: ["raise" as const] };
    const filing = spec.apply({ root, land: () => undefined, dispose: () => {} }, plan, spec.scorecard(inventory, plan));
    assert.deepEqual(filing?.paths, [rel]);
    return { inventory, fingerprint: spec.fingerprint(inventory), actions, filing, contents: readFileSync(join(root, rel), "utf8") };
  };
  assert.deepEqual(await render(sources), await render(referenceSources));
  const [archive] = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir);
  writeFileSync(archive!.path, "damaged gzip");
  await assert.rejects(() => render(sources), /queue judge: incomplete ledger union/);
  await assert.rejects(() => render(referenceSources), /queue judge: incomplete ledger union/);
});

test("W1-T13973 criterion 4: evidence coverage filings and strict refusals match the windowed whole union", (t) => {
  const fixture = evidenceFixture(t);
  const deps = daemonEvidenceCoverageInput({ stateDir: fixture.dir, root: fixture.dir, log: () => {} });
  const render = (readRows: typeof deps.readRows) => {
    const stateDir = ownedFixtureDir(t, "evidence-coverage-output").dir;
    const filings: unknown[] = [];
    const pass = runEvidenceCoverageGardener({ ...deps, stateDir, readRows, clock: fixedClock(Date.parse(archivedAt)),
      file: filing => { filings.push(filing); } });
    return { pass, filings };
  };
  const expected = () => render(sinceTs => {
    const read = readLedgerUnionRecordsSync(fixture.dir, {
      sinceTs, step: ["run.start", "worker.assignment", "worker.attempt", "verdict"], refuseIncomplete: true,
    });
    return read.ok ? { ok: true, rows: read.rows } : { ok: false, reason: `ledger union incomplete: ${read.unread.length} unread` };
  });
  const baseline = expected();
  assert.equal(baseline.filings.length, 1);
  assert.deepEqual(render(deps.readRows), baseline);
  const [archive] = ledgerRotationEntries(readdirSync(fixture.dir), fixture.dir);
  writeFileSync(archive!.path, "damaged gzip");
  const refused = render(deps.readRows);
  assert.equal(refused.pass.sourceUnavailable, "ledger union incomplete: 1 unread");
  assert.deepEqual(refused, expected());
});
