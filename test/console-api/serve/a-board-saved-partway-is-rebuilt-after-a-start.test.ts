// W1-T20493: a start of serve rebuilt a saved board only when other code had saved it. When a new start cut that rebuild short,
// the part already loaded was saved by the running code, so no later start took the rebuild up again. The views and the store
// here are the ones that serve runs.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BOARD_RESUME_SAVE_ROWS } from "#src/lib/board-resume.js";
import { systemClock } from "#src/lib/clock.js";
import { LEDGER_PROJECTOR_SCHEMA_VERSION } from "#src/lib/ledger-projector.js";
import { createNowView } from "#src/lib/now-view.js";
import { currentReadModelPath } from "#src/lib/read-model-db.js";
import { createReadModelTicker, readModelLaneViews, readModelSwitchesPath, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { createDemandBook } from "#src/lib/view-demand.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

type TestCtx = Parameters<typeof readModelFixtureDir>[0];

/** A store whose board the running code saved, and the fast lane that is asked after a start which boards to rebuild. */
function savedBoard(t: TestCtx, name: string) {
  const root = readModelFixtureDir(t, name).dir;
  const stateDir = join(root, "state"), ledgerDir = join(root, "ledger");
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  mkdirSync(ledgerDir);
  appendFileSync(join(ledgerDir, "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), step: "run.start", task_id: "W1-T1", run_id: "r1" })}\n`);
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { now: "serve" } }));
  const instances = [{ name: "core", ledgerDir }], logs: string[] = [];
  const log = (step: string) => void logs.push(step);
  const real = readModelLaneViews({ instances, stateDir }, systemClock, log, createDemandBook({ clock: systemClock })).find((view) => view.name === "now");
  assert.ok(real && "create" in real && real.savedIsOld, "control: the view that serve runs can say it");
  const github = { prByRef: () => null, findMergedByTrailer: () => null, findMergedByHeadBranch: () => [], listMergedHeadBranches: () => [], listOpenHeadBranches: () => [], headRefName: () => undefined, prBody: () => undefined };
  const views = [{ ...real, create: () => createNowView({
    instances, clock: systemClock, log, readPlan: () => ({ tasks: [], byId: new Map() }), planBehind: () => ({ commits: 0 }), listGrilling: () => [],
    github: () => ({ github, generation: "g", source: { asOf: null, state: "fresh" } }), hostProbe: { rateLimit: () => 5_000, diskFree: () => 1_000_000, readLive: () => [] },
  }) }];
  const posted: ReadModelWorkerMessage[] = [];
  const ticker = (own: Partial<Parameters<typeof createReadModelTicker>[0]>) => {
    const made = createReadModelTicker({ stateDir, instances, clock: systemClock, holder: name, views, oracle: "off", post: (msg) => void posted.push(msg), ...own });
    onReadModelClose(t, () => void made.release());
    return made;
  };
  const projector = ticker({ views: [] });
  projector.start();
  projector.tick();
  const state = posted.findLast((msg) => msg.type === "state");
  assert.ok(state?.type === "state");
  const fast = ticker({ viewsOnly: true, lane: "fast" }), heavy = ticker({ viewsOnly: true, lane: "heavy" });
  for (const each of [fast, heavy]) {
    each.observe(state.instances);
    each.lane({ view: "now", instance: "core", heavy: true, dueAt: 0 });
    each.tick();
  }
  for (let i = 0; i < 50 && !logs.includes("read_model.board_saved"); i++) {
    heavy.tick();
    heavy.saveViews();
  }
  assert.ok(logs.includes("read_model.board_saved"), "control: the heavy lane saved core's board");
  /** Puts the newest fact `rows` above the position that the board was saved at. */
  const newestAbove = (rows: number): void => {
    const db = new DatabaseSync(currentReadModelPath(stateDir, "core", LEDGER_PROJECTOR_SCHEMA_VERSION));
    const through = Number(db.prepare("SELECT through FROM board_resume WHERE id = 0").get()!.through);
    db.prepare("INSERT INTO fact(seq, ts, ts_ms, step, task_id, run_id, body) SELECT ?, ts, ts_ms, step, task_id, run_id, body FROM fact ORDER BY seq LIMIT 1").run(through + rows);
    db.close();
  };
  return { fast, newestAbove };
}

test("W1-T20493 criterion 1: a board that the running code saved partway is rebuilt after the next start", (t) => {
  const { fast, newestAbove } = savedBoard(t, "saved-partway");
  newestAbove(BOARD_RESUME_SAVE_ROWS);
  assert.deepEqual(fast.oldSaves(), [{ view: "now", instance: "core" }]);
});

test("W1-T20493 criterion 2: a saved board less than one save step behind is not rebuilt", (t) => {
  const { fast, newestAbove } = savedBoard(t, "saved-to-the-end");
  assert.deepEqual(fast.oldSaves(), [], "it ends at the newest fact");
  newestAbove(BOARD_RESUME_SAVE_ROWS - 1);
  assert.deepEqual(fast.oldSaves(), [], "a caught-up board saves only every so many facts, so this is as far as it falls behind");
});
