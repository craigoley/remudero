// W1-T19031: a ledger rotation after the Workstreams body was built skips that comparison. On 2026-12-25 at 22:30:15Z the
// old route's read lacked the new archive's rows, and 335 false differences set the view's count back to 0.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { createReadModelTicker, ledgerSource, type ReadModelInstanceState, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import type { ViewBodyEntry } from "#src/lib/views.js";
import { createWorkstreamsView, WORKSTREAMS_VIEW_NAME, type WorkstreamsData } from "#src/lib/workstreams-view.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

const NOW = Date.parse("2026-12-25T22:28:26.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const plan = (repo: string): string => `- id: A
  title: a task
  repo: ${repo}
  type: implement
  depends_on: []
  status: queued
`;
const rows = (from: number, count: number): string => Array.from({ length: count }, (_, n) =>
  `${JSON.stringify({ ts: iso(from + n * 1_000), step: "worker.activity", run_id: "r1", task_id: "A", n })}\n`).join("");

/** A row that every rotation carries into the new live file. */
const VERDICT = `${JSON.stringify({ ts: iso(NOW - 90_000), step: "verdict.merged", run_id: "r0", task_id: "A" })}\n`;

/** The real projector and view over two instances, each with thirty rows; `game` is the one the tests rotate.
 *  `lose` drops one applied row from game's store before the body is built, as a faulty projector would. */
function fleet(t: { after: (fn: () => void) => void }, lose = false) {
  const root = readModelFixtureDir(t, "workstreams-rotation").dir;
  const instances = ["core", "game"].map((name) => {
    const home = join(root, name);
    const ledgerDir = join(home, "state");
    mkdirSync(join(ledgerDir, "read-model"), { recursive: true });
    mkdirSync(join(home, "plan"), { recursive: true });
    writeFileSync(join(home, "plan", "tasks.yaml"), plan(`acme/${name}`));
    writeFileSync(join(ledgerDir, "ledger.ndjson"), VERDICT + rows(NOW - 60_000, 30));
    return { name, ledgerDir, repo: `acme/${name}`, planPath: join(home, "plan", "tasks.yaml") };
  });
  const [core, game] = instances;
  let ms = NOW;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => iso(ms) };
  const view = createWorkstreamsView<ReadModelInstanceState>({ instances, ledgerSource, debounceMs: 0 });
  const prepare: NonNullable<typeof view.prepare> = (context, more) => {
    if (lose) context.instances.find(({ state }) => state.instance === "game")!.db!.prepare("DELETE FROM activity_ring WHERE body LIKE '%\"n\":7}%'").run();
    return view.prepare!(context, more);
  };
  const posted: ReadModelWorkerMessage[] = [];
  switchViewsOn(core!.ledgerDir, [WORKSTREAMS_VIEW_NAME]);
  const ticker = createReadModelTicker({ stateDir: core!.ledgerDir, instances, views: [{ ...view, prepare }], clock, holder: "workstreams-rotation", oracle: "off", post: (m) => posted.push(m) });
  onReadModelClose(t, () => ticker.release());
  ticker.start();
  /** The newest body after one tick `at` that instant. */
  const body = (at: number): WorkstreamsData => {
    ms = at;
    ticker.tick();
    const entries: ViewBodyEntry[] = posted.flatMap((m) => (m.type === "body" && m.entry.view === WORKSTREAMS_VIEW_NAME ? [m.entry] : []));
    return entries.at(-1)!.body.data as WorkstreamsData;
  };
  const sample = (data: WorkstreamsData) => {
    const legacy = view.legacy("", ms, data);
    assert.ok(legacy, "the view built this body");
    return legacy;
  };
  return { body, sample, gameLedger: join(game!.ledgerDir, "ledger.ndjson"), gameDir: game!.ledgerDir };
}

test("W1-T19031 criterion 1: a rotation after the body was built skips the sample and names the instance, and the next body's sample counts", (t) => {
  const f = fleet(t);
  const built = f.body(NOW);
  assert.equal(f.sample(built).unready, undefined, "positive control: before the rotation the sample counts");
  assert.deepEqual(f.sample(built).data, built);

  const rotated = rotateLedger(f.gameLedger, { ceilingBytes: 2_000, smoothingWindowMs: 0, retainedSteps: new Set(["verdict.merged"]), now: () => new Date(NOW + 5_000) });
  assert.equal(rotated.rotated, true, "fixture: the ledger really rotated");
  assert.equal(f.sample(built).unready, "the game ledger was rotated after this body");

  assert.equal(readFileSync(f.gameLedger, "utf8"), VERDICT, "fixture: the rotation carried an old row and wrote none, so an idle project shows no new activity");
  const next = f.body(NOW + 10_000);
  assert.notEqual(next, built, "a new body was built");
  assert.equal(f.sample(next).unready, undefined);
  assert.deepEqual(f.sample(next).data, next, "and the two sides agree again");
});

test("W1-T19031 criterion 1: a live ledger that is gone skips the sample too", (t) => {
  const f = fleet(t);
  const built = f.body(NOW);
  renameSync(f.gameLedger, join(f.gameDir, "ledger.2026-12-25T22-30-08-000Z.ndjson"));
  assert.equal(f.sample(built).unready, "the game ledger was rotated after this body");
});

test("W1-T19031 criterion 2: an archive that the old route could not read skips the sample and is named", (t) => {
  const f = fleet(t);
  const archive = "ledger.2026-12-25T22-00-00-000Z.ndjson.gz";
  writeFileSync(join(f.gameDir, archive), "not a gzip file");
  const built = f.body(NOW);
  assert.equal(f.sample(built).unready, `the game ledger archive ${archive} could not be read`);
});

test("W1-T19031 criterion 3: with no rotation and no unread archive, a row that one side lacks is still a real difference", (t) => {
  for (const lose of [false, true]) {
    const f = fleet(t, lose);
    writeFileSync(join(f.gameDir, "ledger.2026-12-25T22-00-00-000Z.ndjson"), rows(NOW - 120_000, 5));
    const built = f.body(NOW);
    appendFileSync(f.gameLedger, rows(NOW + 1_000, 3));
    const legacy = f.sample(built);
    assert.equal(legacy.unready, undefined, "an archive that reads, and later appends to the same file, skip nothing");
    if (lose) assert.notDeepEqual(legacy.data, built, "the row that the view lost is a difference");
    else assert.deepEqual(legacy.data, built, "positive control: with nothing lost the two sides agree");
  }
});
