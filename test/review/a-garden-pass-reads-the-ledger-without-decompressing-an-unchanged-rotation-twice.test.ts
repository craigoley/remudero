import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import { createGardenerRuntimeWriter } from "#src/lib/gardener-runtime.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildQueueJudgeSources, queueJudgeGardenSpec } from "#src/lib/queue-judge-gardener.js";
import { classifyReviewOutcome, reviewReplayLedgerFields, type ReviewReplayInput } from "#src/lib/review-outcome-class.js";
import { REVIEW_REPLAY_SAMPLE_PATH, reviewReplayGardenSpec } from "#src/lib/review-replay-sample.js";
import { REVIEWER_HEALTH_VERSION, reviewerHealthStatePath } from "#src/lib/reviewer-health.js";
import { gardenerOriginEnv, GARDENER_ORIGIN_ENV } from "#src/lib/worker-containment.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const stamp = (day: number) => `2026-10-${day}T12:00:00.000Z`;
const archive = (day: number, gzip = true) => `ledger.2026-10-${day}T13-00-00-000Z.ndjson${gzip ? ".gz" : ""}`;
const ndjson = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const record = (day: number, outcome = "success") => {
  const input: ReviewReplayInput = { stage: "semantic", plan_only: false, required_semantic: true, criteria_count: 1,
    risk_present: true, budget_present: true, untasked: false, head_task_resolved: true, own_task_record_missing: false,
    reviewer_outcome: outcome, verdict_lines: ["REVIEW_VERDICT 1: PASS"] };
  return JSON.stringify({ ts: stamp(day), step: "review.replay_input", run_id: `review-${day}`,
    ...reviewReplayLedgerFields(input, classifyReviewOutcome(input), { pr_url: `https://github.com/acme/app/pull/${day}`,
      head_sha: "e".repeat(40), reviewer_code_sha: "f".repeat(40) }) }) + "\n";
};

function fixture(t: TestContext): string {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-garden-ledger-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  writeFileSync(join(stateDir, archive(17)), gzipSync(record(17)));
  writeFileSync(join(stateDir, archive(18, false)), record(17) + record(18, "spawn_error"));
  writeFileSync(join(stateDir, "ledger.ndjson"), record(18, "spawn_error") + record(19));
  writeFileSync(reviewerHealthStatePath(stateDir), JSON.stringify({ version: REVIEWER_HEALTH_VERSION, seededAt: stamp(17),
    cursor: { liveOffset: 0 }, shas: {}, closed: [], incident: null }));
  return stateDir;
}

function gardenChild<T>(stateDir: string, garden: string, inventory: string, passId?: string):
  { inventory: T; archiveReads: string[]; readBytes: number } {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { basename, dirname } from "node:path";
    import { realLedgerFs } from "#src/lib/ledger-union.js";
    const stateDir = process.argv[1];
    const archiveReads = [];
    let readBytes = 0;
    const count = bytes => { readBytes += bytes.length; return bytes; };
    const read = realLedgerFs.readFileSync;
    const readRange = realLedgerFs.readRangeSync;
    realLedgerFs.readFileSync = path => {
      const file = basename(path);
      if (dirname(path) === stateDir && /^ledger\\..+\\.ndjson(?:\\.gz)?$/.test(file)) archiveReads.push(file);
      return count(read(path));
    };
    realLedgerFs.readRangeSync = (...args) => count(readRange(...args));
    const deps = { stateDir, repoRoot: stateDir, log() {} };
    ${inventory}
    console.log(JSON.stringify({ inventory, archiveReads, readBytes }));
  `, stateDir], { cwd: REPO_ROOT, encoding: "utf8",
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "",
      [GARDENER_ORIGIN_ENV]: gardenerOriginEnv(garden, passId) } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const unexpected = (): never => { throw new Error("unexpected garden effect"); };

const reviewChild = (stateDir: string, passId?: string) => gardenChild<string>(stateDir, "review-replay", `
  const { reviewReplayGardenSpec } = await import("#src/lib/review-replay-sample.js");
  const inventory = reviewReplayGardenSpec(deps, () => "revision").inventory();
`, passId);

test("W1-T13973 criterion 1: fresh review-replay processes open only new rotations", t => {
  const stateDir = fixture(t);
  const first = reviewChild(stateDir);
  assert.deepEqual(first.archiveReads, [archive(17), archive(18, false)]);
  const repeated = reviewChild(stateDir);
  assert.equal(repeated.inventory, first.inventory);
  assert.deepEqual(repeated.archiveReads, []);

  writeFileSync(join(stateDir, archive(20)), gzipSync(record(20, "spawn_error")));
  const next = reviewChild(stateDir);
  assert.deepEqual(next.archiveReads, [archive(20)]);
  assert.notEqual(next.inventory, first.inventory);
});

test("W1-T13973 criterion 2: queue judge retains its full and windowed reads across fresh processes", t => {
  const stateDir = fixture(t);
  const own = { ts: stamp(17), step: "queue_judge.prediction", task_id: "W1-T1" };
  const early = { ts: stamp(17), step: "run.start", task_id: "W1-T1" };
  const recent = { ts: stamp(18), step: "run.start", task_id: "W1-T2" };
  const carry = { ts: stamp(19), step: "queue_judge.packs_left_out", task_ids: ["W1-T3"] };
  writeFileSync(join(stateDir, archive(17)), gzipSync(ndjson(own, early)));
  writeFileSync(join(stateDir, archive(18, false)), ndjson(own, recent));
  writeFileSync(join(stateDir, "ledger.ndjson"), ndjson(recent, carry));
  const read = () => gardenChild<Record<string, unknown>[][]>(stateDir, "queue-judge", `
    const { buildQueueJudgeSources } = await import("#src/lib/queue-judge-gardener.js");
    const ledger = buildQueueJudgeSources(deps).ledger;
    const inventory = [ledger(["queue_judge.prediction"]), ledger(["run.start"], "${stamp(18)}"),
      ledger(["queue_judge.packs_left_out"])];
  `);
  const first = read();
  assert.deepEqual(first.archiveReads, [archive(17), archive(18, false)]);
  assert.deepEqual(first.inventory, [[own], [recent], [carry]]);
  const repeated = read();
  assert.deepEqual(repeated.inventory, first.inventory);
  assert.deepEqual(repeated.archiveReads, []);

  // A broken rotation inside the read window refuses, even after its digest was populated.
  const ledger = buildQueueJudgeSources({ stateDir, repoRoot: stateDir, log() {}, openWorkspace: unexpected }).ledger;
  writeFileSync(join(stateDir, archive(17)), "unreadable gzip");
  assert.throws(() => ledger(["queue_judge.prediction"]), /incomplete ledger union/);
  assert.deepEqual(ledger(["run.start"], stamp(18)), [recent]);
});

test("W1-T13973 criterion 2: existing garden digests also survive a fresh process", t => {
  const stateDir = fixture(t);
  const fixtureRows = (day: number) => ndjson(
    { ts: stamp(day), step: "sweep.disposed", pr: day, disposition: "blocked" },
    { ts: stamp(day), step: "selector-shadow.observation", ci_run_id: day, head_sha: "f".repeat(40),
      source: "replay", full_run: true, floor_size: 5, recovered: 0, failures: [] },
  );
  writeFileSync(join(stateDir, archive(17)), gzipSync(fixtureRows(17)));
  writeFileSync(join(stateDir, archive(18, false)), fixtureRows(18));
  const read = () => gardenChild<{ rows: unknown[]; archiveReads: string[] }[]>(stateDir, "flow-remedy", `
    const { readCiFrictionLedgerRecords } = await import("#src/lib/ci-friction-gardener.js");
    const { FLOW_LADDER, readLadderRecords } = await import("#src/lib/flow-remedy-gardener.js");
    const { readSelectorShadowObservations } = await import("#src/lib/selector-shadow-gardener.js");
    const readGarden = (getRows) => {
      const start = archiveReads.length;
      const rows = getRows();
      return { rows, archiveReads: archiveReads.slice(start) };
    };
    const inventory = [
      readGarden(() => readCiFrictionLedgerRecords(stateDir).map(row => row.pr)),
      readGarden(() => readLadderRecords(stateDir, FLOW_LADDER).map(row => row.pr)),
      readGarden(() => readSelectorShadowObservations(stateDir).observations.map(row => row.runId)),
    ];
  `).inventory;
  for (const garden of read()) {
    assert.deepEqual(garden.rows, [17, 18]);
    assert.deepEqual(garden.archiveReads, [archive(17), archive(18, false)]);
  }
  for (const garden of read()) {
    assert.deepEqual(garden.rows, [17, 18]);
    assert.deepEqual(garden.archiveReads, []);
  }
});

test("W1-T13973 criterion 3: the lifecycle row carries bytes and rotation parses from the child", async t => {
  const stateDir = fixture(t);
  const rows: Record<string, unknown>[] = [];
  const writer = createGardenerRuntimeWriter({ stateDir, repository: "acme/app", daemonRunId: "daemon",
    gardens: [{ name: "review-replay", scope: "repository", enabled: true, cadenceMs: 1 }],
    log: (_step, row) => { if (row) rows.push(row); } });
  for (const rotations of [2, 0]) {
    const passId = randomUUID();
    const pass = { name: "review-replay", observedAt: stamp(21), passId, nextDueAt: null };
    writer.record({ ...pass, phase: "queued", queueMs: null, executionMs: null, exit: null, reason: null });
    writer.record({ ...pass, phase: "running", queueMs: 0, executionMs: null, exit: null, reason: null });
    const child = reviewChild(stateDir, passId);
    writer.record({ ...pass, phase: "completed", queueMs: 0, executionMs: 1, exit: 0, reason: "process-completed" });
    const row = rows.at(-1)!;
    assert.equal(row.passId, passId);
    assert.equal(row.ledger_rotations_parsed, rotations);
    assert.ok(child.readBytes > 0);
    assert.equal(row.ledger_bytes_read, child.readBytes);
  }
  await writer.flush();
});

test("W1-T13973 criterion 4: the replay inventory, fingerprint, candidates and filing match the whole union", t => {
  const stateDir = fixture(t);
  const deps = { stateDir, repoRoot: stateDir, log() {}, openWorkspace() { throw new Error("unexpected workspace"); } };
  const base = reviewReplayGardenSpec(deps, () => "revision", { readLedger: readLedgerUnionRecordsSync });
  const cached = reviewReplayGardenSpec(deps, () => "revision");
  const prior = base.inventory();
  const current = cached.inventory();
  assert.equal(current, prior);
  assert.equal(cached.fingerprint(current), base.fingerprint(prior));
  const oldCandidate = base.candidates(prior, () => 0, [])[0]!;
  const newCandidate = cached.candidates(current, () => 0, [])[0]!;
  assert.deepEqual(newCandidate, oldCandidate);
  const file = (spec: typeof cached, candidate: typeof newCandidate, name: string) => {
    const root = join(stateDir, name);
    mkdirSync(root);
    const receipt = spec.apply({ root, land() { throw new Error("unexpected landing"); }, dispose() {} },
      { actions: [candidate], acting: ["refresh"] }, {});
    return { receipt, content: readFileSync(join(root, REVIEW_REPLAY_SAMPLE_PATH), "utf8") };
  };
  assert.deepEqual(file(cached, newCandidate, "cached"), file(base, oldCandidate, "whole"));

  const bothRefuse = () => {
    for (const spec of [base, cached]) assert.throws(() => spec.inventory(), /refuses an incomplete ledger union/);
  };
  writeFileSync(join(stateDir, "ledger.ndjson"), "{malformed}\n");
  bothRefuse();
  writeFileSync(join(stateDir, "ledger.ndjson"), record(19));
  const unrelatedRotation = join(stateDir, archive(20));
  const unrelatedRow = JSON.stringify({ ts: stamp(20), step: "run.start" });
  writeFileSync(unrelatedRotation, gzipSync(`${unrelatedRow}\n{malformed}\n`));
  bothRefuse();
  rmSync(unrelatedRotation);
  writeFileSync(join(stateDir, archive(17)), "unreadable gzip");
  bothRefuse();
  rmSync(join(stateDir, archive(17)));
  rmSync(join(stateDir, archive(18, false)));
  bothRefuse();
});

test("W1-T13973 criterion 4: queue judge ranks and files the same move from the replayed union", async t => {
  const stateDir = fixture(t);
  const start = { ts: stamp(17), step: "run.start", task_id: "W1-T3", run_id: "run-3" };
  writeFileSync(join(stateDir, archive(17)), gzipSync(JSON.stringify(start) + "\n"));
  const rel = "plan/tasks.d/W1-T1.yaml";
  const shardText = (id: string, dependsOn: string[]) => [
    `- id: ${id}`, `  title: Task ${id}`, "  repo: remudero", "  type: implement", "  verify: auto", "  risk: low",
    `  depends_on: [${dependsOn.join(", ")}]`, `  files: [src/${id}.ts]`, "  priority: 2", "  status: queued", "  attempts: 0", "",
  ].join("\n");
  const shard = shardText("W1-T1", []);
  const dependent = shardText("W1-T2", ["W1-T1"]);
  const tasks = [...parseTasksFromYaml(shard, rel), ...parseTasksFromYaml(dependent, "W1-T2.yaml")];
  const deps = { stateDir, repoRoot: stateDir, clock: fixedClock(Date.parse(stamp(20))), log() {}, openWorkspace: unexpected };
  const ports = {
    plan: () => ({ all: tasks, open: tasks, shards: new Map([["W1-T1", rel]]) }),
    readShard: () => shard, openPrNumbers: () => new Set<number>(), filingDates: () => new Map(),
    churn: () => 100, credited: () => 0, history: () => [],
    judgeText: async () => JSON.stringify({ moves: [{ id: "W1-T1", priority: 1, reason: "unblocks the second task",
      evidence: ["dependents"], expected_cost_of_delay: 7, expected_outcome: { unblocks_tasks: ["W1-T2"],
        ends_incidents: [], unsticks_prs: [], starts_within: 2 } }] }),
  };
  const base = queueJudgeGardenSpec(deps, { ...ports, ledger: (step, sinceTs) => {
    const read = readLedgerUnionRecordsSync(stateDir, { step, sinceTs, refuseIncomplete: true });
    assert.equal(read.ok, true);
    return read.rows;
  } });
  const cached = queueJudgeGardenSpec(deps, ports);
  const prior = await base.inventoryAsync!();
  const current = await cached.inventoryAsync!();
  assert.deepEqual(current, prior);
  assert.equal(cached.fingerprint(current), base.fingerprint(prior));
  const actions = cached.candidates(current, () => 0);
  assert.deepEqual(actions, base.candidates(prior, () => 0));
  assert.equal(actions.length, 1);
  const file = (spec: typeof cached, name: string) => {
    const root = join(stateDir, name);
    mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(root, rel), shard);
    const plan = { actions, acting: ["raise" as const] };
    const receipt = spec.apply({ root, land: unexpected, dispose() {} }, plan, spec.scorecard(current, plan));
    return { receipt, content: readFileSync(join(root, rel), "utf8") };
  };
  const filing = file(cached, "cached");
  assert.ok(filing.receipt);
  assert.deepEqual(filing, file(base, "whole"));
});
