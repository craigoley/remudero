import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { daemonEvidenceCoverageInput, evidenceCoverageStatePath, runEvidenceCoverageGardener, type EvidenceCoverageFollowup } from "#src/lib/evidence-coverage-gardener.js";
import { createGardenerRuntimeWriter } from "#src/lib/gardener-runtime.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { ledgerRotationEntries, readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import type { QueueJudgeSources } from "#src/lib/queue-judge-gardener.js";
import { reviewReplayLedgerFields, classifyReviewOutcome, type ReviewReplayInput } from "#src/lib/review-outcome-class.js";
import { parseReviewReplaySample, REVIEW_REPLAY_SAMPLE_PATH, reviewReplayGardenSpec } from "#src/lib/review-replay-sample.js";
import { loadReviewerHealthState, reviewerHealthStatePath, saveReviewerHealthState } from "#src/lib/reviewer-health.js";
import { GARDENER_ORIGIN_ENV, gardenerOriginEnv } from "#src/lib/worker-containment.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const times = ["2026-12-01T01:00:00.000Z", "2026-12-01T02:00:00.000Z", "2026-12-01T03:00:00.000Z"];
const revision = "a".repeat(40);

function fixture(t: TestContext) {
  const input: ReviewReplayInput = { stage: "semantic", plan_only: false, required_semantic: true,
    criteria_count: 1, risk_present: true, budget_present: true, untasked: false, head_task_resolved: true,
    own_task_record_missing: false, reviewer_outcome: "success", verdict_lines: ["REVIEW_VERDICT 1: PASS"] };
  const row = { ts: times[0], step: "review.replay_input",
    ...reviewReplayLedgerFields(input, classifyReviewOutcome(input), {
      pr_url: "https://github.com/acme/remudero/pull/1", head_sha: "b".repeat(40), reviewer_code_sha: revision,
    }) };
  const { dir, path } = writeLedger([row], { scope: t, rotations: [
    { at: times[1]!, gz: true, rows: [row] },
    { at: times[2]!, rows: [{ ts: times[1], step: "unrelated" }] },
  ] });
  const healthPath = reviewerHealthStatePath(dir);
  saveReviewerHealthState(healthPath, { ...loadReviewerHealthState(healthPath), cursor: { liveOffset: 0 }, seededAt: times[0]! });
  const deps: GardenerDeps = { stateDir: dir, repoRoot: dir, log: () => {}, openWorkspace: () => {
    throw new Error("inventory must not open a workspace");
  } };
  return { deps, row, path };
}

async function freshReviewSpec(deps: GardenerDeps) {
  const url = import.meta.resolve("#src/lib/review-replay-sample.js");
  const { reviewReplayGardenSpec: spec }: typeof import("#src/lib/review-replay-sample.js") = await import(`${url}?pass=${randomUUID()}`);
  return spec(deps, () => revision);
}

function countArchiveReads(t: TestContext) {
  const names: string[] = [];
  const read = realLedgerFs.readFileSync;
  t.mock.method(realLedgerFs, "readFileSync", (path: string) => {
    if (ledgerRotationEntries([basename(path)], "").length > 0) names.push(basename(path));
    return read(path);
  });
  return names;
}

test("W1-T13973 criterion 1: fresh review-replay readers open only new rotations", async t => {
  const { deps, row } = fixture(t);
  const opened = countArchiveReads(t);
  const first = (await freshReviewSpec(deps)).inventory();
  assert.equal(parseReviewReplaySample(first).rows.length, 1);
  assert.equal(opened.length, 2, "the gzip and plain rotations were both read on the first pass");

  opened.length = 0;
  assert.equal((await freshReviewSpec(deps)).inventory(), first);
  assert.deepEqual(opened, []);

  writeLedger([row], { dir: deps.stateDir, rotations: [{ at: "2026-12-01T04:00:00.000Z", gz: true, rows: [row] }] });
  assert.equal((await freshReviewSpec(deps)).inventory(), first);
  assert.deepEqual(opened, ["ledger.2026-12-01T04-00-00-000Z.ndjson.gz"]);
});

test("W1-T13973 criterion 2: fresh queue-judge passes parse no unchanged rotation", async t => {
  const { deps } = fixture(t);
  const start = { ts: times[0], step: "run.start", task_id: "W1-T3", run_id: "run-W1-T3-1" };
  writeLedger([start], { dir: deps.stateDir, rotations: [{ at: times[1]!, gz: true, rows: [start] }] });
  const opened = countArchiveReads(t);
  const url = import.meta.resolve("#src/lib/queue-judge-gardener.js");
  const run = async () => {
    const { buildQueueJudgeSources }: typeof import("#src/lib/queue-judge-gardener.js") = await import(`${url}?pass=${randomUUID()}`);
    const sources = buildQueueJudgeSources(deps);
    return [
      sources.ledger(["queue_judge.prediction"]),
      sources.ledger(["run.start"], times[0]),
      sources.ledger(["queue_judge.packs_left_out"]),
    ];
  };
  const first = await run();
  assert.deepEqual(first[1], [start], "the rotated start is visible and deduplicated");
  assert.equal(opened.length, 4, "the two history queries share their digest while the window builds its own");
  opened.length = 0;
  assert.deepEqual(await run(), first);
  assert.deepEqual(opened, []);
});

test("W1-T13973 criterion 2: fresh evidence-coverage readers open only rotations in the window without a digest", async t => {
  const { deps } = fixture(t);
  const row = { ts: times[1], step: "run.start", run_id: "run-W1-T3-1" };
  writeLedger([], { dir: deps.stateDir, rotations: [{ at: times[1]!, gz: true, rows: [row] }] });
  const opened = countArchiveReads(t);
  const url = import.meta.resolve("#src/lib/evidence-coverage-gardener.js");
  const run = async () => {
    const { daemonEvidenceCoverageInput: input }: typeof import("#src/lib/evidence-coverage-gardener.js") = await import(`${url}?pass=${randomUUID()}`);
    return input({ stateDir: deps.stateDir, root: deps.repoRoot, log: deps.log }).readRows(times[1]!);
  };
  assert.deepEqual(await run(), { ok: true, rows: [row] });
  assert.equal(opened.length, 2);
  opened.length = 0;
  assert.deepEqual(await run(), { ok: true, rows: [row] });
  assert.deepEqual(opened, []);

  const newer = { ...row, ts: times[2], run_id: "run-W1-T4-1" };
  writeLedger([], { dir: deps.stateDir, rotations: [{ at: "2026-12-01T04:00:00.000Z", gz: true, rows: [newer] }] });
  assert.deepEqual(await run(), { ok: true, rows: [row, newer] });
  assert.deepEqual(opened, ["ledger.2026-12-01T04-00-00-000Z.ndjson.gz"]);
});

test("W1-T13973 criterion 3: completed lifecycle rows carry what the garden child read", async t => {
  const { deps } = fixture(t);
  const oldOrigin = process.env[GARDENER_ORIGIN_ENV];
  t.after(() => {
    if (oldOrigin === undefined) delete process.env[GARDENER_ORIGIN_ENV];
    else process.env[GARDENER_ORIGIN_ENV] = oldOrigin;
  });
  const rows: Record<string, unknown>[] = [];
  const { buildQueueJudgeSources } = await import("#src/lib/queue-judge-gardener.js");
  const readers = {
    "review-replay": async () => (await freshReviewSpec(deps)).inventory(),
    "queue-judge": () => buildQueueJudgeSources(deps).ledger(["queue_judge.prediction"]),
    "evidence-coverage": () =>
      daemonEvidenceCoverageInput({ stateDir: deps.stateDir, root: deps.repoRoot, log: deps.log }).readRows(times[0]!),
  };
  const writer = createGardenerRuntimeWriter({ stateDir: deps.stateDir, repository: "acme/remudero", daemonRunId: "test",
    gardens: Object.keys(readers).map(name => ({ name, enabled: true, cadenceMs: 60_000, scope: "repository" })),
    log: (step, data) => { if (step === "garden.lifecycle" && data) rows.push(data); } });
  for (const [name, read] of Object.entries(readers)) {
    for (const rotations of [2, 0]) {
      const passId = randomUUID();
      process.env[GARDENER_ORIGIN_ENV] = gardenerOriginEnv(name, passId);
      const event = { name, passId, observedAt: times[2]!, nextDueAt: null, queueMs: null, executionMs: null };
      writer.record({ ...event, phase: "queued", exit: null, reason: null });
      await read();
      writer.record({ ...event, phase: "completed", exit: 0, reason: "process-completed" });
      assert.equal(rows.at(-2)?.ledger_bytes_read, undefined, name);
      assert.equal(rows.at(-1)?.ledger_rotations_parsed, rotations, name);
      assert.ok(Number(rows.at(-1)?.ledger_bytes_read) > 0, name);
    }
  }
  await writer.flush();
});

test("W1-T13973 criterion 4: evidence coverage preserves its findings, filings and strict window", t => {
  const { deps } = fixture(t);
  const now = Date.parse(times[2]!);
  const statePath = evidenceCoverageStatePath(deps.stateDir);
  const archive = join(deps.stateDir, "ledger.2026-12-01T02-00-00-000Z.ndjson.gz");
  const rows = Array.from({ length: 20 }, (_, n) => ({
    ts: times[0], step: "worker.assignment", lane: "containment",
    worker_assignment: { id: `assignment-${n}`, selected: { provider: "openai", model: "model" } },
  }));
  writeLedger(rows, { dir: deps.stateDir, rotations: [{ at: times[1]!, gz: true, rows }] });
  const input = daemonEvidenceCoverageInput({ stateDir: deps.stateDir, root: deps.repoRoot, log: deps.log });
  const before: typeof input.readRows = sinceTs => {
    const read = readLedgerUnionRecordsSync(deps.stateDir, {
      sinceTs, step: ["run.start", "worker.assignment", "worker.attempt", "verdict"], refuseIncomplete: true,
    });
    return read.ok ? { ok: true, rows: read.rows } : { ok: false, reason: `ledger union incomplete: ${read.unread.length} unread` };
  };
  const run = (readRows: typeof input.readRows) => {
    const filings: EvidenceCoverageFollowup[] = [];
    const result = runEvidenceCoverageGardener({ ...input, readRows, clock: fixedClock(now), file: action => filings.push(action) });
    const state = readFileSync(statePath, "utf8");
    rmSync(statePath);
    return { result, filings, state };
  };
  const expected = run(before);
  assert.ok(expected.filings.some(action => action.field === "outcome"));
  assert.deepEqual(run(input.readRows), expected);
  writeFileSync(archive, "invalid gzip");
  assert.deepEqual(input.readRows(times[2]!), before(times[2]!));
  const unavailable = run(before);
  assert.equal(unavailable.result.sourceUnavailable, "ledger union incomplete: 1 unread");
  assert.deepEqual(run(input.readRows), unavailable);
  rmSync(archive);
  rmSync(join(deps.stateDir, "ledger.2026-12-01T03-00-00-000Z.ndjson"));
  assert.deepEqual(run(input.readRows), run(before));
});

test("W1-T13973 criterion 4: the review-replay output and strict refusals agree with the whole union", async t => {
  const { deps, path, row } = fixture(t);
  const before = reviewReplayGardenSpec(deps, () => revision, { readLedger: readLedgerUnionRecordsSync });
  const after = reviewReplayGardenSpec(deps, () => revision);
  const inventory = before.inventory();
  assert.equal(after.inventory(), inventory);
  assert.equal(after.fingerprint(inventory), before.fingerprint(inventory));
  const actions = before.candidates(inventory, () => 0.5);
  assert.equal(actions.length, 1);
  assert.deepEqual(after.candidates(inventory, () => 0.5), actions);
  const checkout = { root: deps.stateDir, land: () => undefined, dispose: () => {} };
  const plan = { actions, acting: ["refresh" as const] };
  const previous = before.apply(checkout, plan, {});
  assert.ok(previous);
  assert.equal(readFileSync(join(deps.stateDir, REVIEW_REPLAY_SAMPLE_PATH), "utf8"), inventory);
  rmSync(join(deps.stateDir, REVIEW_REPLAY_SAMPLE_PATH));
  assert.deepEqual(after.apply(checkout, plan, {}), previous);
  assert.equal(readFileSync(join(deps.stateDir, REVIEW_REPLAY_SAMPLE_PATH), "utf8"), inventory);

  const archive = join(deps.stateDir, "ledger.2026-12-01T02-00-00-000Z.ndjson.gz");
  writeFileSync(archive, "invalid gzip");
  assert.throws(() => before.inventory(), /incomplete ledger union/);
  assert.throws(() => after.inventory(), /incomplete ledger union/);
  assert.throws((await freshReviewSpec(deps)).inventory, /incomplete ledger union/);
  rmSync(archive);
  const plainArchive = join(deps.stateDir, "ledger.2026-12-01T03-00-00-000Z.ndjson");
  writeFileSync(plainArchive, '{"step":"unrelated","value":}\n');
  assert.throws(() => before.inventory(), /incomplete ledger union/);
  const opened = countArchiveReads(t);
  assert.throws((await freshReviewSpec(deps)).inventory, /incomplete ledger union/);
  assert.deepEqual(opened, [basename(plainArchive)]);
  opened.length = 0;
  assert.throws((await freshReviewSpec(deps)).inventory, /incomplete ledger union/);
  assert.deepEqual(opened, []);
  writeFileSync(plainArchive, `${JSON.stringify(row)}\n`);
  writeFileSync(path, '{"step":"unrelated","value":}\n');
  assert.throws(() => before.inventory(), /incomplete ledger union/);
  assert.throws(() => after.inventory(), /incomplete ledger union/);
  writeFileSync(path, `${JSON.stringify(row)}\n`);
  rmSync(plainArchive);
  assert.throws(() => before.inventory(), /incomplete ledger union/);
  assert.throws((await freshReviewSpec(deps)).inventory, /incomplete ledger union/);
});

test("W1-T13973 criterion 4: the queue judge preserves task selection, filings and window refusals", async t => {
  const { deps } = fixture(t);
  const url = import.meta.resolve("#src/lib/queue-judge-gardener.js");
  const { buildQueueJudgeSources, queueJudgeGardenSpec }: typeof import("#src/lib/queue-judge-gardener.js") = await import(url);
  const taskText = (id: string, parent?: string) => [
    `- id: ${id}`, `  title: "${id}"`, "  repo: remudero", `  depends_on: [${parent ?? ""}]`,
    "  type: implement", "  verify: auto", "  risk: low", "  files:", `    - src/${id}.ts`,
    "  priority: 2", "  status: queued", "  attempts: 0", "",
  ].join("\n");
  const root = deps.repoRoot;
  const shards = new Map([["W1-T1", "plan/tasks.d/w1-t1.yaml"], ["W1-T2", "plan/tasks.d/w1-t2.yaml"]]);
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  const first = taskText("W1-T1"), second = taskText("W1-T2", "W1-T1");
  const firstPath = join(root, shards.get("W1-T1")!);
  writeFileSync(firstPath, first);
  writeFileSync(join(root, shards.get("W1-T2")!), second);
  const tasks = [...parseTasksFromYaml(first, "w1-t1.yaml"), ...parseTasksFromYaml(second, "w1-t2.yaml")];
  const overrides: Partial<QueueJudgeSources> = {
    clock: fixedClock(Date.parse(times[2]!)), plan: () => ({ open: tasks, all: tasks, shards }),
    incidents: () => [], openPrNumbers: () => new Set(), filingDates: () => new Map(), history: () => [],
    churn: () => 1, credited: () => 0,
    judgeText: async () => JSON.stringify({ moves: [{ id: "W1-T1", priority: 1, reason: "unblocks its dependent",
      evidence: ["dependents"], expected_cost_of_delay: 5,
      expected_outcome: { unblocks_tasks: ["W1-T2"], ends_incidents: [], unsticks_prs: [], starts_within: 2 } }] }),
  };
  writeLedger([], { dir: root, rotations: [{
    at: "2026-12-01T02:30:00.000Z", gz: true,
    rows: [{ ts: times[0], step: "run.start", task_id: "W1-T3", run_id: "run-W1-T3-1" }],
  }] });
  const oldReader: QueueJudgeSources["ledger"] = (steps, sinceTs) => {
    const read = readLedgerUnionRecordsSync(root, { step: steps, sinceTs, refuseIncomplete: true });
    if (!read.ok) throw new Error(`queue judge: incomplete ledger union: ${read.unread.join(", ")}`);
    return read.rows;
  };
  const base = queueJudgeGardenSpec(deps, { ...overrides, ledger: oldReader });
  const current = queueJudgeGardenSpec(deps, overrides);
  const before = await base.inventoryAsync!();
  const after = await current.inventoryAsync!();
  assert.deepEqual(after, before);
  assert.equal(current.fingerprint(after), base.fingerprint(before));
  const actions = current.candidates(after, () => 0.5);
  assert.deepEqual(actions, base.candidates(before, () => 0.5));
  assert.deepEqual(actions.map(action => action.target), ["W1-T1"]);
  const checkout = () => ({ root, land: () => undefined, dispose: () => {} });
  const plan = { acting: ["raise" as const], actions };
  const expected = base.apply(checkout(), plan, base.scorecard(before, plan));
  assert.ok(expected);
  const filed = readFileSync(firstPath, "utf8");
  writeFileSync(firstPath, first);
  assert.deepEqual(current.apply(checkout(), plan, current.scorecard(after, plan)), expected);
  assert.equal(readFileSync(firstPath, "utf8"), filed);

  const oldArchive = join(root, "ledger.2026-12-01T02-00-00-000Z.ndjson.gz");
  writeFileSync(oldArchive, "invalid gzip");
  const newReader = buildQueueJudgeSources(deps).ledger;
  assert.deepEqual(newReader(["run.start"], times[2]), oldReader(["run.start"], times[2]));
  assert.throws(() => oldReader(["run.start"], times[0]), /incomplete ledger union/);
  assert.throws(() => newReader(["run.start"], times[0]), /incomplete ledger union/);
});
