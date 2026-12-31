import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { createReadModelTicker, type ReadModelView } from "#src/lib/read-model-worker.js";
import { viewShadowPath } from "#src/lib/view-shadow.js";
import { readShadowCounters } from "#src/lib/view-shadow-store.js";
import { readModelFixtureDir, onReadModelClose } from "#test/helpers/read-model-fixture-dir.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

test("test/shadow-evidence-reads-only-the-key-s-own-instance.test.ts: evidence stays in the compared instance", t => {
  const { dir } = readModelFixtureDir(t, "shadow-instance-evidence");
  const now = Date.parse("2026-12-01T12:00:00Z");
  const clock = fixedClock(now);
  const instances = ["core", "other"].map(name => {
    const ledgerDir = join(dir, name);
    mkdirSync(ledgerDir);
    const rows = name === "other" ? [
      { ts: new Date(now - 10_000).toISOString(), step: "run.start", task_id: "W1-T1", run_id: "old" },
      { ts: new Date(now - 500).toISOString(), step: "run.start", task_id: "W1-T2", run_id: "gap" },
    ] : [];
    writeFileSync(join(ledgerDir, "ledger.ndjson"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return { name, ledgerDir };
  });
  const reads = new Map<string, number>();
  const instrumented = new Set<string>();
  const view: ReadModelView = { name: "sample", version: 1, materialize: ctx => {
    for (const { state, db } of ctx.instances) {
      if (!db || instrumented.has(state.instance)) continue;
      instrumented.add(state.instance);
      const prepare = db.prepare.bind(db);
      db.prepare = (sql, opts) => {
        if (sql.startsWith("SELECT DISTINCT task_id FROM fact")) reads.set(state.instance, (reads.get(state.instance) ?? 0) + 1);
        return prepare(sql, opts);
      };
    }
    return [{ key: "", data: [], sources: [] }];
  } };
  switchViewsOn(dir, ["sample"], "shadow");
  const ticker = createReadModelTicker({ stateDir: dir, instances, clock, oracle: "off", views: [view], post: () => {} });
  onReadModelClose(t, () => ticker.release());
  ticker.tick();
  assert.deepEqual([...instrumented].sort(), ["core", "other"], "both real stores are open");
  const compare = (key: string, id: string, timing = false) => {
    reads.clear();
    const before = readShadowCounters(viewShadowPath(dir), false)?.states.sample?.diffs;
    assert.equal(ticker.shadow({ view: "sample", key, requests: 1, paired: {
      body: { view: "sample", version: 1, generatedAt: clock.iso(), asOf: clock.iso(), stale: false, sources: [], data: [id] },
      legacy: { data: [], asOfMs: timing ? now - 1_000 : now, horizonMs: now - 5_000 },
    } }), true);
    const after = readShadowCounters(viewShadowPath(dir), false)!.states.sample!.diffs;
    return (["legacy_horizon", "timing", "dedupe", "real"] as const).filter(name => after[name] > (before?.[name] ?? 0));
  };
  for (const [id, timing, explained] of [["W1-T1", false, "legacy_horizon"], ["W1-T2", true, "timing"]] as const) {
    assert.deepEqual(compare("instance=core", id, timing), ["real"]);
    assert.deepEqual([...reads.keys()], ["core"], "per-instance evidence queries only its own database");
    assert.deepEqual(compare("instance=other", id, timing), [explained], "positive control: its own fact explains the difference");
    assert.deepEqual([...reads.keys()], ["other"]);
    assert.deepEqual(compare("", id, timing), [explained], "fleet evidence still reads every slot");
    assert.deepEqual([...reads.keys()].sort(), ["core", "other"]);
    assert.deepEqual(compare("instance=unopened", id, timing), ["real"]);
    assert.equal(reads.size, 0, "an instance without a database borrows no store");
  }
});
