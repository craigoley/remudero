// W1-T19698: a rotation writes its kept rows first and the newest rows last. A Workstreams body built while the projector is
// still in the first part holds newest rows that the old side, which reads the file only that far, does not have.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { MIN_TRANSACTION_LINES } from "#src/lib/ledger-projector.js";
import { createReadModelTicker, ledgerSource, type ReadModelInstanceState, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import type { ViewBodyEntry } from "#src/lib/views.js";
import { createWorkstreamsView, WORKSTREAMS_VIEW_NAME, type WorkstreamsData } from "#src/lib/workstreams-view.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

const NOW = Date.parse("2026-12-28T14:30:14.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const PLAN = `- id: A
  title: a task
  repo: acme/game
  type: implement
  depends_on: []
  status: queued
`;
/** Above the kept rows and below the whole file, so a rotation happens and writes no row of its own. */
const CEILING_BYTES = 25_000;
const rows = (step: string, from: number, count: number): string => Array.from({ length: count }, (_, n) =>
  `${JSON.stringify({ ts: iso(from + n), step, run_id: "r1", task_id: "A", n })}\n`).join("");

/** The real projector and view over one instance. `slow` makes every clock read take 10 ms, so a tick stops after one transaction. */
function game(t: { after: (fn: () => void) => void }, lose = false) {
  const home = join(readModelFixtureDir(t, "workstreams-half-read").dir, "game");
  const ledgerDir = join(home, "state");
  const ledger = join(ledgerDir, "ledger.ndjson");
  mkdirSync(join(ledgerDir, "read-model"), { recursive: true });
  mkdirSync(join(home, "plan"), { recursive: true });
  writeFileSync(join(home, "plan", "tasks.yaml"), PLAN);
  writeFileSync(ledger, rows("verdict.merged", NOW - 900_000, MIN_TRANSACTION_LINES * 3) + rows("worker.activity", NOW - 60_000, 150));
  let ms = NOW;
  let slow = false;
  const read = (): number => (slow ? (ms += 10) : ms);
  const clock: Clock = { now: read, date: () => new Date(read()), iso: () => iso(read()) };
  const instances = [{ name: "game", ledgerDir, repo: "acme/game", planPath: join(home, "plan", "tasks.yaml") }];
  const view = createWorkstreamsView<ReadModelInstanceState>({ instances, ledgerSource, debounceMs: 0 });
  let applied: { off: number; size: number } | undefined;
  const prepare: NonNullable<typeof view.prepare> = (context, more) => {
    const db = context.instances[0]!.db!;
    if (lose) db.prepare("DELETE FROM activity_ring WHERE body LIKE '%worker.activity%\"n\":7}%'").run();
    const row = db.prepare("SELECT off, size FROM source_file WHERE name = 'ledger.ndjson'").get()!;
    applied = { off: Number(row.off), size: Number(row.size) };
    return view.prepare!(context, more);
  };
  const posted: ReadModelWorkerMessage[] = [];
  switchViewsOn(ledgerDir, [WORKSTREAMS_VIEW_NAME]);
  const ticker = createReadModelTicker({ stateDir: ledgerDir, instances, views: [{ ...view, prepare }], clock, holder: "workstreams-half-read", oracle: "off", tickBudgetMs: 1, passBudgetMs: 60_000, post: (m) => posted.push(m) });
  onReadModelClose(t, () => ticker.release());
  ticker.start();
  const newest = (): WorkstreamsData => {
    const entries: ViewBodyEntry[] = posted.flatMap((m) => (m.type === "body" && m.entry.view === WORKSTREAMS_VIEW_NAME ? [m.entry] : []));
    return entries.at(-1)!.body.data as WorkstreamsData;
  };
  const tick = (part = false): WorkstreamsData => {
    slow = part;
    ms += 5_000;
    try {
      ticker.tick();
    } finally {
      slow = false;
    }
    return newest();
  };
  const sample = (data: WorkstreamsData) => {
    const legacy = view.legacy("", ms, data);
    assert.ok(legacy, "the view built this body");
    return legacy;
  };
  /** A rotation during which `late` is written to the old live file and projected before the new file takes its place. */
  const rotate = (late: string): void => {
    const rotated = rotateLedger(ledger, { ceilingBytes: CEILING_BYTES, smoothingWindowMs: 0, retainedSteps: new Set(["verdict.merged"]), now: () => new Date(ms),
      beforeRename: () => { if (late) { appendFileSync(ledger, late); tick(); } } });
    assert.equal(rotated.rotated, true, "fixture: the ledger really rotated");
  };
  return { tick, sample, rotate, ledger, applied: () => applied! };
}

/** The first body built after the rotation, with the new live file read only in part. */
function halfRead(f: ReturnType<typeof game>, late: string): WorkstreamsData {
  f.tick();
  f.rotate(late);
  const built = f.tick(true);
  assert.ok(f.applied().off < f.applied().size, `fixture: the projector stopped part-way, ${JSON.stringify(f.applied())}`);
  return built;
}

test("W1-T19698 criterion 1: a body with a row past the half-read part of the live file skips its sample and names the instance", (t) => {
  const f = game(t);
  const built = halfRead(f, rows("worker.activity", NOW + 1_000, 3));
  const legacy = f.sample(built);
  assert.notDeepEqual(legacy.data, built, "reproduced: the old side lacks the newest rows, which counted as real differences");
  assert.equal(legacy.unready, "the game ledger was only partly read when this body was built");
});

test("W1-T19698 criterion 2: when the projector reaches the end of the file a new body is built and counts, with no new row written", (t) => {
  const f = game(t);
  const part = halfRead(f, rows("worker.activity", NOW + 1_000, 3));
  const whole = f.tick();
  assert.equal(f.applied().off, f.applied().size, "fixture: the file is now read to its end");
  assert.notEqual(whole, part, "a new body was built");
  assert.equal(f.sample(whole).unready, undefined);
  assert.deepEqual(f.sample(whole).data, whole, "and the two sides agree");
});

test("W1-T19698 criterion 3: a missing row is still a real difference, and a half-read file that both sides cover is compared", (t) => {
  const covered = game(t);
  const same = halfRead(covered, "");
  assert.equal(covered.sample(same).unready, undefined, "nothing the body holds is past the part that was read");
  assert.deepEqual(covered.sample(same).data, same);

  const lost = game(t, true);
  const whole = lost.tick();
  assert.equal(lost.sample(whole).unready, undefined, "a file read to its end never skips for this reason");
  assert.notDeepEqual(lost.sample(whole).data, whole, "the row that the view lost is a difference");

  const lostPart = game(t, true);
  const part = halfRead(lostPart, "");
  assert.equal(lostPart.sample(part).unready, undefined, "the old side holds every row the body has");
  assert.notDeepEqual(lostPart.sample(part).data, part, "so the lost row is still a difference");
});
