import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { computeBoardSnapshot } from "#src/lib/board.js";
import { createBoardProjection } from "#src/lib/board-projection.js";
import { fixedClock } from "#src/lib/clock.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { createNowView, type NowViewContext } from "#src/lib/now-view.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import type { GitHub } from "#src/lib/status.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const NOW = Date.parse("2026-10-01T12:00:00Z");
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1_000).toISOString();
const [active, pending] = ["W1-T1", "W1-T2"] as const;
const tasks: Task[] = [active, pending].map((id) => ({
  id, title: id, repo: "remudero", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0,
}));
const plan: Plan = { tasks, byId: new Map(tasks.map((task) => [task.id, task])) };
const pr = { number: 42, url: "https://github.com/o/r/pull/42", state: "OPEN", headRefOid: "head",
  headRefName: "run-W1-T1-1790000000000" };

function fixture(t: TestContext) {
  const root = readModelFixtureDir(t, "now-snapshot").dir;
  const clock = fixedClock(NOW);
  const ledgerDir = join(root, "core", "state");
  mkdirSync(ledgerDir, { recursive: true });
  const ledgerPath = join(ledgerDir, "ledger.ndjson");
  const db = openProjectorReadModel(join(root, "home"), "core", clock);
  onReadModelClose(t, () => db.close());
  const leased = acquireLease(db, { clock, ttlMs: 1e12 });
  assert.ok(leased.ok);
  const { lease } = leased;
  const projector = createLedgerProjector({ ledgerDir, db, lease, clock });
  const append = (...rows: Record<string, unknown>[]) => {
    appendFileSync(ledgerPath, rows.map((row) => JSON.stringify({ host: "h1", ...row }) + "\n").join(""));
    projector.tick();
  };
  append(
    { ts: at(500), step: "run.start", task_id: active, run_id: "r1" },
    { ts: at(400), step: "implement.done", task_id: active, run_id: "r1", cost_usd: 1.25, num_turns: 8 },
    { ts: at(350), step: "run.start", task_id: pending, run_id: "r2" },
    { ts: at(300), step: "fix.dispatch", task_id: active, run_id: "fix-r1" },
    { ts: at(275), step: "sweep.disposed", task_id: active, pr_number: pr.number, pr_url: pr.url,
      head_sha: pr.headRefOid, disposition: "blocked-fixable", reason: "checks failed" },
    { ts: at(250), step: "fix.done", task_id: active, run_id: "fix-r1", cost_usd: 0.5, num_turns: 4 },
  );
  const github: GitHub = {
    prByRef: (ref) => ref === pr.number || ref === pr.url ? pr : null,
    listOpenHeadBranches: () => [pr],
    listMergedHeadBranches: () => [],
    findMergedByTrailer: () => null,
    headRefName: () => pr.headRefName,
    prBody: () => undefined,
  };
  const ctx: NowViewContext = { now: NOW, switches: { views: { now: "shadow" } }, instances: [{
    state: { instance: "core", generation: Number(db.meta("generation")), lease: "held", failures: 0, tickedAt: NOW, newestTs: null },
    db, lease,
  }] };
  return { append, clock, ctx, db, github, ledgerDir, ledgerPath, lease };
}

test("test/the-now-view-snapshot-stage-does-not-re-walk-every-ledger-row.test.ts: W1-T6015 criterion 1: the snapshot reads no retained rows and matches the row-walking body", (t) => {
  const { clock, ctx, github, ledgerDir } = fixture(t);
  let countReads = false;
  let reads = 0;
  let wrappedLength = 0;
  const view = createNowView({
    instances: [{ name: "core", ledgerDir, repo: "o/r" }], clock, readPlan: () => plan,
    github: () => ({ github, generation: "g", source: { asOf: null, state: "fresh" } }),
    hostProbe: { readLive: () => [], diskFree: () => 1_000_000, rateLimit: () => 5_000 },
    dependencyGates: () => [], planBehind: () => ({ commits: 0 }), listGrilling: () => [],
    wrapBoardRows(rows) {
      wrappedLength = rows.length;
      return new Proxy(rows, {
        get(target, key, receiver) {
          if (countReads && typeof key === "string" && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver);
        },
      });
    },
  });
  const step = () => {
    let remaining = 1;
    view.prepare(ctx, () => remaining-- > 0);
  };
  for (let i = 0; i < 3; i++) step();
  assert.ok(wrappedLength > 1, "the board stage supplied a non-empty projection");
  countReads = true;
  step();
  countReads = false;
  assert.ok(Object.hasOwn(view.stages(ctx) ?? {}, "snapshot"), "the counted step built the snapshot");
  assert.equal(reads, 0, "the snapshot stage made no indexed reads of the projection's rows");
  const [body] = view.materialize(ctx);
  assert.ok(body);
  const legacy = view.legacy(body.key, NOW, body.data);
  assert.ok(legacy);
  assert.deepEqual(body.data, legacy.data);
});

test("W1-T6015: snapshot lookups match the full board scan after late rows, run resets and resume", (t) => {
  const { append, clock, db, github, ledgerPath, lease } = fixture(t);
  const resume = { code: "now-snapshot-test", save: () => null, load: () => {} };
  const steps: string[] = [];
  const createBoard = () => createBoardProjection({
    db, lease, ledgerPath, github, clock, readPlan: () => plan, resume, log: (step) => void steps.push(step),
  });
  const board = createBoard();
  const check = (projection: typeof board, expected: { spend?: number; turns?: number; pending?: true }) => {
    assert.equal(projection.update({ force: true }).caughtUp, true);
    const rows = projection.rows() as Array<Record<string, unknown>>;
    const deps = { plan, ledgerPath, github, now: clock.now, readLedger: () => rows, ledgerIndex: projection.index(rows) };
    const options = { catalog: null, reuseProjection: (task: Task) => projection.projections().get(task.id) };
    const snapshot = computeBoardSnapshot(deps, { ...options, snapshotLedger: projection.snapshotLedger });
    assert.deepEqual(snapshot, computeBoardSnapshot(deps, options));
    const task = snapshot.tasks.find((row) => row.taskId === active);
    assert.equal(task?.liveSpendUsd, expected.spend);
    assert.equal(task?.liveTurns, expected.turns);
    assert.equal(task?.liveSpendPending, expected.pending);
    assert.equal(snapshot.tasks.find((row) => row.taskId === pending)?.liveSpendPending, true);
  };
  check(board, { spend: 1.75, turns: 12 });
  append({ ts: at(375), step: "implement.done", task_id: active, run_id: "r1", cost_usd: 0.25, num_turns: 2 });
  check(board, { spend: 2, turns: 14 });
  append({ ts: at(150), step: "verdict", task_id: active, run_id: "r1", verdict: "failed" });
  check(board, {});
  append({ ts: at(100), step: "run.start", task_id: active, run_id: "r3" });
  check(board, { pending: true });
  append({ ts: at(50), step: "implement.done", task_id: active, run_id: "r3", cost_usd: 0, num_turns: 0 });
  check(board, { spend: 0, turns: 0 });
  board.save();
  check(createBoard(), { spend: 0, turns: 0 });
  assert.ok(steps.includes("read_model.board_resumed"), "the second projection loaded the saved rows");
});
